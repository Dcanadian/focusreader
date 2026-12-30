import { getDocument, GlobalWorkerOptions, OPS, TextLayer } from './vendor/build/pdf.min.mjs';
import { isGarbled } from './garbled.mjs';
import { findParagraphs } from './paragraphs.mjs';
import { createRecogniser } from './ocr.mjs';
import { caretAt, groupText, nearestRegion, select, selectedText, selectRegion, selectWord } from './selection.mjs';
import { findImages, sampleTone } from './tones.mjs';

const vendor = new URL('./vendor/', import.meta.url);
GlobalWorkerOptions.workerSrc = new URL('build/pdf.worker.min.mjs', vendor).href;

// Every page is laid out on a surface this wide, then scaled with a transform.
const SURFACE_WIDTH = 900;
const CSS_PX_PER_POINT = 96 / 72;
const MAX_CANVAS_PIXELS = 8e6;

// Limits that keep a huge or hostile PDF from freezing the browser.
const MAX_PAGES = 100;
const MAX_FILE_MB = 50;
const MAX_IMAGE_PIXELS = 1e8;

const $ = selector => document.querySelector(selector);
const fileInput = $('#file-input');
const openButton = $('#open-file');
const welcome = $('#welcome');
const reader = $('#reader');
const stage = $('#stage');
const pages = $('#pages');
const textPages = $('#text-pages');
const title = $('#document-title');
const status = $('#status');
const measure = $('.text-measure');
const pageInput = $('#page-input');
const pageCount = $('#page-count');
const pdfViewButton = $('#pdf-view');
const textViewButton = $('#text-view');
const backgroundOptions = $('#background-options');
const sizeSelect = $('#size-select');
const sizeDown = $('#size-down');
const sizeUp = $('#size-up');
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

const saved = (() => {
  try { return JSON.parse(localStorage.getItem('focusreader')) ?? {}; } catch { return {}; }
})();
function save(changes) {
  Object.assign(saved, changes);
  try { localStorage.setItem('focusreader', JSON.stringify(saved)); } catch { /* Private browsing. */ }
}

const defaultTextSize = innerWidth <= 700 ? 18 : innerWidth <= 1080 ? 20 : 22;
const sizes = {
  pdf: { value: 1, min: .25, max: 5, steps: [.25, .5, .75, 1, 1.25, 1.5, 2, 3, 4, 5], fit: 'width' },
  text: { value: saved.textSize || defaultTextSize, min: 12, max: 56, steps: [12, 14, 16, 18, 20, 22, 24, 28, 32, 40, 48, 56] },
};

let current;
let opening;
let view = innerWidth <= 700 ? 'text' : 'pdf';
let chosenView = view;

function showStatus(message, timeout) {
  clearTimeout(showStatus.timer);
  status.textContent = message;
  status.hidden = !message;
  if (timeout) showStatus.timer = setTimeout(() => showStatus(''), timeout);
}

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

/* ---------- Paragraph focus ---------- */

const blockKey = (page, index) => `${page}:${index}`;

// Both views register their paragraphs under the same key, so focus carries across.
function registerBlock(session, kind, page, index, element, setFocused) {
  const key = blockKey(page, index);
  session.blocks[kind].set(key, { page, index, element, setFocused });
  if (session.focus?.key === key) setFocused(true);
}

function setFocus(next) {
  const session = current;
  if (!session) return;
  const previous = session.focus;
  const same = next && previous?.key === blockKey(next.page, next.index);
  session.focus = next && !same ? { ...next, key: blockKey(next.page, next.index) } : null;
  for (const blocks of Object.values(session.blocks)) {
    blocks.get(previous?.key)?.setFocused(false);
    blocks.get(session.focus?.key)?.setFocused(true);
  }
  updateShades(session);
  pages.classList.toggle('is-focused', Boolean(session.focus));
  textPages.classList.toggle('is-focused', Boolean(session.focus));
}

async function moveFocus(direction) {
  const session = current;
  let { page, index } = session.focus;
  index += direction;
  let regions = await readRegions(session, page);
  while (index < 0 || index >= regions.length) {
    page += direction;
    if (page < 1 || page > session.pdf.numPages) return;
    regions = await readRegions(session, page);
    index = direction > 0 ? 0 : regions.length - 1;
  }
  if (current !== session || !session.focus) return;
  document.getSelection()?.removeAllRanges();
  setFocus({ page, index });
  const bounds = blockBounds(session, page, index);
  if (!bounds) return;
  const frame = stage.getBoundingClientRect();
  if (bounds.top >= frame.top + 20 && bounds.bottom <= frame.bottom - 20) return;
  const room = Math.max(20, (frame.height - (bounds.bottom - bounds.top)) / 2);
  stage.scrollBy({ top: bounds.top - frame.top - room, behavior: reducedMotion.matches ? 'auto' : 'smooth' });
}

function box(element, x, y, width, height) {
  Object.assign(element.style, {
    left: `${x}px`, top: `${y}px`,
    width: `${Math.max(0, width)}px`, height: `${Math.max(0, height)}px`,
  });
}

function createShade(hole, width, height) {
  const shade = document.createElement('div');
  shade.className = 'shade';
  const { x, y, right, bottom } = hole ?? { x: 0, y: height, right: 0, bottom: height };
  shade.append(...[
    [0, 0, width, y],
    [0, bottom, width, height - bottom],
    [0, y, x, bottom - y],
    [right, y, width - right, bottom - y],
  ].map(bounds => {
    const strip = document.createElement('span');
    box(strip, ...bounds);
    return strip;
  }));
  return shade;
}

