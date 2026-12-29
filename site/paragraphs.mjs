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
      if (!line || run.x - line.right > Math.max(30, run.height * 2.7)) {
        line = { ...run, pieces: [{ element: run.element, space: false }] };
        lines.push(line);
        continue;
      }
      const wordGap = run.x - line.right > Math.min(line.height, run.height) * .12;
      line.text += (wordGap ? ' ' : '') + run.text;
      line.pieces.push({ element: run.element, space: wordGap });
      line.right = Math.max(line.right, run.right);
      line.y = Math.min(line.y, run.y);
      line.bottom = Math.max(line.bottom, run.bottom);
      line.height = Math.max(line.height, run.height);
    }
  }

  const paragraphs = [];
  for (const line of lines) {
    let match;
    let bestDistance = Infinity;
    for (let i = paragraphs.length - 1; i >= 0; i--) {
      const paragraph = paragraphs[i];
      const previous = paragraph.last;
      const step = line.bottom - previous.bottom;
      const height = Math.max(line.height, previous.height);
      const substantialOverlap = line.x < previous.right && line.right > previous.x;
      const sameMargin = Math.abs(line.x - paragraph.x) < height * .6;
      const firstLineIndent = line.x - paragraph.x >= height * .9 &&
        Math.abs(previous.x - paragraph.x) < height * .6;
      if (step > height * .55 && step < height * 1.5 &&
          Math.min(line.height, previous.height) / height >= .82 &&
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
    text,
    lines,
  }));
}
