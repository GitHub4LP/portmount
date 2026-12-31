import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { brotliCompressSync, constants } from 'node:zlib';
import { copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const directory = path.dirname(fileURLToPath(import.meta.url));
const output = path.join(directory, '../build/web');
const compat = path.join(output, 'compat');
const bindings = path.join(directory, '../build/bindings');
await mkdir(compat, { recursive: true });
const wasm = await readFile(path.join(bindings, 'rewriter_bg.wasm'));
await copyFile(path.join(bindings, 'rewriter.js'), path.join(compat, 'rewriter.js'));
await writeFile(path.join(compat, 'rewriter.wasm'), wasm);
await writeFile(path.join(compat, 'rewriter.wasm.br'), brotliCompressSync(wasm, {
  params: { [constants.BROTLI_PARAM_QUALITY]: 6 },
}));
const result = await build({
  absWorkingDir: directory, entryPoints: ['compat/index.js'], bundle: true, write: false,
  format: 'iife', globalName: 'ProxyToolkitCompat', platform: 'browser', target: 'es2022',
  minify: true, legalComments: 'none', metafile: true,
});
const packages = new Map();
for (const input of Object.keys(result.metafile.inputs)) {
  if (!input.includes('node_modules/') || input.startsWith('(')) continue;
  let current = path.dirname(path.resolve(directory, input));
  while (current !== path.dirname(current)) {
    try {
      const info = JSON.parse(await readFile(path.join(current, 'package.json'), 'utf8'));
      if (info.name) { packages.set(info.name, { directory: current, info }); break; }
    } catch {}
    current = path.dirname(current);
  }
}
const notices = ['Bundled third-party notices:'];
for (const [name, { directory: root, info }] of [...packages].sort()) {
  const files = (await readdir(root)).filter(file => /^(license|licence|copying)(\.|$)/i.test(file));
  notices.push(`${name} ${info.version} (${info.license})`);
  if (files.length) {
    for (const file of files) notices.push(await readFile(path.join(root, file), 'utf8'));
  } else {
    const source = await readFile(path.join(root, info.main), 'utf8');
    const header = source.match(/^\s*\/\*([\s\S]*?)\*\//)?.[1];
    if (!header?.includes('Copyright')) throw new Error('Missing bundled license for ' + name);
    notices.push(header);
  }
}
const compiler = '/*!\n' + notices.join('\n\n').replaceAll('*/', '* /') + '\n*/\n' + result.outputFiles[0].text;
async function bundle(entry) {
  const built = await build({
    absWorkingDir: directory, entryPoints: [entry], bundle: true, write: false,
    format: 'iife', platform: 'browser', target: 'es2022', minify: true, legalComments: 'none',
  });
  return built.outputFiles[0].contents;
}
const runtime = await bundle('compat/runtime/runtime.js');
const module = await readFile(path.join(directory, 'compat/runtime/runtime.mjs'));
const worker = await bundle('worker/index.ts');

// Hash the exact bytes served by the proxy.
const sri = bytes => 'sha256-' + createHash('sha256').update(bytes).digest('base64');
const bootstrap = `const ptBootstrapSRI = ${JSON.stringify({
  compiler: sri(compiler), runtime: sri(runtime), module: sri(module), wasm: sri(wasm),
})};\n`;
await mkdir(path.join(output, 'static'), { recursive: true });
await writeFile(path.join(output, 'compat/compiler.js'), compiler);
await writeFile(path.join(output, 'compat/runtime.js'), runtime);
await writeFile(path.join(output, 'compat/runtime.mjs'), module);
await writeFile(path.join(output, 'unified_service_worker.js'), Buffer.concat([Buffer.from(bootstrap), worker]));
await writeFile(path.join(output, 'navigation_interceptor.js'), await bundle('navigation_interceptor.js'));
await writeFile(path.join(output, 'sw_client.js'), await bundle('sw_client.ts'));
for (const name of ['static/index.html', 'static/app.js', 'static/style.css']) {
  await copyFile(path.join(directory, name), path.join(output, name));
}
