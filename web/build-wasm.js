import { execFileSync } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const directory = path.dirname(fileURLToPath(import.meta.url));
const bindings = path.join(directory, '../build/bindings');
await mkdir(bindings, { recursive: true });
const cargo = execFileSync('cargo', [
  'build', '--locked', '--release', '-p', 'portmount-rewriter',
  '--target', 'wasm32-unknown-unknown', '--message-format=json-render-diagnostics',
], { cwd: directory, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
const artifact = cargo.trim().split('\n').map(line => JSON.parse(line))
  .flatMap(event => event.filenames || []).find(file => file.endsWith('.wasm'));
if (!artifact) throw new Error('Missing WebAssembly artifact');
execFileSync('wasm-bindgen', [artifact, '--target', 'no-modules',
  '--out-dir', bindings, '--out-name', 'rewriter'], { stdio: 'inherit' });
