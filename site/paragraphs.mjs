// Rejoin words that were hyphenated across a line break.
export function joinLines(text, next) {
  return /\p{Ll}[-\u00ad]$/u.test(text) && /^\p{Ll}/u.test(next)
    ? text.slice(0, -1) + next
    : `${text} ${next}`;
}

// A line is its pieces of text plus its vertical extent.
function asLine({ pieces, y, bottom }) {
  return Object.assign(pieces, { top: y, bottom });
}

// List markers. Symbol fonts put their bullets in the private range U+F000 to U+F0FF.
const BULLET = /^[•◦▪▫●○■□◆◇‣⁃∙·➢➤►✓✔❖\uf000-\uf0ff]$/u;
const PLAIN_MARKER = /^(?:[-–—*o]|\(?(?:\d{1,3}|[A-Za-z]|[ivxIVX]{1,5})[.)])$/u;
const INLINE_BULLET = /^[•◦▪▫●○■□◆◇‣⁃∙➢➤►✓✔❖\uf000-\uf0ff]\s*\S/u;
const INLINE_MARKER = /^(?:[-–—*]|\(?\d{1,2}[.)])\s+\S/u;
const isMarker = text => BULLET.test(text) || PLAIN_MARKER.test(text);

export const showBullets = text => text.replace(/[\uf000-\uf0ff]/gu, '•');

// Note whether a line opens a list item, and where the item's text starts. A marker's
// own font can be larger, so measure the line by its words.
function readMarker(line) {
  const [first, second] = line.runs;
  // The widest piece gives the line's type size. A stray symbol should not.
  line.height = line.runs.reduce((a, b) => b.right - b.x > a.right - a.x ? b : a).height;
  const separate = second && (BULLET.test(first.text) ||
    PLAIN_MARKER.test(first.text) && second.x - first.right > second.height * .4);
  if (separate) {
    const words = line.runs.slice(1);
    line.marker = 'certain';
    line.bodyX = second.x;
    line.bottom = Math.max(...words.map(run => run.bottom));
  } else if (INLINE_BULLET.test(line.text)) {
    line.marker = 'certain';
  } else if (INLINE_MARKER.test(line.text)) {
    // Ordinary sentences can also wrap onto a dash or a number.
    line.marker = 'possible';
  }
}

