const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const output = path.join(root, 'src', 'renderer', 'ocr-runtime');
fs.mkdirSync(output, { recursive: true });
const files = {
  'tesseract.min.js': 'tesseract.js/dist/tesseract.min.js',
  'worker.min.js': 'tesseract.js/dist/worker.min.js',
  'eng.traineddata.gz': '@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz',
  'LICENSE-tesseract.txt': 'tesseract.js/LICENSE.md',
};
for (const name of ['tesseract-core-lstm', 'tesseract-core-simd-lstm']) {
  for (const suffix of ['.wasm.js', '.wasm']) files[name + suffix] = `tesseract.js-core/${name}${suffix}`;
}
for (const [name, source] of Object.entries(files)) {
  fs.copyFileSync(path.join(root, 'node_modules', source), path.join(output, name));
}