// Each page has one dimming group whose strength never changes while focus moves.
// Inside it, covers with different openings crossfade and always add up to a full
// cover, so only the old and new paragraphs change.
function updateShades(session) {
  if (!session.focus) return;
  for (const page of session.pages) {
    if (!page.shades) continue;
    const hole = page.number === session.focus.page
      ? session.regions.get(page.number)?.[session.focus.index] ?? null : null;
    if (page.hole === hole) continue;
    page.hole = hole;
    const next = createShade(hole, page.viewport.width, page.viewport.height);
    const old = [...page.shades.children];
    if (reducedMotion.matches || !old.length || Number(getComputedStyle(page.shades).opacity) < .02) {
      page.shades.replaceChildren(next);
      continue;
    }
    const from = old.map(shade => Number(getComputedStyle(shade).opacity));
    old.forEach((shade, index) => {
      shade.getAnimations().forEach(animation => animation.cancel());
      shade.animate({ opacity: [from[index], 0] }, { duration: 240, easing: 'ease', fill: 'forwards' })
        .finished.then(() => shade.remove(), () => {});
    });
    page.shades.append(next);
    next.animate({ opacity: [0, 1] }, { duration: 240, easing: 'ease' });
  }
}

function installLayoutFocus(session, page, regions, groups) {
  regions.forEach((region, index) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'focus-target';
    button.setAttribute('aria-label', session.garbled ? `Paragraph ${index + 1}` : `Paragraph ${index + 1}. ${region.text.slice(0, 110)}`);
    button.setAttribute('aria-pressed', 'false');
    box(button, region.x, region.y, region.right - region.x, region.bottom - region.y);
    button.addEventListener('click', event => {
      event.stopPropagation();
      setFocus({ page: page.number, index });
    });
    page.surface.append(button);
    registerBlock(session, 'pdf', page.number, index, button, focused => {
      groups[index].classList.toggle('is-active', focused);
      button.setAttribute('aria-pressed', String(focused));
    });
  });
}

/* ---------- PDF pages ---------- */

function pageMessage(container, text) {
  const message = document.createElement('p');
  message.className = 'page-message';
  message.textContent = text;
  container.append(message);
}

function surfaceViewport(pdfPage) {
  return pdfPage.getViewport({ scale: SURFACE_WIDTH / pdfPage.getViewport({ scale: 1 }).width });
}

function setPageSize(page, { width, height }) {
  page.width = width * CSS_PX_PER_POINT;
  page.fit = page.width / SURFACE_WIDTH;
  page.element.style.setProperty('--width', page.width);
  page.element.style.setProperty('--height', height * CSS_PX_PER_POINT);
  page.element.style.setProperty('--fit', page.fit);
}

async function readPageText(pdfPage, viewport) {
  const textLayer = document.createElement('div');
  textLayer.className = 'textLayer';
  const scale = viewport.scale * viewport.userUnit;
  textLayer.style.setProperty('--total-scale-factor', scale);
  measure.append(textLayer);
  try {
    const layer = new TextLayer({
      textContentSource: pdfPage.streamTextContent(),
      container: textLayer,
      viewport,
    });
    textLayer.style.width = `${viewport.rawDims.pageWidth * scale}px`;
    textLayer.style.height = `${viewport.rawDims.pageHeight * scale}px`;
    await layer.render();
    return { textLayer, regions: findParagraphs(textLayer) };
  } finally {
    textLayer.remove();
  }
}

// Pages with little or no text that are mostly picture are scans.
async function isScan(pdfPage, viewport, regions) {
  const length = regions.reduce((sum, { text }) => sum + text.length, 0);
  if (length > 200) return false;
  const list = await pdfPage.getOperatorList();
  const covered = findImages(list, OPS, viewport, true)
    .reduce((sum, { x, y, right, bottom }) => sum + (right - x) * (bottom - y), 0);
  if (covered > viewport.width * viewport.height * .4) return true;
  // No text at all, but something is drawn: the letters may be outlines.
  return !length && list.fnArray.some(fn => fn === OPS.constructPath || fn === OPS.paintImageXObject);
}

async function readText(session, number, pdfPage, viewport) {
  const recognised = session.recognised.get(number);
  if (recognised) return recognised;
  const embedded = await readPageText(pdfPage, viewport);
  if (!await isScan(pdfPage, viewport, embedded.regions)) return embedded;
  if (!session.recognised.has(number)) {
    const distance = () => Math.abs(number - (session === current && view === 'pdf' ? Number(pageInput.value) : number));
    session.recogniser ??= createRecogniser(busy => {
      if (current === session) showStatus(busy ? 'Recognising scanned text…' : '');
    });
    session.recognised.set(number, session.recogniser.read(pdfPage, viewport, distance).catch(() => {
      session.recognised.delete(number);
      session.unread.add(number);
      if (current === session) setTimeout(() => showStatus('Text on this scan could not be recognised.', 6000));
      return embedded;
    }));
  }
  return session.recognised.get(number);
}

// Pages without text stay in place under a notice and do not respond to taps.
// A PDF where that is every page is not accepted.
function markNoText(session, number) {
  if (current !== session || session.unread.has(number) || session.noText.has(number)) return;
  session.noText.add(number);
  if (session.noText.size === session.pdf.numPages) {
    closeDocument();
    showStatus('This PDF has no readable text, so it can’t be opened here.', 8000);
    return;
  }
  const notice = document.createElement('div');
  notice.className = 'no-text';
  notice.append(noTextLabel());
  session.pages[number - 1].element.append(notice);

  // Until some text turns up, keep looking, in case the whole PDF has none.
  if ([...session.regions.values()].some(regions => regions.length)) return;
  const next = session.pages.find(page => !session.regions.has(page.number) && !session.unread.has(page.number));
  if (next) {
    readRegions(session, next.number).then(regions => {
      if (!regions.length) markNoText(session, next.number);
    }, () => {});
  }
}

function noTextLabel() {
  const label = document.createElement('p');
  label.textContent = 'No text detected on this page';
  return label;
}

async function readRegions(session, number) {
  if (!session.regions.has(number)) {
    const pdfPage = await session.pdf.getPage(number);
    const { regions } = await readText(session, number, pdfPage, surfaceViewport(pdfPage));
    // The pieces belong to a text layer this view does not use. Recognised pages share theirs.
    if (!session.recognised.has(number)) for (const region of regions) delete region.lines;
    session.regions.set(number, regions);
  }
  return session.regions.get(number);
}

