// Text recognition for scanned pages. The engine runs in a worker on this device and
// is only fetched, from this site, when a page needs it.
import { joinLines } from './paragraphs.mjs';

const vendor = new URL('./vendor/ocr/', import.meta.url);
const MAX_PIXELS = 7e6;
const DPI = 300;

export function createRecogniser(onActivity) {
  const jobs = [];
  let worker;
  let running = false;
  let closed = false;

  async function startWorker() {
    const { default: Tesseract } = await import('./vendor/ocr/tesseract.esm.min.js');
    const ready = await Tesseract.createWorker('eng', Tesseract.OEM.LSTM_ONLY, {
      workerPath: new URL('worker.min.js', vendor).href,
      corePath: new URL('core', vendor).href,
      langPath: vendor.href.replace(/\/$/, ''),
      workerBlobURL: false,
      errorHandler: () => {},
    });
    await ready.setParameters({ tessedit_pageseg_mode: Tesseract.PSM.AUTO });
    if (closed) ready.terminate();
    return ready;
  }

  async function run() {
    if (running) return;
    running = true;
    onActivity(true);
    while (jobs.length && !closed) {
      // Pages nearest to the reader go first.
      jobs.sort((a, b) => a.distance() - b.distance());
      const job = jobs.shift();
      try {
        worker ??= startWorker();
        job.resolve(await recognise(await worker, job.pdfPage, job.viewport));
      } catch (error) {
        worker = null;
        job.reject(error);
      }
    }
    running = false;
    if (!closed) onActivity(false);
  }

  return {
    read: (pdfPage, viewport, distance) => new Promise((resolve, reject) => {
      jobs.push({ pdfPage, viewport, distance, resolve, reject });
      run();
    }),
    close() {
      closed = true;
      jobs.length = 0;
      worker?.then(ready => ready.terminate(), () => {});
    },
  };
}

async function recognise(worker, pdfPage, viewport) {
  const scale = Math.min(
    DPI / 72 / viewport.scale,
    Math.sqrt(MAX_PIXELS / (viewport.width * viewport.height)),
  );
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(viewport.width * scale);
  canvas.height = Math.ceil(viewport.height * scale);
  await pdfPage.render({ canvas, viewport, transform: [scale, 0, 0, scale, 0, 0] }).promise;
  try {
    await worker.setParameters({ user_defined_dpi: String(Math.round(scale * viewport.scale * 72)) });
    const { data } = await worker.recognize(canvas, {}, { text: false, blocks: true });
    return layOut(data.blocks ?? [], scale, viewport);
  } finally {
    canvas.width = canvas.height = 0;
  }
}

function layOut(blocks, scale, viewport) {
  const textLayer = document.createElement('div');
  textLayer.className = 'textLayer';
  textLayer.style.width = `${viewport.width}px`;
  textLayer.style.height = `${viewport.height}px`;
  const pen = document.createElement('canvas').getContext('2d');
  const regions = [];

  for (const paragraph of blocks.flatMap(block => block.paragraphs)) {
    const lines = paragraph.lines
      .map(line => ({ ...line, words: line.words.filter(word => word.confidence > 25 && word.text.trim()) }))
      .filter(line => line.words.length);
    const words = lines.flatMap(line => line.words);
    const confidence = words.reduce((sum, word) => sum + word.confidence, 0) / words.length;
    // Marks and picture detail come back as low-confidence nonsense.
    if (!(confidence > 55) || !words.some(word => /[\p{L}\p{N}]/u.test(word.text))) continue;

    let text = '';
    const heights = [];
    const textLines = [];
    for (const line of lines) {
      const top = Math.min(...line.words.map(word => word.bbox.y0)) / scale;
      const height = Math.max(...line.words.map(word => word.bbox.y1)) / scale - top;
      heights.push(height);
      const lineText = line.words.map(word => word.text).join(' ');
      text = text ? joinLines(text, lineText) : lineText;
      const pieces = Object.assign([], { top, bottom: top + height });
      textLines.push(pieces);
      // One invisible word at a time, stretched to sit exactly over the scan.
      line.words.forEach((word, index) => {
        const span = document.createElement('span');
        const last = index === line.words.length - 1;
        const next = last ? word.bbox.x1 : Math.max(word.bbox.x1, line.words[index + 1].bbox.x0);
        span.textContent = last ? word.text : `${word.text} `;
        pen.font = `${height}px sans-serif`;
        const stretch = (next - word.bbox.x0) / scale / pen.measureText(span.textContent).width;
        span.style.cssText = `left:${word.bbox.x0 / scale}px;top:${top}px;font:${height}px/1 sans-serif;transform:scaleX(${stretch})`;
        pieces.push({ element: span, space: false });
        textLayer.append(span);
      });
    }

    heights.sort((a, b) => a - b);
    regions.push({
      x: Math.max(0, Math.min(...words.map(word => word.bbox.x0)) / scale - 5),
      y: Math.max(0, Math.min(...words.map(word => word.bbox.y0)) / scale - 3),
      right: Math.min(viewport.width, Math.max(...words.map(word => word.bbox.x1)) / scale + 5),
      bottom: Math.min(viewport.height, Math.max(...words.map(word => word.bbox.y1)) / scale + 3),
      size: heights[heights.length >> 1],
      text,
      lines: textLines,
    });
  }
  return { textLayer, regions };
}
