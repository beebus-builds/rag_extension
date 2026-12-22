import { build } from 'esbuild';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

await build({
  entryPoints: [path.join(root, 'client/main.js')],
  bundle: true,
  format: 'iife',
  outfile: path.join(root, 'public/bundle.js'),
  target: ['chrome110'],
  logLevel: 'info',
});

await build({
  entryPoints: [path.join(root, 'mock/mock.js')],
  bundle: true,
  format: 'iife',
  outfile: path.join(root, 'public/mock-bundle.js'),
  target: ['chrome110'],
  logLevel: 'info',
});