async function loadPage(session, page) {
  const pdfPage = await session.pdf.getPage(page.number);
  if (current !== session) return;
  const viewport = surfaceViewport(pdfPage);
  const surface = document.createElement('div');
  surface.className = 'pdf-surface';
  surface.style.width = `${viewport.width}px`;
  surface.style.height = `${viewport.height}px`;
  surface.style.setProperty('--scale-factor', viewport.scale);
  surface.style.setProperty('--user-unit', viewport.userUnit);
  surface.style.setProperty('--total-scale-factor', viewport.scale * viewport.userUnit);
  const ink = document.createElement('div');
  ink.className = 'ink';
  const photos = document.createElement('div');
  photos.className = 'photos';
  surface.append(ink, photos);

  // Sizes start as a copy of page one. Hold the reading position if this page differs.
  const frame = stage.getBoundingClientRect();
  const anchor = view === 'pdf' && findAnchor(frame.left + frame.width / 2, frame.top);
  setPageSize(page, pdfPage.getViewport({ scale: 1 }));
  if (anchor) holdAnchor(anchor, frame.left + frame.width / 2, frame.top);

  page.element.append(surface);
  Object.assign(page, { pdfPage, viewport, surface, ink, photos });
  sharpen(session);

  const { textLayer, regions } = await readText(session, page.number, pdfPage, viewport);
  if (current !== session) return;
  page.shades = document.createElement('div');
  page.shades.className = 'shades';
  surface.append(page.shades, textLayer);
  session.regions.set(page.number, regions);
  if (!regions.length) {
    markNoText(session, page.number);
    return;
  }
  installLayoutFocus(session, page, regions, groupText(textLayer, regions));
  updateShades(session);
}

// Draw at the exact on-screen resolution. The previous bitmap stays until its replacement is ready.
async function paint(page, layer, scale, area) {
  page.tasks[layer]?.cancel();
  const canvas = document.createElement('canvas');
  canvas.setAttribute('aria-hidden', 'true');
  canvas.width = Math.ceil(area.width * scale);
  canvas.height = Math.ceil(area.height * scale);
  const task = page.pdfPage.render({
    canvas,
    viewport: page.viewport,
    transform: [scale, 0, 0, scale, -area.x * scale, -area.y * scale],
  });
  page.tasks[layer] = task;
  page.wanted[layer] = { scale, area };
  try {
    await task.promise;
  } catch (error) {
    if (error.name !== 'RenderingCancelledException') delete page.wanted[layer];
    return;
  }
  if (page.tasks[layer] !== task) return;
  delete page.tasks[layer];
  if (layer === 'detail') box(canvas, area.x, area.y, canvas.width / scale, canvas.height / scale);
  dropCanvas(page, layer);
  page.canvases[layer] = canvas;
  page.drawn[layer] = { scale, area };
  if (layer === 'detail') page.ink.append(canvas);
  else page.ink.prepend(canvas);
  adaptToDark(page);
}

const isDark = () => 'dark' in document.documentElement.dataset;

// Decide once per page how it should look in dark mode, then lift out its photos.
async function adaptToDark(page) {
  if (!isDark() || !page.canvases.base) return;
  if (!page.tone) {
    const { base } = page.canvases;
    const scale = base.width / page.viewport.width;
    const tone = sampleTone(base);
    page.imageList ??= page.pdfPage.getOperatorList()
      .then(list => findImages(list, OPS, page.viewport), () => []);
    const images = await page.imageList;
    if (page.canvases.base !== base) return adaptToDark(page);
    // White scans and diagrams read best inverted with the page. Photos do not.
    page.photoAreas = images.filter(area => !sampleTone(base, area, scale).paperLike);
    page.tone = tone.brightness < .4 ? 'dark' : 'light';
    page.element.dataset.tone = page.tone;
    if (!isDark()) return;
  }
  for (const layer of ['base', 'detail']) {
    page.lifted[layer]?.remove();
    delete page.lifted[layer];
    const source = page.canvases[layer];
    if (!source || page.tone === 'dark' || !page.photoAreas.length) continue;
    const { scale, area } = page.drawn[layer];
    const canvas = document.createElement('canvas');
    canvas.setAttribute('aria-hidden', 'true');
    canvas.width = source.width;
    canvas.height = source.height;
    canvas.style.cssText = source.style.cssText;
    const context = canvas.getContext('2d');
    context.beginPath();
    for (const { x, y, right, bottom } of page.photoAreas) {
      context.rect((x - area.x) * scale, (y - area.y) * scale, (right - x) * scale, (bottom - y) * scale);
    }
    context.clip();
    context.drawImage(source, 0, 0);
    page.lifted[layer] = canvas;
    if (layer === 'detail') page.photos.append(canvas);
    else page.photos.prepend(canvas);
  }
}

function dropCanvas(page, layer) {
  const canvas = page.canvases[layer];
  if (!canvas) return;
  canvas.remove();
  canvas.width = canvas.height = 0;
  delete page.canvases[layer];
  const lifted = page.lifted[layer];
  if (lifted) {
    lifted.remove();
    lifted.width = lifted.height = 0;
    delete page.lifted[layer];
  }
}

function release(page, layers = ['base', 'detail']) {
  for (const layer of layers) {
    page.tasks[layer]?.cancel();
    delete page.tasks[layer];
    delete page.wanted[layer];
    dropCanvas(page, layer);
  }
}

