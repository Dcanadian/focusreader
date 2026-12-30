// Mouse text selection for PDF pages. A PDF's text is many separately placed pieces, and
// browsers jump to unrelated ones when a drag crosses a gap. This follows the lines and
// paragraphs found in the page instead.
import { joinLines, showBullets } from './paragraphs.mjs';

const pieces = new WeakMap();

// Group each paragraph's pieces, in reading order, so a range never strays outside it.
export function groupText(textLayer, regions) {
  const groups = regions.map((region, index) => {
    const group = document.createElement('span');
    group.className = 'markedContent paragraph';
    region.lines.forEach((line, lineIndex) => {
      for (const { element, space } of line) {
        pieces.set(element, { region: index, line: lineIndex, space });
        group.append(element);
      }
    });
    return group;
  });
  textLayer.replaceChildren(...groups);
  return groups;
}

const gap = (value, start, end) => Math.max(start - value, value - end, 0);

function offsetIn(node, x) {
  const range = document.createRange();
  let low = 0;
  let high = node.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    range.setStart(node, middle);
    range.setEnd(node, middle + 1);
    const { left, width } = range.getBoundingClientRect();
    if (x > left + width / 2) low = middle + 1;
    else high = middle;
  }
  return low;
}

function edge(region, atEnd) {
  const line = region.lines.at(atEnd ? -1 : 0);
  const node = line.at(atEnd ? -1 : 0).element.firstChild;
  return { node, offset: atEnd ? node.length : 0 };
}

// The text position nearest a point. x and y are in page units, clientX is on screen.
export function caretAt(region, x, y, clientX) {
  if (y < region.y) return edge(region, false);
  if (y > region.bottom) return edge(region, true);
  let nearest;
  let best = Infinity;
  for (const line of region.lines) {
    const distance = Math.abs((line.top + line.bottom) / 2 - y);
    if (distance < best) [nearest, best] = [line, distance];
  }
  let piece;
  best = Infinity;
  for (const { element } of nearest) {
    const bounds = element.getBoundingClientRect();
    const distance = gap(clientX, bounds.left, bounds.right);
    if (distance < best) [piece, best] = [element, distance];
  }
  const node = piece.firstChild;
  return { node, offset: offsetIn(node, clientX) };
}

export function nearestRegion(regions, x, y) {
  let nearest = -1;
  let best = Infinity;
  regions.forEach((region, index) => {
    const distance = Math.hypot(gap(x, region.x, region.right), gap(y, region.y, region.bottom));
    if (distance < best) [nearest, best] = [index, distance];
  });
  return nearest;
}

export function select(from, to) {
  document.getSelection().setBaseAndExtent(from.node, from.offset, to.node, to.offset);
}

export function selectRegion(region) {
  select(edge(region, false), edge(region, true));
}

export function selectWord({ node, offset }) {
  const letter = /[\p{L}\p{N}\p{M}'’_-]/u;
  const text = node.data;
  let start = Math.min(offset, text.length - 1);
  if (!letter.test(text[start] ?? '') && start > 0) start--;
  let end = start + 1;
  while (start > 0 && letter.test(text[start - 1])) start--;
  while (end < text.length && letter.test(text[end])) end++;
  select({ node, offset: start }, { node, offset: end });
}

// Copy as flowing text: wrapped lines rejoin, and paragraphs are separated by a blank line.
export function selectedText(root) {
  const selection = document.getSelection();
  if (!selection.rangeCount || selection.isCollapsed) return '';
  const range = selection.getRangeAt(0);
  const paragraphs = [];
  for (const group of root.querySelectorAll('.paragraph')) {
    if (!range.intersectsNode(group)) continue;
    const lines = [];
    let lineNumber = -1;
    for (const element of group.children) {
      const node = element.firstChild;
      if (!node || !range.intersectsNode(node)) continue;
      const part = node.data.slice(
        range.startContainer === node ? range.startOffset : 0,
        range.endContainer === node ? range.endOffset : undefined,
      );
      const { line, space } = pieces.get(element);
      if (line !== lineNumber) lines.push(part);
      else lines.push(lines.pop() + (space ? ' ' : '') + part);
      lineNumber = line;
    }
    const text = lines.map(line => line.replace(/\s+/g, ' ')).filter(line => line.trim())
      .reduce((all, line) => all ? joinLines(all.trimEnd(), line.trimStart()) : line, '');
    if (text) paragraphs.push(text);
  }
  return showBullets(paragraphs.join('\n\n'));
}
