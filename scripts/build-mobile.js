import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const assets = path.join(root, 'android/app/src/main/assets/mobile');
fs.mkdirSync(assets, { recursive: true });

await build({
  entryPoints: [path.join(root, 'mobile/main.js')],
  bundle: true,
  format: 'iife',
  outfile: path.join(assets, 'bundle.js'),
  target: ['chrome90'],
  minify: !process.argv.includes('--no-minify'),
  legalComments: 'none',
  logLevel: 'info',
});

for (const f of ['index.html', 'styles.css']) {
  fs.copyFileSync(path.join(root, 'mobile', f), path.join(assets, f));
}
console.log('Mobile assets written to', path.relative(root, assets));