function sharpen(session = current) {
  if (!session || session !== current || view !== 'pdf') return;
  const frame = stage.getBoundingClientRect();
  for (const page of session.pages) {
    if (!page.near || !page.surface) continue;
    const { width, height } = page.viewport;
    const shown = page.fit * sizes.pdf.value;
    const ideal = shown * (devicePixelRatio || 1);
    const scale = Math.min(ideal, Math.sqrt(MAX_CANVAS_PIXELS / (width * height)));
    if (Math.abs((page.wanted.base?.scale ?? 0) / scale - 1) > .01) {
      paint(page, 'base', scale, { x: 0, y: 0, width, height });
    }

    // Past the size limit for a whole page, add a sharp patch over the visible part.
    const bounds = page.element.getBoundingClientRect();
    const x = Math.max(0, (frame.left - bounds.left) / shown);
    const y = Math.max(0, (frame.top - bounds.top) / shown);
    const right = Math.min(width, (frame.right - bounds.left) / shown);
    const bottom = Math.min(height, (frame.bottom - bounds.top) / shown);
    if (ideal <= scale * 1.05 || right <= x || bottom <= y) {
      release(page, ['detail']);
      continue;
    }
    const drawn = page.wanted.detail;
    if (drawn && Math.abs(drawn.scale / ideal - 1) < .01 &&
        drawn.area.x <= x && drawn.area.y <= y &&
        drawn.area.x + drawn.area.width >= right && drawn.area.y + drawn.area.height >= bottom) continue;
    const marginX = (right - x) * .15;
    const marginY = (bottom - y) * .25;
    const area = { x: Math.max(0, x - marginX), y: Math.max(0, y - marginY) };
    area.width = Math.min(width, right + marginX) - area.x;
    area.height = Math.min(height, bottom + marginY) - area.y;
    paint(page, 'detail', Math.min(ideal, Math.sqrt(4 * MAX_CANVAS_PIXELS / (area.width * area.height))), area);
  }
}

function watchPages(session) {
  session.nearby.disconnect();
  for (const page of session.pages) session.nearby.observe(page.element);
}

/* ---------- Text view ---------- */

function bodyTextSize(regions) {
  const bySize = regions.map(({ size, text }) => [size, text.length]).sort((a, b) => a[0] - b[0]);
  let half = bySize.reduce((sum, [, length]) => sum + length, 0) / 2;
  return bySize.find(([, length]) => (half -= length) <= 0)?.[0] ?? 1;
}

function addTextParagraph(session, container, number, index, region, bodySize) {
  const paragraph = document.createElement('p');
  paragraph.className = 'text-paragraph';
  paragraph.tabIndex = 0;
  paragraph.textContent = region.text;
  const ratio = region.size / bodySize;
  if (ratio > 1.15 && region.text.length < 200) {
    paragraph.classList.add('is-heading');
    paragraph.style.setProperty('--heading', Math.min(ratio, 1.9).toFixed(2));
  }
  container.append(paragraph);
  registerBlock(session, 'text', number, index, paragraph, focused => {
    paragraph.classList.toggle('is-active', focused);
    paragraph.setAttribute('aria-current', String(focused));
  });
}

async function renderTextPages(session) {
  if (session.extracting) return;
  session.extracting = true;
  try {
    while (current === session && view === 'text' && session.nextTextPage <= session.pdf.numPages) {
      const number = session.nextTextPage;
      const section = document.createElement('section');
      section.className = 'text-page';
      section.dataset.page = number;
      section.setAttribute('aria-label', `Page ${number}`);
      try {
        const regions = await readRegions(session, number);
        const bodySize = bodyTextSize(regions);
        regions.forEach((region, index) => addTextParagraph(session, section, number, index, region, bodySize));
        if (current !== session) return;
        if (!regions.length) {
          markNoText(session, number);
          if (current !== session) return;
          if (session.noText.has(number)) {
            section.classList.add('no-text');
            section.append(noTextLabel());
          } else {
            pageMessage(section, `The text on page ${number} could not be read.`);
          }
        }
      } catch {
        pageMessage(section, `The text on page ${number} could not be read.`);
      }
      if (current !== session) return;
      session.textLoading.before(section);
      session.nextTextPage++;
      if (session.spot?.page <= number) restoreSpot(session);
    }
    session.textLoading.hidden = session.nextTextPage > session.pdf.numPages;
  } finally {
    session.extracting = false;
  }
}

/* ---------- Switching views without losing your place ---------- */

function blockBounds(session, page, index) {
  if (view === 'text') {
    return (session.blocks.text.get(blockKey(page, index))?.element ??
      textPages.querySelector(`[data-page="${page}"]`))?.getBoundingClientRect();
  }
  const { element, fit } = session.pages[page - 1];
  const bounds = element.getBoundingClientRect();
  const region = session.regions.get(page)?.[index];
  if (!region) return bounds;
  const scale = fit * sizes.pdf.value;
  return { top: bounds.top + region.y * scale, bottom: bounds.top + region.bottom * scale };
}

function findSpot(session) {
  // Switching back without scrolling returns to exactly the same place.
  const { kept } = session;
  if (kept && Math.abs(kept.scrollTop - stage.scrollTop) < 2) return kept.spot;
  const frame = stage.getBoundingClientRect();
  const spotAt = (page, index) => {
    const bounds = blockBounds(session, page, index);
    return bounds && { page, index, offset: bounds.top - frame.top, visible: bounds.bottom > frame.top + 8 && bounds.top < frame.bottom };
  };
  if (session.focus) {
    const spot = spotAt(session.focus.page, session.focus.index);
    if (spot?.visible) return spot;
  }
  if (stage.scrollTop < 8) return null;
  // The first visible paragraph may be on the next page when a page break is near the top.
  const page = currentPage(frame.top + 8);
  for (let number = page; number <= Math.min(page + 1, session.pdf.numPages); number++) {
    const count = session.regions.get(number)?.length ?? 0;
    for (let index = 0; index < count; index++) {
      const spot = spotAt(number, index);
      if (spot?.visible) return spot;
    }
    if (!count) return { ...spotAt(number), offset: 0 };
  }
  return { ...spotAt(page), offset: 0 };
}

function restoreSpot(session) {
  const { spot } = session;
  const { page, index, offset } = spot;
  const bounds = blockBounds(session, page, index);
  if (!bounds) return;
  const target = stage.scrollTop + bounds.top - stage.getBoundingClientRect().top - offset;
  stage.scrollTop = target;
  session.kept = { spot, scrollTop: stage.scrollTop };
  // Text arrives page by page. Retry until there is enough below to scroll this far.
  const complete = view === 'pdf' || session.nextTextPage > session.pdf.numPages;
  if (complete || stage.scrollTop >= target - 1) session.spot = null;
}

