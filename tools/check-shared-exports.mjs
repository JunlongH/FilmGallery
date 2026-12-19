import assert from 'node:assert/strict';
import { access, readdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const root = fileURLToPath(new URL('../packages/shared/', import.meta.url));
const require = createRequire(import.meta.url);
const manifest = require(path.join(root, 'package.json'));
for (const conditions of Object.values(manifest.exports)) {
  for (const target of Object.values(conditions)) await access(path.join(root, target));
}
for (const file of await readdir(root, { recursive: true })) {
  if (!file.endsWith('.mjs') || file.split(path.sep).includes('node_modules')) continue;
  const source = path.resolve(root, file);
  const common = require(source.slice(0, -4) + '.js');
  const esm = await import(pathToFileURL(source));
  assert.deepEqual(Object.keys(esm).filter(key => key !== 'default').sort(), Object.keys(common).sort(), file);
  for (const key of Object.keys(common)) assert.strictEqual(esm[key], common[key], file + ' / ' + key);
}
