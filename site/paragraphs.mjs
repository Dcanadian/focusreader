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

  const lines = [];
  for (const row of rows) {
    let line;
    for (const run of row.runs.sort((a, b) => a.x - b.x)) {
      const reach = line?.runs.length === 1 && isMarker(line.text) ? run.height * 6 : Math.max(30, run.height * 2.7);
      if (!line || run.x - line.right > reach) {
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
      if (step > height * .55 && step < height * 1.5 &&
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

  return paragraphs.map(({ x, y, right, bottom, size, text, lines }) => ({
    x: Math.max(0, x - 5),
    y: Math.max(0, y - 2),
    right: Math.min(page.width, right + 5),
    bottom: Math.min(page.height, bottom + 2),
    size,
    text: showBullets(text),
    lines,
  }));
}