function setView(next, keepPlace = true) {
  const session = current;
  finishGesture();
  sizes.text.value = clamp(sizes.text.value, sizes.text.min, sizes.text.max);
  session.spot = keepPlace ? findSpot(session) : null;
  view = next;
  pages.hidden = view !== 'pdf';
  textPages.hidden = view !== 'text';
  stage.classList.toggle('is-text', view === 'text');
  pdfViewButton.setAttribute('aria-pressed', String(view === 'pdf'));
  textViewButton.setAttribute('aria-pressed', String(view === 'text'));
  buildSizeOptions();
  if (view === 'pdf') refit();
  else applySize();
  stage.scrollTo(0, 0);
  stage.scrollLeft = (stage.scrollWidth - stage.clientWidth) / 2;
  if (session.spot) restoreSpot(session);
  if (view === 'text') renderTextPages(session);
  else watchPages(session);
  updatePageNumber();
}

/* ---------- Page number ---------- */

function pageElements() {
  return view === 'pdf' ? pages.children : textPages.querySelectorAll('.text-page');
}

function currentPage(y) {
  let number = 0;
  for (const element of pageElements()) {
    if (number && element.getBoundingClientRect().top > y) break;
    number = Number(element.dataset.page);
  }
  return number || 1;
}

function updatePageNumber() {
  if (!current || document.activeElement === pageInput) return;
  const frame = stage.getBoundingClientRect();
  pageInput.value = currentPage(frame.top + frame.height * .4);
}

function goToPage() {
  const number = clamp(Math.round(Number(pageInput.value)) || 1, 1, current.pdf.numPages);
  const elements = [...pageElements()];
  const element = elements.find(({ dataset }) => Number(dataset.page) >= number) ?? elements.at(-1);
  if (element) stage.scrollTop += element.getBoundingClientRect().top - stage.getBoundingClientRect().top - 8;
  pageInput.blur();
  updatePageNumber();
}

/* ---------- Zoom and text size ---------- */

// The page or paragraph under a point, and where in it the point falls. Zooming
// keeps that spot under the fingers or cursor.
function findAnchor(x, y) {
  let best;
  let bestDistance = Infinity;
  for (const element of view === 'pdf' ? pageElements() : textPages.querySelectorAll('.text-paragraph')) {
    const bounds = element.getBoundingClientRect();
    const distance = Math.max(bounds.top - y, y - bounds.bottom, 0);
    if (distance < bestDistance) {
      best = { element, bounds };
      bestDistance = distance;
    }
    if (bounds.top > y) break;
  }
  if (!best) return null;
  const { element, bounds } = best;
  return { element, x: (x - bounds.left) / bounds.width, y: (y - bounds.top) / bounds.height };
}

function holdAnchor(anchor, x, y) {
  const bounds = anchor.element.getBoundingClientRect();
  stage.scrollLeft += bounds.left + bounds.width * anchor.x - x;
  stage.scrollTop += bounds.top + bounds.height * anchor.y - y;
}

let gesture;
let animation;
let settleTimer;

function finishGesture() {
  cancelAnimationFrame(animation?.frame);
  clearTimeout(settleTimer);
  animation = null;
  gesture = null;
}

function applySize() {
  pages.style.setProperty('--zoom', sizes.pdf.value);
  textPages.style.setProperty('--reading-size', `${sizes.text.value}px`);
  updateSizeControls();
}

function setSize(value, x, y) {
  const size = sizes[view];
  gesture ??= { anchor: findAnchor(x, y) };
  gesture.value = clamp(value, size.min, size.max);
  // Text reflows on every change, so move it in half-pixel steps.
  const next = view === 'text' ? Math.round(gesture.value * 2) / 2 : gesture.value;
  if (next !== size.value) {
    size.value = next;
    applySize();
  }
  if (gesture.anchor) holdAnchor(gesture.anchor, x, y);
  clearTimeout(settleTimer);
  settleTimer = setTimeout(settle, 160);
}

function settle() {
  finishGesture();
  if (view === 'text') save({ textSize: sizes.text.value });
  sharpen();
  updatePageNumber();
}

function pinch(factor, x, y) {
  if (animation) finishGesture();
  sizes[view].fit = null;
  setSize((gesture?.value ?? sizes[view].value) * factor, x, y);
}

function animateSize(target, fit = null) {
  finishGesture();
  const size = sizes[view];
  size.fit = fit;
  target = clamp(target, size.min, size.max);
  const from = size.value;
  const frame = stage.getBoundingClientRect();
  const x = frame.left + frame.width / 2;
  // Hold the top edge at the start of the document, and the middle elsewhere.
  const y = stage.scrollTop < 8 ? frame.top : frame.top + frame.height / 2;
  const started = performance.now();
  const duration = reducedMotion.matches ? 0 : 180;
  const run = { target };
  const step = now => {
    const progress = duration ? clamp((now - started) / duration, 0, 1) : 1;
    setSize(progress === 1 ? target : from * (target / from) ** (1 - (1 - progress) ** 3), x, y);
    if (progress < 1) run.frame = requestAnimationFrame(step);
    else animation = null;
  };
  animation = run;
  run.frame = requestAnimationFrame(step);
}

function stepSize(direction) {
  const { value, steps } = sizes[view];
  const from = animation?.target ?? value;
  const next = direction > 0
    ? steps.find(step => step > from * 1.01)
    : steps.findLast(step => step < from * .99);
  if (next) animateSize(next);
}

function fitValue(mode) {
  const first = current.pages[0];
  const style = getComputedStyle(pages);
  const width = (stage.clientWidth - parseFloat(style.paddingLeft) * 2) / first.width;
  if (mode === 'width') return width;
  const height = parseFloat(first.element.style.getPropertyValue('--height'));
  return Math.min(width, (stage.clientHeight - parseFloat(style.paddingTop) * 2) / height);
}

