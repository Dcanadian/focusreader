import { cp, mkdir } from 'node:fs/promises';

const source = new URL('./node_modules/pdfjs-dist/', import.meta.url);
const destination = new URL('./site/vendor/', import.meta.url);
const files = [
  'LICENSE',
  'build/pdf.min.mjs',
  'build/pdf.worker.min.mjs',
  'web/pdf_viewer.css',
  'cmaps/',
  'iccs/',
  'standard_fonts/',
  'wasm/',
];

await mkdir(destination, { recursive: true });
await Promise.all(files.map(file => cp(new URL(file, source), new URL(file, destination), {
  recursive: true,
})));

// Text recognition for scans.
const ocr = new URL('ocr/', destination);
const modules = new URL('./node_modules/', import.meta.url);
await mkdir(new URL('core/', ocr), { recursive: true });
await Promise.all([
  ['tesseract.js/dist/tesseract.esm.min.js', 'tesseract.esm.min.js'],
  ['tesseract.js/dist/worker.min.js', 'worker.min.js'],
  ['tesseract.js/LICENSE.md', 'LICENSE.md'],
  ['tesseract.js-core/LICENSE', 'core/LICENSE'],
  ...['', '-simd', '-relaxedsimd'].map(kind => [
    `tesseract.js-core/tesseract-core${kind}-lstm.wasm.js`, `core/tesseract-core${kind}-lstm.wasm.js`,
  ]),
  ['@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz', 'eng.traineddata.gz'],
].map(([from, to]) => cp(new URL(from, modules), new URL(to, ocr))));