// A sentence that stops well short of the paragraph's right edge, with room left for the
// next word, was the last line of its paragraph.
function endedEarly(line, paragraph) {
  const { last } = paragraph;
  if (paragraph.lines.length < 2 || !/[.:!?]["”’)]?$/u.test(last.text)) return false;
  if (Math.abs(line.x - last.x) > line.height * .6 && !paragraph.marker) return false;
  const word = line.text.split(/\s/u)[0].length / line.text.length * (line.right - line.x);
  return last.right + word + line.height * 1.5 < paragraph.right;
}

function opensItem(line, paragraph) {
  if (line.marker !== 'possible') return line.marker === 'certain';
  return Boolean(paragraph.marker) || /[.:;!?]["”’)]?$/u.test(paragraph.last.text);
}

// Whether a line continues a list item, whose text usually hangs to the right of its marker.
function continuesItem(line, paragraph, height, columnRight) {
  if (paragraph.bodyX === undefined) {
    if (paragraph.lines.length > 1) return Math.abs(line.x - paragraph.last.x) < height * .9;
    return line.x - paragraph.x < height * 4 && line.x - paragraph.x > -height * .6;
  }
  if (Math.abs(line.x - paragraph.bodyX) < height * .9) return true;
  // Some lists wrap back to the margin. Then the line above must have been a full one.
  const wrapsToMargin = paragraph.lines.length === 1 || paragraph.last.x < paragraph.bodyX - height * .9;
  return wrapsToMargin && line.x < paragraph.bodyX && line.x > paragraph.x - height * 4 &&
    paragraph.last.right > columnRight - height * 6;
}

// Where a column of text starts partway along several rows. The gap between columns can be
// as narrow as a wide space, so look for right-hand text that lines up row after row.
function findColumnStarts(rows) {
  const starts = [];
  rows.forEach(({ runs }, row) => {
    for (let index = 1; index < runs.length; index++) {
      const run = runs[index];
      const gap = run.x - runs[index - 1].right;
      if (gap < run.height * .7) continue;
      const left = runs[index - 1].right - runs[0].x;
      const right = runs.at(-1).right - run.x;
      if (left < run.height * 8 || right < run.height * 8) continue;
      const start = starts.find(({ x }) => Math.abs(x - run.x) < run.height * .3);
      if (!start) {
        starts.push({ x: run.x, row, streak: 1, longest: 1 });
        continue;
      }
      // Stretched words line up by chance now and then, but not on neighbouring rows.
      start.streak = row - start.row <= 2 ? start.streak + 1 : 1;
      start.longest = Math.max(start.longest, start.streak);
      start.row = row;
    }
  });
  return starts.filter(({ longest }) => longest >= 4).map(({ x }) => x);
}

// Whether a line ran out of room, so that the next one continues it.
function isFull(line, next, right) {
  // Short entries and table cells are not wrapped text.
  if (right - line.x < line.height * 18) return false;
  const word = next.text.split(/\s/u)[0].length / next.text.length * (next.right - next.x);
  return line.right + word + line.height * .8 > right;
}

// The distance between lines on a page set with 1.5 or double spacing, otherwise 0.
function findLooseStep(lines, rightOf) {
  const loose = [];
  let tight = 0;
  lines.forEach((line, index) => {
    const next = lines.slice(index + 1).find(other => other.x < line.right && other.right > line.x);
    if (!next || Math.min(line.height, next.height) / Math.max(line.height, next.height) < .9) return;
    const step = (next.bottom - line.bottom) / line.height;
    const indent = line.x - next.x;
    if (indent < -line.height * .6 || indent > line.height * 6 || !isFull(line, next, rightOf(line))) return;
    if (step < 1.5) tight++;
    else if (step < 3) loose.push(step);
  });
  if (loose.length < 2 || loose.length <= tight) return 0;
  loose.sort((a, b) => a - b);
  // Gaps between paragraphs are larger, so take a low value rather than the middle.
  return loose[Math.floor(loose.length * .3)];
}

// Read down each column before moving to the next. Tables keep their row order.
function inReadingOrder(paragraphs, pageHeight) {
  if (paragraphs.length < 2 || paragraphs.length > 300) return paragraphs;
  const across = (a, b) => Math.min(a.right, b.right) - Math.max(a.x, b.x) > 2;
  const beside = (a, b) => !across(a, b) && a.y < b.bottom && b.y < a.bottom;
  const inColumns = paragraphs.filter(a => paragraphs.some(b => beside(a, b)));
  const size = list => list.reduce((sum, { text }) => sum + text.length, 0);
  if (size(inColumns.filter(({ lines }) => lines.length > 2)) <= size(inColumns) * .5) return paragraphs;

  // Page numbers and running titles stay at the ends.
  const isEdge = ({ lines, text }) => lines.length === 1 && text.length < 90;
  const head = paragraphs.filter(item => isEdge(item) && item.bottom < pageHeight * .07);
  const foot = paragraphs.filter(item => isEdge(item) && item.y > pageHeight * .93);
  const body = paragraphs.filter(item => !head.includes(item) && !foot.includes(item));

  const comesFirst = (a, b) => {
    if (across(a, b)) return a.y < b.y;
    if (a.x > b.x) return false;
    // Something running across both columns, such as a heading, starts a new set of columns.
    const [upper, lower] = a.y < b.y ? [a, b] : [b, a];
    const divided = body.some(c => c !== a && c !== b && c.y > upper.y && c.y < lower.y && across(c, a) && across(c, b));
    return divided ? a.y < b.y : true;
  };
  const before = new Map(body.map(b => [b, body.filter(a => a !== b && comesFirst(a, b))]));
  // Across a divider, the upper item leads even when it is on the right.
  for (const [b, list] of before) {
    for (const a of body) {
      if (a !== b && !list.includes(a) && !before.get(a).includes(b) && a.y < b.y) list.push(a);
    }
  }
  const ordered = [];
  const visited = new Set();
  const visit = item => {
    if (visited.has(item)) return;
    visited.add(item);
    before.get(item).forEach(visit);
    ordered.push(item);
  };
  body.forEach(visit);
  return [...head, ...ordered, ...foot];
}

// PDF text layers contain positioned runs. Rebuild visual lines first, then
// group nearby lines that share a column and a similar type size.
export function findParagraphs(textLayer) {
  const page = textLayer.getBoundingClientRect();
  const runs = [...textLayer.querySelectorAll('span:not(.markedContent)')]
    .filter(span => span.textContent.trim() && !span.querySelector('span'))
    .map(span => {
      const rect = span.getBoundingClientRect();
      return {
        x: rect.left - page.left,
        y: rect.top - page.top,
        right: rect.right - page.left,
        bottom: rect.bottom - page.top,
        height: rect.height,
        text: span.textContent.trim(),
        element: span,
      };
    })
    .filter(run => run.height > 1 && run.right > run.x);

  const rows = [];
  for (const run of runs.sort((a, b) => a.bottom - b.bottom)) {
    let row = rows.at(-1);
    if (!row || run.bottom - row.bottom > Math.max(2, Math.min(row.height, run.height) * .32)) {
      row = { bottom: run.bottom, height: run.height, runs: [] };
      rows.push(row);
    }
    row.runs.push(run);
  }

  for (const row of rows) row.runs.sort((a, b) => a.x - b.x);
  const columnStarts = findColumnStarts(rows);

  const lines = [];
  for (const row of rows) {
    let line;
    for (const run of row.runs) {
      const reach = line?.runs.length === 1 && isMarker(line.text) ? run.height * 6 : Math.max(30, run.height * 2.7);
      const newColumn = line && run.x - line.right > run.height * .7 &&
        columnStarts.some(x => Math.abs(x - run.x) < run.height * .3);
      if (!line || newColumn || run.x - line.right > reach) {
        line = { ...run, runs: [run], pieces: [{ element: run.element, space: false }] };
        lines.push(line);
        continue;
      }
      const wordGap = run.x - line.right > Math.min(line.height, run.height) * .12;
      line.text += (wordGap ? ' ' : '') + run.text;
      line.pieces.push({ element: run.element, space: wordGap });
      line.runs.push(run);
      line.right = Math.max(line.right, run.right);
      line.y = Math.min(line.y, run.y);
      line.bottom = Math.max(line.bottom, run.bottom);
      line.height = Math.max(line.height, run.height);
    }
  }

  lines.forEach(readMarker);

  const rightOf = line => Math.max(...lines
    .filter(other => Math.abs(other.x - line.x) < line.height * 6).map(other => other.right));
  const looseStep = findLooseStep(lines, rightOf);

  const paragraphs = [];
  for (const line of lines) {
    const columnRight = Math.max(...lines
      .filter(other => other.x < line.right && other.right > line.x).map(other => other.right));
    let match;
    let bestDistance = Infinity;
    for (let i = paragraphs.length - 1; i >= 0; i--) {
      const paragraph = paragraphs[i];
      const previous = paragraph.last;
      const step = line.bottom - previous.bottom;
      const height = Math.max(line.height, previous.height);
      const substantialOverlap = line.x < previous.right && line.right > previous.x;
      const sameMargin = Math.abs(line.x - paragraph.x) < height * .6;
      if (opensItem(line, paragraph) || endedEarly(line, paragraph)) continue;
      if (paragraph.marker && !continuesItem(line, paragraph, height, columnRight)) continue;
      const firstLineIndent = !paragraph.marker && line.x - paragraph.x >= height * .9 &&
        Math.abs(previous.x - paragraph.x) < height * .6;
      const close = step < height * 1.5 ||
        step < height * looseStep * 1.12 && isFull(previous, line, rightOf(previous));
      if (step > height * .55 && close &&
          Math.min(line.height, previous.height) / height >= .9 &&
          (substantialOverlap || sameMargin) && !firstLineIndent && step < bestDistance) {
        match = paragraph;
        bestDistance = step;
      }
    }

    if (!match) {
      paragraphs.push({ ...line, size: line.height, last: line, lines: [asLine(line)] });
      continue;
    }
    match.x = Math.min(match.x, line.x);
    match.right = Math.max(match.right, line.right);
    match.bottom = Math.max(match.bottom, line.bottom);
    if (match.marker && match.lines.length === 1) match.bodyX ??= line.x;
    match.text = joinLines(match.text, line.text);
    match.lines.push(asLine(line));
    match.last = line;
  }

  return inReadingOrder(paragraphs, page.height).map(({ x, y, right, bottom, size, text, lines }) => ({
    x: Math.max(0, x - 5),
    y: Math.max(0, y - 2),
    right: Math.min(page.width, right + 5),
    bottom: Math.min(page.height, bottom + 2),
    size,
    text: showBullets(text),
    lines,
  }));
}