function refit() {
  const size = sizes.pdf;
  if (size.fit) size.value = clamp(fitValue(size.fit), size.min, size.max);
  applySize();
}

function buildSizeOptions() {
  const option = (value, text) => new Option(text, value);
  const now = option('now', '');
  now.hidden = true;
  sizeSelect.replaceChildren(now, ...(view === 'pdf'
    ? [option('width', 'Fit width'), option('page', 'Fit page'), document.createElement('hr'),
      ...sizes.pdf.steps.map(step => option(step, `${step * 100}%`))]
    : sizes.text.steps.map(step => option(step, `${step} px`))));
  const names = view === 'pdf' ? ['Zoom', 'Zoom out', 'Zoom in'] : ['Text size', 'Smaller text', 'Larger text'];
  [sizeSelect, sizeDown, sizeUp].forEach((control, index) => {
    control.setAttribute('aria-label', names[index]);
    control.title = names[index];
  });
}

function updateSizeControls() {
  const { value, min, max } = sizes[view];
  if (sizeSelect.options[0]) {
    sizeSelect.options[0].text = view === 'pdf' ? `${Math.round(value * 100)}%` : `${Math.round(value)} px`;
  }
  sizeSelect.value = 'now';
  sizeDown.disabled = value <= min;
  sizeUp.disabled = value >= max;
}

sizeDown.addEventListener('click', () => stepSize(-1));
sizeUp.addEventListener('click', () => stepSize(1));
sizeSelect.addEventListener('change', () => {
  const choice = sizeSelect.value;
  sizeSelect.value = 'now';
  if (choice === 'width' || choice === 'page') animateSize(fitValue(choice), choice);
  else animateSize(Number(choice));
  stage.focus({ preventScroll: true });
});

// Chrome, Edge and Firefox report a trackpad pinch as a wheel event with ctrlKey set.
let wheel;
reader.addEventListener('wheel', event => {
  if (current) current.spot = null;
  if (!event.ctrlKey && !event.metaKey) {
    if (gesture && !animation) settle();
    return;
  }
  event.preventDefault();
  const delta = clamp(event.deltaY * (event.deltaMode ? 16 : 1), -20, 20);
  if (!wheel) {
    wheel = { delta: 0 };
    requestAnimationFrame(() => {
      const { delta: total, x, y } = wheel;
      wheel = null;
      if (current) pinch(Math.exp(-total / 100), x, y);
    });
  }
  Object.assign(wheel, { delta: wheel.delta + delta, x: event.clientX, y: event.clientY });
}, { passive: false });

// Safari on Mac reports a trackpad pinch with its own gesture events.
let touchPinch;
let gestureScale = 1;
reader.addEventListener('gesturestart', event => {
  event.preventDefault();
  gestureScale = 1;
});
reader.addEventListener('gesturechange', event => {
  event.preventDefault();
  if (touchPinch) return;
  pinch(event.scale / gestureScale, event.clientX, event.clientY);
  gestureScale = event.scale;
});
reader.addEventListener('gestureend', event => event.preventDefault());

// Two fingers on a phone or iPad.
function spread([a, b]) {
  return {
    distance: Math.max(1, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)),
    x: (a.clientX + b.clientX) / 2,
    y: (a.clientY + b.clientY) / 2,
  };
}
stage.addEventListener('touchstart', event => {
  if (event.touches.length !== 2) return;
  event.preventDefault();
  press = null;
  finishGesture();
  touchPinch = spread(event.touches);
}, { passive: false });
stage.addEventListener('touchmove', event => {
  if (!touchPinch || event.touches.length !== 2) return;
  if (event.cancelable) event.preventDefault();
  const next = spread(event.touches);
  pinch(next.distance / touchPinch.distance, next.x, next.y);
  touchPinch = next;
}, { passive: false });
for (const type of ['touchend', 'touchcancel']) {
  stage.addEventListener(type, event => {
    if (touchPinch && event.touches.length < 2) {
      touchPinch = null;
      settle();
    }
  });
}

/* ---------- Opening and closing ---------- */

function closeDocument() {
  const session = current;
  if (!session) return;
  finishGesture();
  setFocus(null);
  current = null;
  session.recogniser?.close();
  if (session.recogniser) showStatus('');
  session.nearby.disconnect();
  session.pages.forEach(page => release(page));
  session.task.destroy().catch(() => {});
  pages.replaceChildren();
  textPages.replaceChildren();
  reader.hidden = true;
  welcome.hidden = false;
  document.title = 'FocusReader';
}

function showDocument(session, name, firstSize) {
  closeDocument();
  current = session;
  session.nearby = new IntersectionObserver(entries => {
    if (view !== 'pdf' || current !== session) return;
    for (const { target, isIntersecting } of entries) {
      const page = session.pages[target.dataset.page - 1];
      page.near = isIntersecting;
      if (!isIntersecting) {
        release(page);
      } else if (!page.loading) {
        page.loading = loadPage(session, page).catch(() => {
          if (current === session) pageMessage(page.element, 'This page could not be displayed.');
        });
      }
    }
    sharpen(session);
  }, { root: stage, rootMargin: '100% 0px' });

  for (let number = 1; number <= session.pdf.numPages; number++) {
    const element = document.createElement('section');
    element.className = 'pdf-page';
    element.dataset.page = number;
    element.setAttribute('aria-label', `Page ${number}`);
    const page = { number, element, near: false, canvases: {}, drawn: {}, lifted: {}, tasks: {}, wanted: {} };
    setPageSize(page, firstSize);
    session.pages.push(page);
    pages.append(element);
  }

  session.textLoading = document.createElement('p');
  session.textLoading.className = 'page-message';
  session.textLoading.textContent = 'Reading text…';
  textPages.append(session.textLoading);

  title.textContent = name;
  title.title = name;
  document.title = name;
  pageCount.textContent = `/ ${session.pdf.numPages}`;
  sizes.pdf.fit = 'width';
  welcome.hidden = true;
  reader.hidden = false;
  // Garbled text would be wrong in Text view or when copied, so only the page itself is offered.
  stage.classList.toggle('is-garbled', session.garbled);
  textViewButton.disabled = session.garbled;
  textViewButton.title = session.garbled ? 'Not available: the text inside this PDF is garbled' : '';
  setView(session.garbled ? 'pdf' : chosenView, false);
  if (session.garbled) showStatus('The text inside this PDF is garbled, so it opens in PDF view only.', 6000);
  stage.focus({ preventScroll: true });
}

