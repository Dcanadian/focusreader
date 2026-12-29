// Helpers for dark mode: where a page's images are, and how light an area is.

const multiply = (m, n) => [
  m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
];

function bounds(m, [left, top, right, bottom]) {
  const points = [[left, top], [right, top], [left, bottom], [right, bottom]]
    .map(([x, y]) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]);
  const xs = points.map(([x]) => x);
  const ys = points.map(([, y]) => y);
  return { x: Math.min(...xs), y: Math.min(...ys), right: Math.max(...xs), bottom: Math.max(...ys) };
}

const overlap = (a, b) => ({
  x: Math.max(a.x, b.x), y: Math.max(a.y, b.y),
  right: Math.min(a.right, b.right), bottom: Math.min(a.bottom, b.bottom),
});

// Follow the page's drawing commands to find the visible area of each image.
export function findImages({ fnArray, argsArray }, OPS, viewport, includeMasks = false) {
  // One-bit scans are often stored as masks.
  const masks = includeMasks ? [OPS.paintImageMaskXObject, OPS.paintSolidColorImageMask] : [];
  const images = [];
  const stack = [];
  let matrix = viewport.transform;
  let clip = { x: 0, y: 0, right: viewport.width, bottom: viewport.height };
  let clipping = false;
  fnArray.forEach((fn, index) => {
    const args = argsArray[index];
    if (fn === OPS.save || fn === OPS.paintFormXObjectBegin) {
      stack.push([matrix, clip]);
      if (fn !== OPS.save && args?.[0]) matrix = multiply(matrix, args[0]);
    } else if (fn === OPS.restore || fn === OPS.paintFormXObjectEnd) {
      if (stack.length) [matrix, clip] = stack.pop();
    } else if (fn === OPS.transform) {
      matrix = multiply(matrix, args);
    } else if (fn === OPS.clip || fn === OPS.eoClip) {
      clipping = true;
    } else if (fn === OPS.constructPath) {
      if (clipping && args[2]) clip = overlap(clip, bounds(matrix, args[2]));
      clipping = false;
    } else if (fn === OPS.paintImageXObject || fn === OPS.paintInlineImageXObject || masks.includes(fn)) {
      const area = overlap(clip, bounds(matrix, [0, 0, 1, 1]));
      if (area.right - area.x > 4 && area.bottom - area.y > 4) images.push(area);
    }
  });
  return images;
}

const SAMPLE = 48;
export function sampleTone(source, area, scale = 1) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = SAMPLE;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  const { x, y, right, bottom } = area ?? { x: 0, y: 0, right: source.width, bottom: source.height };
  context.drawImage(source, x * scale, y * scale, (right - x) * scale, (bottom - y) * scale, 0, 0, SAMPLE, SAMPLE);
  const { data } = context.getImageData(0, 0, SAMPLE, SAMPLE);
  let brightness = 0;
  let paper = 0;
  for (let i = 0; i < data.length; i += 4) {
    const [r, g, b] = [data[i], data[i + 1], data[i + 2]];
    brightness += (.299 * r + .587 * g + .114 * b) / 255;
    if (Math.min(r, g, b) > 200 && Math.max(r, g, b) - Math.min(r, g, b) < 40) paper++;
  }
  const count = SAMPLE * SAMPLE;
  return { brightness: brightness / count, paperLike: paper / count > .55 };
}