async function openFile(file) {
  if (!file) return;
  if (!/\.pdf$/i.test(file.name) && file.type !== 'application/pdf') {
    showStatus('That isn’t a PDF. Choose a PDF file.', 5000);
    return;
  }
  if (file.size > MAX_FILE_MB * 1024 * 1024) {
    showStatus(`This PDF is too big. The limit is ${MAX_FILE_MB} MB.`, 7000);
    return;
  }
  const session = { pages: [], regions: new Map(), recognised: new Map(), unread: new Set(), noText: new Set(), blocks: { pdf: new Map(), text: new Map() }, nextTextPage: 1 };
  opening = session;
  showStatus('Opening…');
  try {
    const data = await file.arrayBuffer();
    session.task = getDocument({
      data,
      cMapUrl: new URL('cmaps/', vendor).href,
      standardFontDataUrl: new URL('standard_fonts/', vendor).href,
      wasmUrl: new URL('wasm/', vendor).href,
      iccUrl: new URL('iccs/', vendor).href,
      isEvalSupported: false,
      maxImageSize: MAX_IMAGE_PIXELS,
    });
    session.pdf = await session.task.promise;
    if (session.pdf.numPages > MAX_PAGES) {
      const { numPages } = session.pdf;
      session.task.destroy().catch(() => {});
      if (opening !== session) return;
      opening = null;
      showStatus(`This PDF has ${numPages} pages. The limit is ${MAX_PAGES}.`, 7000);
      return;
    }
    session.garbled = await isGarbled(session.pdf, OPS);
    const firstPage = await session.pdf.getPage(1);
    if (opening !== session) {
      session.task.destroy().catch(() => {});
      return;
    }
    opening = null;
    showStatus('');
    showDocument(session, file.name, firstPage.getViewport({ scale: 1 }));
  } catch (error) {
    if (opening !== session) return;
    opening = null;
    showStatus(error.name === 'PasswordException'
      ? 'This PDF is password protected. Open an unlocked copy.'
      : 'This PDF could not be opened.', 7000);
  }
}

/* ---------- Controls ---------- */

function setTheme(theme) {
  const buttons = [...backgroundOptions.children];
  const choice = buttons.find(button => button.dataset.theme === theme) ?? buttons[0];
  document.documentElement.dataset.theme = choice.dataset.theme;
  for (const button of buttons) button.setAttribute('aria-pressed', String(button === choice));
}
setTheme(saved.theme);

const darkToggles = document.querySelectorAll('.dark-toggle');
function setDark(dark) {
  document.documentElement.toggleAttribute('data-dark', dark);
  for (const button of darkToggles) button.setAttribute('aria-pressed', String(dark));
  // The white swatch becomes black.
  const white = backgroundOptions.querySelector('[data-theme="white"]');
  white.title = dark ? 'Black' : 'White';
  white.setAttribute('aria-label', white.title);
  for (const page of current?.pages ?? []) {
    if (dark) adaptToDark(page);
    else page.photos?.replaceChildren();
  }
}
const deviceDark = matchMedia('(prefers-color-scheme: dark)');
setDark(saved.dark ?? deviceDark.matches);
deviceDark.addEventListener('change', () => {
  if (saved.dark === undefined) setDark(deviceDark.matches);
});
for (const button of darkToggles) {
  button.addEventListener('click', () => {
    setDark(!isDark());
    save({ dark: isDark() });
  });
}

backgroundOptions.addEventListener('click', event => {
  const theme = event.target.closest('button')?.dataset.theme;
  if (!theme) return;
  setTheme(theme);
  save({ theme });
});
openButton.addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', () => {
  const [file] = fileInput.files;
  fileInput.value = '';
  openFile(file);
});
$('#home').addEventListener('click', () => {
  closeDocument();
  openButton.focus({ preventScroll: true, focusVisible: false });
});
for (const [button, name] of [[pdfViewButton, 'pdf'], [textViewButton, 'text']]) {
  button.addEventListener('click', () => {
    if (view === name) return;
    chosenView = name;
    setView(name);
  });
}
pageInput.addEventListener('focus', () => pageInput.select());
pageInput.addEventListener('change', goToPage);
pageInput.addEventListener('blur', updatePageNumber);

let scrollFrame;
let scrollTimer;
stage.addEventListener('scroll', () => {
  scrollFrame ??= requestAnimationFrame(() => {
    scrollFrame = null;
    updatePageNumber();
  });
  clearTimeout(scrollTimer);
  scrollTimer = setTimeout(() => { if (!gesture) sharpen(); }, 120);
}, { passive: true });

new ResizeObserver(() => {
  if (!current || gesture || view !== 'pdf') return;
  const frame = stage.getBoundingClientRect();
  const anchor = findAnchor(frame.left + frame.width / 2, frame.top);
  refit();
  if (anchor && stage.scrollTop > 8) holdAnchor(anchor, frame.left + frame.width / 2, frame.top);
  clearTimeout(settleTimer);
  settleTimer = setTimeout(settle, 160);
}).observe(stage);

document.addEventListener('keydown', event => {
  if (!current) return;
  if ((event.metaKey || event.ctrlKey) && !event.altKey) {
    if (event.key === '=' || event.key === '+') stepSize(1);
    else if (event.key === '-') stepSize(-1);
    else if (event.key === '0') view === 'pdf' ? animateSize(fitValue('width'), 'width') : animateSize(defaultTextSize);
    else return;
    event.preventDefault();
    return;
  }
  if (event.target.matches('input, select')) return;
  if (event.key === 'Escape') {
    setFocus(null);
  } else if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && current.focus && !event.shiftKey) {
    event.preventDefault();
    moveFocus(event.key === 'ArrowDown' ? 1 : -1);
  } else if ((event.key === 'Enter' || event.key === ' ') && event.target.matches('.text-paragraph')) {
    event.preventDefault();
    if (!event.repeat) setFocus(blockFor(event.target));
  }
});

function blockFor(element) {
  for (const block of current.blocks.text.values()) if (block.element === element) return block;
  return null;
}

let press;
stage.addEventListener('pointerdown', event => {
  if (current) current.spot = null;
  press = { x: event.clientX, y: event.clientY, type: event.pointerType, time: performance.now(),
    hadSelection: document.getSelection()?.type === 'Range' };
});
stage.addEventListener('click', event => {
  const dragged = press && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 8;
  const held = press?.type === 'touch' && performance.now() - press.time > 500;
  const hadSelection = press?.hadSelection;
  press = null;
  if (!current || dragged || held) return;
  const selection = document.getSelection();
  if (selection?.type === 'Range' && stage.contains(selection.anchorNode) && !(hadSelection && event.detail < 2)) {
    // Double-clicking selects a word. Its paragraph ends up focused, whatever the first click did.
    if (event.detail === 2) {
      const block = blockAt(event);
      if (block && current.focus?.key !== blockKey(block.page, block.index)) setFocus(block);
    }
    return;
  }
  // This click only clears selected text. The focused paragraph stays.
  if (hadSelection) {
    selection?.removeAllRanges();
    return;
  }
  if (event.target.closest('.no-text')) return;

  setFocus(blockAt(event));
});

function pagePoint(element, { clientX, clientY }) {
  const bounds = element.getBoundingClientRect();
  const scale = bounds.width / SURFACE_WIDTH;
  return { x: (clientX - bounds.left) / scale, y: (clientY - bounds.top) / scale };
}

function blockAt(event) {
  if (view === 'text') {
    const paragraph = event.target.closest('.text-paragraph');
    return paragraph && blockFor(paragraph);
  }
  const element = event.target.closest('.pdf-page');
  if (!element) return null;
  const page = Number(element.dataset.page);
  const { x, y } = pagePoint(element, event);
  const index = (current.regions.get(page) ?? []).findIndex(region =>
    x >= region.x && x <= region.right && y >= region.y && y <= region.bottom);
  return index < 0 ? null : { page, index };
}

/* ---------- Selecting text on PDF pages ---------- */

// While a paragraph is focused, only its text can be selected.
function caretFor(event, block) {
  const target = document.elementFromPoint(event.clientX, event.clientY)?.closest('.pdf-page');
  const page = current.focus || !target ? block.page : Number(target.dataset.page);
  const regions = current.regions.get(page);
  if (!regions?.length || !regions[0].lines) return null;
  const { x, y } = pagePoint(current.pages[page - 1].element, event);
  const region = regions[current.focus ? block.index : nearestRegion(regions, x, y)];
  return caretAt(region, x, y, event.clientX);
}

stage.addEventListener('mousedown', event => {
  if (view !== 'pdf' || event.button || press?.type === 'touch' || !event.target.closest('.pdf-page')) return;
  event.preventDefault();
  if (document.activeElement !== stage) stage.focus({ preventScroll: true });
  document.getSelection().removeAllRanges();
  if (current.garbled) return;
  const block = blockAt(event);
  if (!block || (current.focus && current.focus.key !== blockKey(block.page, block.index))) return;
  const start = caretFor(event, block);
  if (!start) return;
  if (event.detail === 2) selectWord(start);
  if (event.detail > 2) selectRegion(current.regions.get(block.page)[block.index]);
  if (event.detail > 1) return;

  const session = current;
  let last = event;
  let dragging = false;
  let frame;
  const extend = () => {
    const end = current === session && caretFor(last, block);
    if (end) select(start, end);
  };
  // Keep scrolling while the pointer is held past the top or bottom edge.
  const scroll = () => {
    const bounds = stage.getBoundingClientRect();
    const past = last.clientY < bounds.top ? last.clientY - bounds.top : Math.max(0, last.clientY - bounds.bottom + 1);
    if (past && current === session) {
      stage.scrollTop += clamp(past / 3, -24, 24);
      extend();
    }
    frame = requestAnimationFrame(scroll);
  };
  const move = next => {
    if (!next.buttons) return stop();
    last = next;
    if (!dragging && Math.hypot(next.clientX - event.clientX, next.clientY - event.clientY) < 4) return;
    if (!dragging) frame = requestAnimationFrame(scroll);
    dragging = true;
    extend();
  };
  const stop = () => {
    cancelAnimationFrame(frame);
    document.removeEventListener('mousemove', move);
    document.removeEventListener('mouseup', stop);
  };
  document.addEventListener('mousemove', move);
  document.addEventListener('mouseup', stop);
});

document.addEventListener('copy', event => {
  if (!current || view !== 'pdf' || event.target.matches?.('input')) return;
  const text = selectedText(pages);
  if (!text) return;
  event.clipboardData.setData('text/plain', text);
  event.preventDefault();
});

let dragDepth = 0;
const hasFiles = event => event.dataTransfer?.types.includes('Files');
function showDrag(depth) {
  dragDepth = Math.max(0, depth);
  document.body.classList.toggle('is-dragging', dragDepth > 0);
}
document.addEventListener('dragenter', event => {
  if (!hasFiles(event)) return;
  event.preventDefault();
  showDrag(dragDepth + 1);
});
document.addEventListener('dragover', event => { if (hasFiles(event)) event.preventDefault(); });
document.addEventListener('dragleave', event => { if (hasFiles(event)) showDrag(dragDepth - 1); });
document.addEventListener('drop', event => {
  if (!hasFiles(event)) return;
  event.preventDefault();
  showDrag(0);
  if (event.dataTransfer.files.length === 1) openFile(event.dataTransfer.files[0]);
  else showStatus('Open one PDF at a time.', 5000);
});
