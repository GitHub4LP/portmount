// Chromium loads the unmodified app through /gate/ and the proxy binary.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { createHash } = require('node:crypto');
const { gzipSync } = require('node:zlib');
const { spawn, execFileSync } = require('node:child_process');
const { chromium } = require('playwright');
const { WebSocketServer } = require('ws');

const requests = [];
const upgradedSockets = new Set();
const rootFixture = name => fs.readFileSync(path.join(__dirname, 'fixtures', name));
const integrityAssets = {
  'classic.js': '\uFEFF(window.sriClassic ||= []).push([document.currentScript.id, new URL(document.URL).pathname, location.pathname]);\r\n',
  'entry.mjs': `import * as adjacent from './leaf.mjs';
    import * as rooted from '/sri/assets/leaf.mjs';
    window.sriRuns = (window.sriRuns || 0) + 1;
    window.sriModule = [import.meta.url, adjacent.url].map(u => {const x = new URL(u); return x.pathname+x.search+x.hash});
    export const same = adjacent === rooted && rooted === await import('./leaf.mjs');`,
  'style.css': '#sri {color:rgb(11,22,33); background-image:url("./pixel.svg?sri")}',
};
const integrityHash = (algorithm, bytes) => algorithm + '-' + createHash(algorithm).update(bytes).digest('base64');
const delayedEntry = `import * as adjacent from './leaf.mjs?v=%2f#one';
  window.loadAgain = async path => [adjacent === await import(path), adjacent.url, window.leafRuns || 0];`;
const dynamicEntry = `window.loadModule = path => import(path);
  window.loadLiteral = () => import('/sri/assets/leaf.mjs?late');`;
const preparedEntry = `import * as leaf from '../leaf.mjs';
  window.loadedEntry = [new URL(import.meta.url).pathname, leaf];`;
const scopedEntry = `import * as leaf from 'pkg/leaf.mjs';
  window.scoped = [leaf, import.meta.resolve('pkg/leaf.mjs')];`;
const mapDependency = 'export const path = new URL(document.URL).pathname;';
const nativeDep = 'window.depRuns=(window.depRuns||0)+1; export const url=import.meta.url, page=location.pathname;';
const staticEntry = dependency => `import * as dep from "./${dependency}"; window.staticDep=dep;`;
const mapRunner = exact => `import * as selected from '${exact ? '/sri/original.mjs' : 'selected'}';
  window.mapResult = selected === await import('/sri/map-dep.mjs') && selected === await import('selected') &&
    selected === await import('./map-dep.mjs') && import.meta.resolve('selected') === import.meta.resolve('./map-dep.mjs')
    ? selected.path : 'duplicate';`;
function assetIntegrity(name, mismatch) {
  const bytes = integrityAssets[name];
  return integrityHash('sha256', bytes) + ' ' + integrityHash('sha384', mismatch ? bytes + '\n' : bytes);
}
const relativePageHTML = () => rootFixture('root-app.html').toString()
  .replace('</head>', '<script src="./relative.js" defer></script><link rel="stylesheet" href="./style.css"></head>')
  .replace('</body>', '<a id="error-back" href="/dir/page">Back</a></body>');
let server, upstream, proxy, browser, origin, upstreamOrigin, prefix, parserStylesheet, beforeDelayedModule;
let documentTail;
const sockets = new WebSocketServer({ noServer: true });
const upgrades = [];
sockets.on('headers', headers => headers.push('Set-Cookie: socketAck=ok; Path=/account; HttpOnly'));
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const send = (res, status, type, body, headers = {}) => {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', ...headers });
  res.end(body);
};

async function serve(req, res) {
  const url = new URL(req.url, upstreamOrigin);
  const logical = url.pathname;
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = Buffer.concat(chunks).toString();
  requests.push({ path: logical, url: req.url, method: req.method, body, tag: req.headers['x-test'],
    mode: req.headers['sec-fetch-mode'], referrer: req.headers.referer, contentType: req.headers['content-type'],
    authorization: 'authorization' in req.headers, relay: 'x-proxy-toolkit-redirect' in req.headers });
  if (logical === '/first-document') {
    const tab = req.headers['x-test'] === 'A' ? 'A' : 'B';
    return send(res, 200, 'text/html', '<!doctype html><h1>Tab ' + tab + '</h1>', {
      'Set-Cookie': 'session=fixture; Path=/account; HttpOnly; SameSite=Lax', 'X-First-Document': tab });
  }
  if (logical === '/first-attachment') return send(res, 200, 'text/html', '<p>Download</p>',
    { 'Content-Disposition': 'attachment; filename="example.html"' });
  if (logical === '/stream/page') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.write('<!doctype html><title>Stream</title><main id="early">首屏</main>' + ' '.repeat(4096));
    await documentTail;
    return res.end(`<script integrity="${integrityHash('sha256', 'bad')}" src="/frame/blocked.js"></script>
      <script>window.finishedPath = location.pathname; window.internal = document.body.querySelectorAll('[data-pt-internal]').length;</script>
      <p id="last">完成</p>`);
  }
  if (logical === '/gallery') return send(res, 200, 'text/html', `<!doctype html>
    <link rel="preload" as="image" imagesrcset="../pixel.svg?a,b 1x">
    <picture><source srcset="../pixel.svg?a,b 1x"><img></picture>
    <img srcset="../pixel.svg?static 1x">`);
  if (logical.startsWith('/charset/')) {
    const gbk = text => Buffer.from(text.replaceAll('中文', '\xd6\xd0\xce\xc4'), 'latin1');
    const js = 'text/javascript';
    if (logical === '/charset/page') return send(res, 200, 'text/html', gbk(`<!doctype html><meta charset=gbk>
      <link rel="stylesheet" href="style.css"><p>中文</p><script>window.inlineText = '中文'</script>
      <script src="inherit.js"></script><script type="module" src="module.js"></script>`));
    if (logical === '/charset/utf') return send(res, 200, 'text/html; charset=utf-8', `<!doctype html>
      <link rel="stylesheet" href="style.css"><script src="bom.js"></script>
      <script charset="gbk" src="inherit.js"></script><script crossorigin src="/charset/header.js"></script>`);
    if (logical === '/charset/inherit.js') return send(res, 200, js, gbk('window.inherited = "中文"'));
    if (logical === '/charset/header.js') return send(res, 200, js + '; charset="GBK"', gbk('window.headerText = "中文"'));
    if (logical === '/charset/bom.js') return send(res, 200, js + '; charset=gbk', '\ufeffwindow.bomText = "中文"');
    if (logical === '/charset/module.js') return send(res, 200, js + '; charset=gbk', 'window.moduleText = "中文"');
    if (logical === '/charset/style.css') return send(res, 200, 'text/css', gbk('@charset "GBK"; body::after { content: "中文" }'));
  }
  if (logical === '/frame/page') return send(res, 200, 'text/html', `<!doctype html><base href="/final/">
    <iframe id="blank"></iframe><iframe id="inline" srcdoc="<img src='/frame/pixel.svg'>
      <script type='module' src='/frame/check.mjs'></script>
      <script integrity='${integrityHash('sha256', 'bad')}' src='/frame/blocked.js'></script>"></iframe>
    <iframe id="opaque" sandbox srcdoc="<p>isolated</p>"></iframe>`);
  if (logical === '/frame/check.mjs') return send(res, 200, 'text/javascript',
    'import {value} from "./dep.mjs"; window.answer = value;');
  if (logical === '/frame/blocked.js') return send(res, 200, 'text/javascript', 'window.ran = true');
  if (logical === '/worker/page') return send(res, 200, 'text/html', '<!doctype html><title>Workers</title>',
    url.searchParams.has('blocked') ? { 'Content-Security-Policy': "worker-src 'none'" } : {});
  if (logical === '/worker/source') return send(res, 200, 'text/html', `<!doctype html><meta charset="utf-8">
    <script>window.inlineTask = n => {\r\nreturn Math.floor(n)\r\n}</script><script src="/worker/source.js"></script>
    <script type="module" src="/worker/source.mjs"></script>`);
  if (logical === '/worker/source.js') return send(res, 200, 'text/javascript; charset=utf-8',
    'const label = "🦀"; function task(){ const round = n => Math.floor(n); postMessage(round(42.5)) }');
  if (logical === '/worker/source.mjs') return send(res, 200, 'text/javascript',
    'export function run() { postMessage(Math.floor(42.5)) } window.moduleTask = run');
  if (logical === '/worker/start') return send(res, 302, 'text/plain', '', { Location: '/worker/sub/main.mjs' });
  if (logical === '/worker/cached.mjs') return send(res, 200, 'text/javascript', `
    if (typeof document === 'undefined') {
      const a = await import('./leaf.mjs'), b = await import('/worker/leaf.mjs');
      postMessage(a === b && a.value);
    }`, { 'Cache-Control': 'max-age=300' });
  if (logical === '/worker/classic.js') return send(res, 200, 'text/javascript',
    'onmessage = () => importScripts("/worker/reply.js"); postMessage("ready")');
  if (logical === '/worker/reply.js') return send(res, 200, 'text/javascript', 'postMessage("reply")');
  if (logical === '/worker/shared.mjs') return send(res, 200, 'text/javascript', `
    import { value } from '/worker/leaf.mjs';
    let count = 0;
    self.onconnect = e => e.ports[0].postMessage([self.name, ++count, value]);`);
  if (logical === '/worker/sub/main.mjs') return send(res, 200, 'text/javascript', `
    import * as leaf from '../../worker/leaf.mjs';
    import * as root from '/worker/leaf.mjs';
    const again = await import('../leaf.mjs');
    self.onmessage = async ({ data }) => {
      const computed = await import(data);
      const adjacent = await import(new URL('../leaf.mjs', import.meta.url));
      const calls = [];
      const name = { toString() { calls.push('name'); return data; } };
      const object = await import(name, (calls.push('options'), {}));
      const failure = import({ toString() { throw Error('conversion'); } });
      const rejected = await failure.catch(e => e.message);
      postMessage([leaf.value, leaf === root && root === again && again === computed && computed === adjacent,
        self.name, location.href === import.meta.url, location.pathname.endsWith('/worker/sub/main.mjs'),
        object === leaf, calls.join(','), rejected]);
    };`);
  if (logical === '/worker/leaf.mjs') return send(res, 200, 'text/javascript', 'export const value = 42',
    url.searchParams.has('private') ? {} : { 'Access-Control-Allow-Origin': '*' });
  const authenticated = /(?:^|;\s*)session=fixture(?:;|$)/.test(req.headers.cookie || '');
  if (logical === '/account/sign-in') {
    if (req.method === 'POST') return send(res, 303, 'text/plain', '', { Location: '/account/home',
      'Set-Cookie': ['session=fixture; HttpOnly; Path=/account; SameSite=Lax', 'theme=blue; Path=/account'] });
    return send(res, 200, 'text/html', '<!doctype html><form method="post" action="/account/sign-in"><button>Sign in</button></form>');
  }
  if (logical === '/account/sign-out') return send(res, 303, 'text/plain', '', { Location: '/account/home',
    'Set-Cookie': 'session=; Path=/account; Max-Age=0' });
  if (logical === '/account/home') return send(res, authenticated ? 200 : 401, 'text/html',
    '<!doctype html><h1>' + (authenticated ? 'Account' : 'Signed out') + '</h1><form method="post" action="/account/sign-out"><button>Sign out</button></form>');
  if (logical.endsWith('/socket-cookie')) return send(res, 200, 'application/json',
    JSON.stringify(/(?:^|;\s*)socketAck=ok(?:;|$)/.test(req.headers.cookie || '')));
  if (logical === '/ws-policy') return send(res, 200, 'text/html', '<!doctype html><title>Policy</title>',
    { 'Content-Security-Policy': "connect-src http: https:" });
  if (logical.endsWith('/cookie-check')) return send(res, 200, 'application/json', JSON.stringify({
    authenticated, theme: /(?:^|;\s*)theme=dark(?:;|$)/.test(req.headers.cookie || ''),
    platform: /(?:^|;\s*)platform_fixture=/.test(req.headers.cookie || ''),
  }));
  if (logical === '/external/data') return send(res, 200, 'application/json', JSON.stringify({ url: req.url }),
    url.searchParams.has('cors') ? { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'PUT, DELETE',
      'Access-Control-Allow-Headers': 'Content-Type' } : {});
  const errorPage = logical.match(/^\/errors\/(401|404|500)\/page$/);
  if (errorPage) return send(res, Number(errorPage[1]), 'text/html', relativePageHTML(), { 'X-Error-Page': errorPage[1] });
  if (/^\/(?:errors\/\d+|encoded\/[^/]+)\/relative\.js$/.test(logical)) return send(res, 200, 'application/javascript', 'window.errorRelativePath=location.pathname;');
  if (/^\/(?:errors\/\d+|encoded\/[^/]+)\/style\.css$/.test(logical)) return send(res, 200, 'text/css', '#route{color:rgb(12,34,56)}');
  if (/^\/encoded\/[^/]+\/data$/.test(logical)) return send(res, 200, 'application/json', JSON.stringify({ url: req.url }));
  if (/^\/encoded\/[^/]+\/page$/.test(logical)) return send(res, 200, 'text/html', relativePageHTML());
  if (/^\/encoded\/[^/]+\/redirect$/.test(logical)) {
    const status = Number(url.searchParams.get('status'));
    return send(res, status, 'text/plain', '', {
      Location: url.searchParams.get('to') ?? logical.replace(/redirect$/, 'page') + '?arrived=' + status,
      ...(url.searchParams.has('private') ? { 'Referrer-Policy': 'no-referrer' } : {})
    });
  }
  if (logical === '/errors/data.json') return send(res, 422, 'application/json', '{"error":"invalid","path":"/unchanged"}');
  if (logical === '/errors/data.bin') return send(res, 500, 'application/octet-stream', Buffer.from([0, 255, 1, 128, 13, 10]));
  const empty = logical.match(/^\/empty\/(204|205|304)$/);
  if (empty) return send(res, Number(empty[1]), 'text/html', null);
  if (['/dir/page', '/next', '/other', '/final'].includes(logical)) return send(res, 200, 'text/html', rootFixture('root-app.html'));
  if (logical === '/module/page') return send(res, 200, 'text/html', rootFixture('inline-base.html'));
  if (logical === '/module/reuse') return send(res, 200, 'text/html', `<!doctype html>
    <script>window.contextLoads=[]; window.modules={}</script>
    <script ${url.search === '?module' ? 'type="module"' : 'crossorigin'} src="/shared-script.js${url.search}"></script><script type="module" src="./kind.js"></script>`);
  if (logical === '/module/prepared') return send(res, 200, 'text/html', `<!doctype html><base href="/initial/">
    <script>document.querySelector('base').href='/changed/deep/'</script>
    <script crossorigin src="./prepared.js"></script><script>window.synchronous = window.preparedClassic</script>
    <link rel="modulepreload" href="./prepared.mjs" onload="window.preloads=(window.preloads||0)+1">
    <script type="module" src="./prepared.mjs" integrity="${integrityHash('sha384', preparedEntry)}"></script>
    <script type="module">import * as leaf from '../leaf.mjs';
      window.observed = [loadedEntry[0], new URL(leaf.url).pathname, leaf === loadedEntry[1],
        (await import('./prepared.mjs')) === (await import('/changed/deep/prepared.mjs'))];</script>
    <script>document.querySelector('base').href='/later/'</script>`);
  if (logical.endsWith('/prepared.mjs')) return send(res, 200, 'application/javascript', preparedEntry);
  if (logical.endsWith('/prepared.js')) return send(res, 200, 'application/javascript', 'window.preparedClassic=' + JSON.stringify(logical));
  if (logical === '/module/scoped') {
    const target = 'export const url = import.meta.url;';
    const map = { imports: { 'pkg/': '/wrong/' }, scopes: { './': { 'pkg/': '../selected/' } },
      integrity: { '/selected/leaf.mjs': integrityHash('sha384', target + (url.searchParams.has('mismatch') ? 'x' : '')) } };
    const src = url.searchParams.has('redirect') ? 'src="/redirect/reference?to=/module/scoped.mjs"'
      : `src="./scoped.mjs" integrity="${integrityHash('sha384', scopedEntry)}"`;
    return send(res, 200, 'text/html', `<!doctype html><script type="importmap">${JSON.stringify(map)}</script>
      <script type="module" ${src} onerror="window.blocked=true"></script>
      <script type="module">import * as leaf from 'pkg/leaf.mjs';
        window.same = scoped[0] === leaf && scoped[1] === import.meta.resolve('pkg/leaf.mjs');</script>`);
  }
  if (logical === '/module/scoped.mjs') return send(res, 200, 'application/javascript', scopedEntry);
  if (logical === '/platform/login.js' || logical === '/gate/compat/runtime.mjs' || logical.endsWith('/identity.mjs')) {
    return send(res, 200, 'application/javascript', 'export const path=' + JSON.stringify(logical) + ';');
  }
  if (logical === prefix + 'classic.js') return send(res, 200, 'application/javascript', 'window.loadedClassic = document.currentScript.src;');
  // No module syntax or unshadowed global alias is available for script detection.
  if (logical === '/module/kind.js') return send(res, 200, 'application/javascript',
    'const globalThis=1, window=2, self=3; modules.kind = [this === undefined, location.pathname];');
  if (logical === '/sri/policy') return send(res, 200, 'text/html', `<!doctype html>
    <script id="allowed" crossorigin="anonymous" integrity="${assetIntegrity('classic.js', false)}" src="/sri/assets/classic.js"></script>
    <script id="without" crossorigin="anonymous" src="/sri/assets/classic.js?unsigned"></script>
    <script type="module">window.sriInline = 1;</script>`, { 'Integrity-Policy': 'blocked-destinations=(script)' });
  if (logical === '/sri/start.mjs') return send(res, 302, 'text/plain', '', { Location: './map-dep.mjs' });
  if (logical === '/sri/map-dep.mjs') return send(res, 200, 'application/javascript', mapDependency);
  if (logical === '/sri/dep.mjs') return send(res, 200, 'application/javascript', nativeDep);
  if (logical === '/sri/bad.mjs' || logical === '/sri/good.mjs') {
    return send(res, 302, 'text/plain', '', { Location: './dep.mjs' });
  }
  if (logical === '/sri/aliases.mjs') return send(res, 200, 'application/javascript',
    'window.loadAlias = name => import("./" + name + ".mjs").then(m => name==="dep" ? m.page : m.url, () => "blocked");');
  if (logical === '/sri/aliases') {
    const names = url.searchParams.has('reverse') ? ['good', 'bad'] : ['bad', 'good'];
    if (url.searchParams.has('pin-target')) names.push('dep');
    const entries = names.map(name => ['./' + name + '.mjs', integrityHash('sha384', nativeDep + (name === 'good' ? '' : 'x'))]);
    const groups = url.searchParams.has('multiple') ? entries.map(entry => [entry]) : [entries];
    const maps = groups.map(group => JSON.stringify({ integrity: Object.fromEntries(group) }));
    const hashes = maps.map(json => "'" + integrityHash('sha256', json) + "'").join(' ');
    return send(res, 200, 'text/html', '<!doctype html>' +
      maps.map(json => '<script type="importmap">' + json + '</script>').join('') +
      '<script type="module" src="./aliases.mjs"></script>',
      url.searchParams.has('native') ? {} :
        { 'Content-Security-Policy': "script-src 'self' " + hashes + "; base-uri 'none'; connect-src 'none'" });
  }
  if (logical === '/sri/external') {
    const flags = url.searchParams, outside = upstreamOrigin.replace('localhost', '127.0.0.1');
    const pin = integrityHash('sha384', nativeDep + (flags.has('bad') ? 'x' : ''));
    const json = JSON.stringify({ integrity: { ['./redirect.mjs' + url.search]: pin } });
    const referrer = flags.has('header') ? '' : ' referrerpolicy="no-referrer"';
    const credentials = flags.has('credentials') ? ' crossorigin="use-credentials"' : '';
    return send(res, 200, 'text/html', `<!doctype html><script type="importmap">${json}</script>
      <script type="module" src="./importer.mjs${url.search}"${referrer}${credentials}></script>`,
      { 'Content-Security-Policy': `script-src 'self' '${integrityHash('sha256', json)}' ${flags.has('csp') ? '' : outside}; base-uri 'none'; connect-src 'none'` });
  }
  if (logical === '/sri/importer.mjs') {
    const key = JSON.stringify('./redirect.mjs' + url.search);
    return send(res, 200, 'application/javascript', url.searchParams.has('static')
      ? `import ${key}; window.externalModule="ok";`
      : `window.externalModule=await import(${key}).then(m=>m.url,()=>"blocked");`,
      url.searchParams.has('header') ? { 'Referrer-Policy': 'no-referrer' } : {});
  }
  if (logical === '/sri/redirect.mjs') return send(res, 302, 'text/plain', '',
    { Location: upstreamOrigin.replace('localhost', '127.0.0.1') + '/sri/external.mjs' + url.search });
  if (logical === '/sri/external.mjs') return send(res, 200, 'application/javascript', nativeDep,
    url.searchParams.has('cors') ? {} : { 'Access-Control-Allow-Origin': '*' });
  if (logical === '/sri/first.mjs') return send(res, 302, 'text/plain', '', { Location: './next/second.mjs' });
  if (logical === '/sri/next/second.mjs') return send(res, 307, 'text/plain', '', { Location: '../final/dep.mjs?q=%2f#part' });
  if (logical === '/sri/final/dep.mjs') return send(res, 200, 'application/javascript', gzipSync(nativeDep), { 'Content-Encoding': 'gzip' });
  const dependency = url.searchParams.has('chain') ? 'first.mjs' : 'dep.mjs';
  if (logical === '/sri/static.mjs') return send(res, 200, 'application/javascript', staticEntry(dependency));
  if (logical === '/sri/check.mjs') return send(res, 200, 'application/javascript', `
    const name = './${dependency}';
    window.check = await Promise.all([import(name), import('/sri/${dependency}')]).then(([a,b]) =>
      [a.url, a===b, a===window.staticDep, import.meta.resolve(name)], ()=>'blocked');`);
  if (logical === '/sri/check') {
    const pin = integrityHash('sha256', nativeDep) + ' ' + integrityHash('sha384', nativeDep + (url.searchParams.has('bad') ? 'x' : ''));
    const key = (url.searchParams.has('relative') ? './' : '/sri/') + dependency;
    const imports = url.searchParams.has('unrelated') ? { '/other/': '/mapped/' } : undefined;
    const integrity = { [key]: pin };
    if (url.searchParams.has('static') || url.searchParams.has('preload')) integrity['./unused.mjs'] = pin;
    const json = JSON.stringify({ imports, integrity });
    const map = url.searchParams.has('dynamic') ? `<script src="./register-map.js" data-map='${json}'></script>`
      : `<script id="author-map" type="importmap">${json}</script>`;
    const suffix = url.searchParams.has('chain') ? '?chain' : '';
    const parent = staticEntry(dependency) + (url.searchParams.has('invalid') ? 'x' : '');
    const sri = url.searchParams.has('signed') ? ` integrity="${integrityHash('sha384', parent)}"` : '';
    const entry = `<script type="module" src="./static.mjs${suffix}"${sri}></script>`;
    const hint = `<link rel="modulepreload" href="./${dependency}">`;
    let tags = hint + entry + `<script type="module" src="./check.mjs${suffix}"></script>`;
    if (url.searchParams.has('static')) tags = entry;
    if (url.searchParams.has('preload')) tags = `<link rel="modulepreload" href="./static.mjs${suffix}"${sri}>`;
    if (url.searchParams.has('runtime')) tags =
      `<script type="module" src="./assets/dynamic.mjs" integrity="${integrityHash('sha384', dynamicEntry)}"></script>`;
    const base = url.searchParams.has('self-base') ? "'self'" : "'none'";
    return send(res, 200, 'text/html', `<!doctype html>${map}${tags}`,
      { 'Content-Security-Policy': `script-src 'self' '${integrityHash('sha256', json)}'; base-uri ${base}; connect-src 'none'` });
  }
  if (logical === '/sri/assets/dynamic.mjs') return send(res, 200, 'application/javascript', dynamicEntry);
  if (logical === '/sri/mounted') return send(res, 200, 'text/html',
    `<!doctype html><script type="module" src="./from/delayed.mjs" integrity="${integrityHash('sha384', delayedEntry)}"></script>`,
    { 'Content-Security-Policy': "script-src 'self'" });
  if (logical === '/sri/assets/delayed.mjs') {
    await beforeDelayedModule?.();
    return send(res, 200, 'application/javascript', delayedEntry);
  }
  if (logical === '/sri/register-map.js') return send(res, 200, 'application/javascript',
    'const el=document.createElement("script"); el.type="importmap"; el.id="author-map"; el.text=document.currentScript.dataset.map; document.head.append(el);');
  if (logical === '/sri/map-runner.mjs') return send(res, 200, 'application/javascript', url.searchParams.has('routing')
    ? mapRunner(url.searchParams.has('exact'))
    : `window.mapResult=await import("/sri/${url.searchParams.has('redirect') ? 'start' : 'map-dep'}.mjs").then(m=>m.path,()=>"blocked");`);
  if (logical === '/sri/map') {
    const base = url.searchParams.has('base') ? '<base href="../sri/nested/"><link rel="stylesheet" href="./main.css?around-map">' : '';
    const directory = base ? '../' : './';
    const redirect = url.searchParams.has('redirect');
    const key = (url.searchParams.has('relative') ? directory : '/sri/') + (redirect ? 'start.mjs' : 'map-dep.mjs');
    const integrity = { [key]: integrityHash('sha256', mapDependency) + ' ' +
      integrityHash('sha384', mapDependency + (url.searchParams.has('mismatch') ? '\n' : '')) };
    if (url.searchParams.has('collision')) integrity[prefix + 'sri/map-dep.mjs'] = integrityHash('sha384', mapDependency);
    const routing = url.searchParams.has('routing');
    const exact = url.searchParams.has('exact');
    const selected = url.searchParams.has('root') ? '/sri/map-dep.mjs' : './map-dep.mjs';
    const src = '/sri/map-runner.mjs?routing' + (exact ? '&exact' : '');
    const runner = url.searchParams.has('signed')
      ? `integrity="${integrityHash('sha384', mapRunner(exact))}" src="/redirect/reference?to=${encodeURIComponent(src)}"`
      : `src="${src}"`;
    const imports = { selected };
    if (exact) imports['./original.mjs'] = selected;
    const json = JSON.stringify({ ...(routing ? { imports } : {}), integrity });
    const map = url.searchParams.has('dynamic') ? `<script src="${directory}register-map.js" data-map='${json}'></script>`
      : `<script id="author-map" type="importmap">${json}</script>`;
    const policy = `script-src 'self' '${integrityHash('sha256', json)}'` +
      (url.searchParams.has('no-base') ? "; base-uri 'none'" : '');
    return send(res, 200, 'text/html', '<!doctype html>' + base + map +
      (routing ? `<link rel="modulepreload" href="./map-dep.mjs" onload="window.preloaded=true" onerror="window.preloaded=false">
        <script type="module" ${runner} onerror="window.mapResult='blocked'"></script>` :
        `<script type="module" src="${directory}map-runner.mjs${redirect ? '?redirect' : ''}"></script>`),
      url.searchParams.has('csp') ? { 'Content-Security-Policy': policy } : {});
  }
  if (logical === '/sri/page') {
    const tag = name => `id="${name}" integrity="${assetIntegrity(name, url.searchParams.has('mismatch'))}"`;
    return send(res, 200, 'text/html', `<!doctype html><script>
      window.sriEvents = {}; for (const name of ['load','error']) document.addEventListener(name, e => {
        if (e.target.integrity) sriEvents[e.target.id] = name;
      }, true);</script>
      <script ${tag('classic.js')} src="./assets/classic.js"></script>
      <script ${tag('entry.mjs')} type="module" src="./from/entry.mjs"></script>
      <link ${tag('style.css')} rel="stylesheet" href="./from/style.css"><div id="sri">sri</div>
      <script>window.importSRIEntry = () => import('./from/entry.mjs');
        for (const name of ['classic.js','style.css']) {
          const js = name === 'classic.js', el = document.createElement(js ? 'script' : 'link');
          el.id = 'dom-' + name;
          if (!js) { el.rel = 'stylesheet'; el.href = './assets/style.css?dom'; }
          el.integrity = document.getElementById(name).integrity;
          if (js) { el.crossOrigin = 'anonymous'; el.src = './cross?cors'; }
          document.head.append(el);
        }
        const blocked = document.createElement('script'); blocked.id = 'cors-denied'; blocked.crossOrigin = 'anonymous';
        blocked.integrity = document.getElementById('classic.js').integrity; blocked.src = './cross';
        document.head.append(blocked);</script>`);
  }
  if (logical.startsWith('/sri/from/')) return send(res, 302, 'text/plain', '', { Location: '../assets/' + path.posix.basename(logical) });
  if (logical === '/sri/cross') return send(res, 302, 'text/plain', '', {
    Location: upstreamOrigin.replace('localhost', '127.0.0.1') + '/sri/assets/classic.js' + url.search,
  });
  const sriAsset = /^\/sri\/assets\/([^/]+)$/.exec(logical);
  if (sriAsset && Object.hasOwn(integrityAssets, sriAsset[1])) {
    const bytes = integrityAssets[sriAsset[1]];
    return logical.endsWith('.css') ? send(res, 200, 'text/css', gzipSync(bytes), { 'Content-Encoding': 'gzip' })
      : send(res, 200, 'application/javascript', bytes, url.searchParams.has('cors') ? { 'Access-Control-Allow-Origin': '*' } : {});
  }
  if (logical === '/css-base/page') return send(res, 200, 'text/html', `<!doctype html><base href="/declared/">
    <script>document.querySelector('base').href = new URL(location.href).searchParams.get('base');</script>
    <style id="sheet">#rule { background-image: url("../swatch.svg?arg=%2f&arg=2#green") }
      div { width: 8px; height: 8px; background-size: 100% 100% } #green { background-color: lime }</style>
    <div id="rule"></div><div id="attribute" style="background-image: url('../swatch.svg?#green');"></div><div id="green"></div>
    ${url.searchParams.get('base')?.startsWith('http') ? '<style>#allow,#deny { background:lime } #allow { mask-image:url(../swatch.svg?allow) } #deny { mask-image:url(../swatch.svg?deny) }</style><div id="allow"></div><div id="deny"></div>' : ''}`);
  if (logical.endsWith('/swatch.svg')) return send(res, 200, 'image/svg+xml', `<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8" viewBox="0 0 8 8">
    <view id="green" viewBox="8 0 8 8"/><rect width="8" height="8" fill="red"/><rect x="8" width="8" height="8" fill="lime"/></svg>`,
    url.search === '?allow' ? { 'Access-Control-Allow-Origin': '*' } : {});
  if (logical === '/parser-order.css') {
    await parserStylesheet;
    return send(res, 200, 'text/css', 'body { color: black }');
  }
  if (logical === '/sri/assets/leaf.mjs') return send(res, 200, 'application/javascript',
    'window.leafRuns = (window.leafRuns || 0) + 1; export const url = import.meta.url;');
  if (logical.endsWith('/leaf.mjs')) return send(res, 200, 'application/javascript', 'export const url = import.meta.url;');
  if (logical.endsWith('/palette.css')) {
    const name = url.search === '?parent' ? 'parent' : url.search === '?shallow' ? 'shallow' : 'sheet';
    return send(res, 200, 'text/css', `:root { --${name}: ${JSON.stringify(logical)} }`);
  }
  if (logical === '/root-app.js') return send(res, 200, 'application/javascript', rootFixture('root-app.js'));
  if (logical === '/mixed-script-page') return send(res, 200, 'text/html', '<!doctype html><html><head><script>window.contextLoads=[];</script><script crossorigin src="/shared-script.js"></script><script type="module" src="/shared-script.js"></script></head><body>mixed</body></html>');
  if (logical === '/shared-script.js') return send(res, 200, 'application/javascript', 'window.contextLoads.push({module:this===undefined,path:location.pathname});');
  if (logical === '/probe' || logical === prefix + 'keep') return send(res, 200, 'application/json', JSON.stringify({ path: logical }));
  if (logical === '/download.txt') return send(res, 200, 'text/plain', 'downloaded');
  if (['/submit', '/submit-other'].includes(logical)) return send(res, 200, 'text/html', '<!doctype html><html><head><title>Saved</title></head><body>saved</body></html>');
  if (process.env.COMPAT_FRAMEWORK_BUNDLE) {
    if (['/', '/users', '/users/42', '/settings'].includes(logical)) return send(res, 200, 'text/html', '<!doctype html><html><head><title>Router</title><script type="module" src="/framework.js"></script></head><body><div id="root"></div></body></html>');
    if (logical === '/framework.js') return send(res, 200, 'application/javascript', fs.readFileSync(process.env.COMPAT_FRAMEWORK_BUNDLE));
  }
  if (logical === '/page') return send(res, 200, 'text/html', '<!doctype html><html><head><title>app</title></head><body><div id="probe"></div></body></html>');
  if (logical === '/echo') {
    await pause(body === 'A' ? 60 : 5);
    return send(res, 200, 'application/json', JSON.stringify({ body, tag: req.headers['x-test'] }));
  }
  if (logical === '/stream-error') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.write('first chunk');
    setTimeout(() => res.destroy(), 80);
    return;
  }
  if (['/redirect/main.mjs', '/redirect/main.css', '/redirect/data'].includes(logical)) {
    return send(res, 302, 'text/plain', '', { Location: '/final/' + logical.split('/').pop() });
  }
  if (logical === '/redirect/status') return send(res, Number(url.searchParams.get('status')), 'text/plain', '', {
    Location: '/final/echo' + url.search,
  });
  if (logical === '/final/echo') return send(res, 200, 'application/json', JSON.stringify({ method: req.method, body }));
  if (logical === '/redirect/reference' && url.searchParams.has('to')) return send(res, 302, 'text/plain', '', {
    Location: url.searchParams.get('to'),
  });
  if (logical === '/redirect/reference') return send(res, 200, 'application/json', '{"ok":true}');
  if (logical === '/redirect/page') return send(res, 302, 'text/plain', '', {
    Location: url.searchParams.has('empty') ? '/final/page#' : '/final/page?view=1#section',
  });
  if (logical === '/final/page') return send(res, 200, 'text/html', '<!doctype html><html><head><title>final</title><link rel="stylesheet" href="./main.css"><script src="./page.js"></script></head><body><div id="probe"></div></body></html>');
  if (logical === '/final/page.js') return send(res, 200, 'application/javascript', 'window.navigationAssetLoaded=true;');
  if (['/final/data', '/final/a%2Fb'].includes(logical)) return send(res, 200, 'application/json', '{"ok":true}');
  if (logical.endsWith('/main.mjs')) return send(res, 200, 'application/javascript', "import {value} from './dep.mjs'; export const result={value,url:import.meta.url};");
  if (logical.endsWith('/dep.mjs')) return send(res, 200, 'application/javascript', `export const value=${logical.startsWith('/redirect/') ? -1 : 42};`);
  if (logical.endsWith('/main.css')) return send(res, 200, 'text/css', "@import './nested.css'; #probe{width:2px;height:2px;background-image:url('./pixel.svg')}");
  if (logical.endsWith('/nested.css')) return send(res, 200, 'text/css', '#probe{color:rgb(11,22,33)}');
  if (logical.endsWith('/pixel.svg')) return send(res, 200, 'image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>');
  return send(res, 404, 'text/plain', logical);
}

const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const close = async server => {
  if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
};
function forwardUpgrade(req, socket, head, port, target) {
  const forward = http.request({ host: '127.0.0.1', port, path: target, headers: req.headers });
  forward.on('upgrade', (response, remote, remainder) => {
    for (const connection of [socket, remote]) {
      upgradedSockets.add(connection);
      connection.once('close', () => upgradedSockets.delete(connection));
    }
    socket.write('HTTP/1.1 101 Switching Protocols\r\n' + response.rawHeaders.reduce((lines, value, i, headers) =>
      i % 2 ? lines : lines + value + ': ' + headers[i + 1] + '\r\n', '') + '\r\n');
    if (remainder.length) socket.write(remainder);
    if (head.length) remote.write(head);
    socket.on('error', () => remote.destroy()); remote.on('error', () => socket.destroy());
    socket.pipe(remote).pipe(socket);
  });
  forward.on('response', () => socket.destroy());
  forward.on('error', () => socket.destroy()); forward.end();
}

async function startPortMount(args = []) {
  let binary = process.env.PORTMOUNT_BINARY || process.env.PROXY_TOOLKIT_BINARY;
  if (!binary) {
    const messages = execFileSync('cargo', ['build', '--locked', '--message-format=json-render-diagnostics'],
      { cwd: path.join(__dirname, '..'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
    binary = messages.trim().split('\n').map(line => JSON.parse(line)).find(item => item.executable)?.executable;
  }
  const child = spawn(binary, ['--host', '127.0.0.1', '--port', '0', ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
  let log = '';
  child.stderr.on('data', data => { log = (log + data).slice(-8000); });
  for (let i = 0; ; i++) {
    const port = /^Listening on 127\.0\.0\.1:(\d+)\r?\n/.exec(log)?.[1];
    if (port) return { child, port: Number(port) };
    if (i === 100 || child.exitCode !== null) {
      child.kill();
      throw new Error('PortMount startup failed: ' + log);
    }
    await pause(30);
  }
}

before(async () => {
  upstream = http.createServer((req, res) => serve(req, res).catch(error => res.destroy(error)));
  const upstreamPort = await listen(upstream);
  upstreamOrigin = `http://localhost:${upstreamPort}`;
  prefix = `/gate/proxy/${upstreamPort}/`;
  const { child, port: proxyPort } = await startPortMount();
  proxy = child;
  upstream.on('upgrade', (req, socket, head) => {
    requests.push({ path: new URL(req.url, upstreamOrigin).pathname, url: req.url, method: 'GET',
      platform: /(?:^|;\s*)fixture-ws=/.test(req.headers.cookie || ''),
      authenticated: /(?:^|;\s*)session=fixture(?:;|$)/.test(req.headers.cookie || '') });
    if (req.url.startsWith('/account/echo')) {
      return sockets.handleUpgrade(req, socket, head, ws => {
        ws.on('message', (data, binary) => ws.send(data, { binary }));
      });
    }
    if (req.url === '/deny-socket') return socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n');
    forwardUpgrade(req, socket, head, proxyPort, '/api/ws-probe');
  });
  server = http.createServer((req, res) => {
    const gate = /(?:^|;\s*)platform_fixture=(login|deny|redirect)(?:;|$)/.exec(req.headers.cookie || '')?.[1];
    if (req.url === '/platform/session') return send(res, 200, 'text/plain', 'platform');
    if (req.url === '/platform-sw.js') return send(res, 200, 'application/javascript',
      "self.addEventListener('fetch', e => { if (new URL(e.request.url).pathname === '/platform/owned') e.respondWith(new Response('owned')) })");
    if (req.url === '/platform/login.js') return send(res, 200, 'application/javascript', 'window.loginScript=location.pathname');
    if (req.url.startsWith('/platform/login?')) return send(res, 200, 'text/html',
      '<h1>Platform login</h1><a id="back">Continue</a><script>document.getElementById("back").href = new URL(location.href).searchParams.get("return")</script>');
    if (gate && req.url.startsWith(prefix)) {
      if (gate === 'redirect') return send(res, 302, 'text/plain', '', { Location: '/platform/login?return=' + encodeURIComponent(req.url) });
      return send(res, gate === 'deny' ? 403 : 200, 'text/html',
        '<!doctype html><script src="/platform/login.js"></script><h1>Gateway</h1>');
    }
    if (/(?:^|;\s*)fixture-methods=limited(?:;|$)/.test(req.headers.cookie || '') && !['GET', 'HEAD', 'POST'].includes(req.method))
      return send(res, 405, 'text/plain', 'Gateway method not supported');
    if (req.url === '/gate/control') return send(res, 200, 'text/html', '<title>control</title>');
    if (!req.url.startsWith('/gate/')) return send(res, 404, 'text/plain', 'Outside proxy entry');
    const incoming = new URL(req.url, origin);
    const decoding = /(?:^|;\s*)fixture-decoding=(once|slash)(?:;|$)/.exec(req.headers.cookie || '')?.[1];
    if (decoding) {
      let pathname = decodeURIComponent(incoming.pathname);
      if (decoding === 'slash') pathname = pathname.replace(/%2f/gi, '/');
      incoming.pathname = pathname;
    }
    const query = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
    const forward = http.request({ host: '127.0.0.1', port: proxyPort, path: incoming.pathname.slice('/gate'.length) + query,
      method: req.method, headers: req.headers }, response => {
      res.writeHead(response.statusCode, response.headers);
      response.on('error', () => res.destroy());
      response.pipe(res);
    });
    res.on('close', () => forward.destroy());
    forward.on('error', () => res.destroy());
    req.pipe(forward);
  });
  server.on('upgrade', (req, socket, head) => {
    if (!req.url.startsWith('/gate/')) return socket.destroy();
    upgrades.push(req.url);
    if (/(?:^|;\s*)fixture-ws=blocked(?:;|$)/.test(req.headers.cookie || '')) {
      return socket.end('HTTP/1.1 426 Upgrade Required\r\nContent-Length: 0\r\n\r\n');
    }
    forwardUpgrade(req, socket, head, proxyPort, req.url.slice('/gate'.length));
  });
  origin = `http://127.0.0.1:${await listen(server)}`;
  browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_EXECUTABLE_PATH || undefined });
});

test('raw and Brotli-compressed WASM match the service worker integrity hash', async () => {
  const base = origin + '/gate/';
  const worker = await (await fetch(base + 'unified_service_worker.js')).text();
  let digest;
  for (const encoding of ['identity', 'br']) {
    const response = await fetch(base + 'compat/rewriter.wasm', { headers: { 'Accept-Encoding': encoding } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'application/wasm');
    assert.equal(response.headers.get('content-encoding'), encoding === 'br' ? 'br' : null);
    assert.match(response.headers.get('vary'), /accept-encoding/i);
    const bytes = await response.arrayBuffer();
    const hash = integrityHash('sha256', Buffer.from(bytes));
    digest ??= hash;
    assert.equal(hash, digest);
    assert.ok(worker.includes(hash));
    const module = await WebAssembly.compile(bytes);
    assert.ok(WebAssembly.Module.exports(module).some(item => item.kind === 'function' && item.name === 'rewrite'));
  }
});

test('the manager shows the mode after a direct visit and can disable proxying', { timeout: 30000 }, async t => {
  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  // A registration without settings must not bypass direct startup.
  await page.goto(origin + '/gate/');
  await page.evaluate(async scope => {
    await app.pending;
    await SwClient.registerServiceWorker('/gate/unified_service_worker.js?basic', scope);
  }, prefix);
  await stopWorker(context, page);
  const start = requests.length;
  await page.goto(origin + prefix + 'dir/page', { waitUntil: 'commit' });
  await page.waitForFunction(() => !!window.rootApplication, null, { timeout: 10000 });
  assert.equal(await page.evaluate(() => rootApplication.snapshot().path), '/dir/page');
  assert.equal(requests.slice(start).filter(r => r.path === '/dir/page').length, 1);
  await page.close();

  const control = await context.newPage();
  control.setDefaultTimeout(8000);
  await control.goto(origin + '/gate/');
  const mode = control.locator('.proxy-mode-select');
  assert.equal(await mode.inputValue(), 'root');
  await control.reload();
  assert.equal(await mode.inputValue(), 'root');
  await mode.selectOption('none');
  await control.waitForFunction(async () => !(await navigator.serviceWorker.getRegistrations()).length);
  await control.reload();
  assert.equal(await mode.inputValue(), 'none');
});

test('manager tabs follow mode changes and removing an open port does not reopen it', { timeout: 30000 }, async t => {
  const context = await browser.newContext();
  t.after(() => context.close());
  context.setDefaultTimeout(6000);
  const first = await context.newPage(), second = await context.newPage();
  const port = new URL(upstreamOrigin).port;
  await first.goto(origin + '/gate/');
  await first.locator('#addPortBtn').click();
  await first.locator('#addPortInput').fill(port);
  await first.locator('#addPortInput').press('Enter');
  const mode = page => page.locator('.proxy-mode-select');
  assert.equal(await mode(first).inputValue(), 'none');
  await second.goto(origin + '/gate/');
  assert.equal(await mode(second).inputValue(), 'none');
  await mode(first).selectOption('root');
  await first.evaluate(() => app.pending);
  await second.evaluate(() => app.update());
  assert.equal(await mode(second).inputValue(), 'root');
  await mode(second).selectOption('subpath');
  await first.waitForFunction(() => document.querySelector('.proxy-mode-select').value === 'subpath');
  await mode(first).selectOption('root');
  await second.waitForFunction(() => document.querySelector('.proxy-mode-select').value === 'root');
  const live = await context.newPage();
  await live.goto(origin + prefix + 'dir/page');
  assert.equal(await live.evaluate(() => rootApplication.snapshot().path), '/dir/page');
  const start = requests.length;
  await second.locator('.action-btn').click();
  await mode(first).waitFor({ state: 'detached' });
  await first.evaluate(() => app.update());
  assert.equal(await first.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length), 0);
  assert.equal(await mode(second).count(), 0);
  assert.ok(!requests.slice(start).some(r => r.path === '/dir/page'));
});

test('the manager loads compatibility code by mode and preserves the app URL on switches', { timeout: 30000 }, async t => {
  const context = await browser.newContext();
  t.after(() => context.close());
  const assets = [];
  const observe = req => { if (req.url.startsWith('/gate/compat/')) assets.push(req.url); };
  server.on('request', observe);
  t.after(() => server.off('request', observe));
  const control = await context.newPage();
  control.setDefaultTimeout(8000);
  const port = new URL(upstreamOrigin).port;
  await control.addInitScript(port => {
    localStorage.setItem('manual_proxy_template', '/old/{{port}}/');
    localStorage.setItem('forwarded_ports', JSON.stringify([Number(port)]));
    localStorage.setItem('port_strategies', JSON.stringify({ [port]: 'root' }));
  }, port);
  await control.goto(origin + '/gate/');
  await control.locator('#addPortBtn').click();
  assert.equal(await control.locator('.proxy-mode-select').count(), 0);
  assert.equal(await control.locator('#templateDisplay').textContent(), '/gate/proxy/{{port}}/');
  assert.equal(await control.locator('#templateSwitch').isVisible(), false);
  await control.locator('#addPortInput').fill(port);
  await control.locator('#addPortInput').press('Enter');
  const mode = control.locator('.proxy-mode-select');
  assert.equal(await mode.inputValue(), 'none');
  const registrations = () => control.evaluate(async () =>
    (await navigator.serviceWorker.getRegistrations()).map(reg => reg.scope));
  assert.deepEqual(await registrations(), []);
  for (const strategy of ['subpath', 'tunnel', 'hybrid', 'root']) {
    await mode.selectOption(strategy);
    await control.waitForFunction(({port, strategy}) =>
      JSON.parse(localStorage.getItem(app.strategyKey))?.[port] === strategy, {port, strategy});
    assert.deepEqual(await registrations(), [origin + prefix]);
    assert.equal(assets.some(url => url.startsWith('/gate/compat/compiler.js')), strategy === 'root');
  }
  const page = await context.newPage();
  await page.goto(origin + prefix + 'dir/page');
  await page.waitForFunction(() => !!window.rootApplication);
  assert.equal(await page.evaluate(() => rootApplication.snapshot().path), '/dir/page');
  await page.close();
  await mode.selectOption('none');
  await control.waitForFunction(async () => !(await navigator.serviceWorker.getRegistrations()).length);
});

for (const template of ['/workspace/team/ports/{{port}}/', '/tools/proxy/{{port}}/']) {
  test('startup template and on-demand proxy: ' + template, { timeout: 30000 }, async t => {
    const { child, port } = await startPortMount(['--template', template]);
    t.after(() => child.kill());
    const appPort = new URL(upstreamOrigin).port;
    const mount = template.replace('{{port}}', appPort);
    const local = '/tools/proxy/' + appPort + '/';
    const traffic = [];
    const gateway = http.createServer((req, res) => {
      traffic.push(req.url);
      const app = req.url.startsWith(mount);
      if (!app && !req.url.startsWith('/tools/')) return send(res, 404, 'text/plain', '');
      const path = req.url.slice(app ? mount.length - 1 : '/tools'.length);
      const fwd = http.request({ host: '127.0.0.1', port: app ? appPort : port, path,
        method: req.method, headers: req.headers }, response => {
        res.writeHead(response.statusCode, response.headers);
        response.pipe(res);
      });
      fwd.on('error', () => res.destroy());
      req.pipe(fwd);
    });
    gateway.on('upgrade', (req, socket, head) => {
      traffic.push(req.url);
      if (req.url.startsWith(mount)) return forwardUpgrade(req, socket, head, appPort, req.url.slice(mount.length - 1));
      socket.destroy();
    });
    const site = 'http://127.0.0.1:' + await listen(gateway);
    t.after(() => close(gateway));
    const context = await browser.newContext();
    t.after(() => context.close());
    const control = await context.newPage();
    control.setDefaultTimeout(10000);
    await control.addInitScript(() => localStorage.setItem('manual_proxy_template', '/old/{{port}}/'));
    await control.goto(site + '/tools/');
    const mode = control.locator('.proxy-mode-select');
    const link = control.locator('#templateSwitch');
    const add = async (value = appPort) => {
      await control.locator('#addPortBtn').click();
      await control.locator('#addPortInput').fill(value);
      await control.locator('#addPortInput').press('Enter');
      await control.evaluate(() => app.pending);
    };
    if (mount === local) {
      // The gateway now serves a path previously managed by the built-in proxy.
      await control.evaluate(async scope => {
        await app.pending;
        const reg = await SwClient.registerServiceWorker('/tools/unified_service_worker.js', scope);
        await SwClient.configureServiceWorker(reg.active, { strategy: 'root', builtin: true });
      }, mount);
      await control.reload();
      await control.evaluate(() => app.pending);
      assert.equal(await mode.count(), 0);
      assert.equal(await control.evaluate(async scope =>
        !!await navigator.serviceWorker.getRegistration(scope), mount), false);
    }
    await add();
    assert.equal(await mode.inputValue(), 'none');
    await mode.selectOption('root');
    await control.evaluate(() => app.pending);
    assert.equal(await mode.inputValue(), 'root');
    assert.equal(await control.evaluate(async scope => {
      const reg = await navigator.serviceWorker.getRegistration(scope);
      return (await SwClient.getServiceWorkerConfig(reg.active)).builtin;
    }, mount), false);
    assert.equal(await control.locator('#templateDisplay').textContent(), template);
    assert.equal(await control.locator('.status-dot').count(), 0);
    assert.equal(await control.locator('.address-link').getAttribute('href'), site + mount);
    assert.deepEqual(await mode.locator('option').evaluateAll(opts => opts.map(o => o.value)), ['none', 'subpath', 'root']);
    const page = await context.newPage();
    const first = requests.length;
    await page.goto(site + mount + 'dir/page');
    assert.equal(requests.slice(first).find(r => r.path === '/dir/page').mode, 'navigate');
    assert.equal(await page.evaluate(() => rootApplication.snapshot().path), '/dir/page');
    assert.equal(await page.evaluate(async () => (await rootApplication.module('/final/main.mjs')).value), 42);
    assert.equal(await page.evaluate(async () => (await rootApplication.request('/encoded/a%2Fb/data?x=%2F')).value.url),
      '/encoded/a%2Fb/data?x=%2F');
    assert.equal((await echoSocket(page)).code, 3001);
    await page.click('#spa');
    assert.equal(page.url(), site + mount + 'next');
    const scripts = traffic.length;
    for (const [dir, mismatch] of [['assets', false], ['from', false], ['from', true]]) {
      await page.goto(site + mount + 'page');
      const result = await page.evaluate(async ({ dir, integrity }) => {
        const src = '/sri/' + dir + '/entry.mjs';
        const loaded = await new Promise(resolve => {
          const el = document.createElement('script');
          el.type = 'module'; el.integrity = integrity; el.src = src;
          el.onload = () => resolve(true); el.onerror = () => resolve(false);
          document.head.append(el);
        });
        return [loaded && (await import(src)).same, window.sriRuns || 0, window.leafRuns || 0];
      }, { dir, integrity: assetIntegrity('entry.mjs', mismatch) });
      assert.deepEqual(result, mismatch ? [false, 0, 0] : [true, 1, 1], dir);
    }
    assert.equal(traffic.slice(scripts).filter(url => url.endsWith('/sri/assets/leaf.mjs')).length, 2);
    await page.goto(site + mount + 'sri/mounted');
    assert.deepEqual(await page.evaluate(() => loadAgain('./leaf.mjs?v=%2f#one')),
      [true, site + '/sri/assets/leaf.mjs?v=%2f#one', 1]);
    assert.ok(!traffic.some(url => url.startsWith(mount + mount.slice(1))));
    assert.ok(traffic.includes(mount + 'final/main.mjs'));
    assert.ok(traffic.includes(mount + 'account/echo%2Fchat?a=%2f&a=2'));
    assert.ok(!traffic.some(url => url.startsWith('/tools/api/') && url !== '/tools/api/service-info'));
    assert.ok(!traffic.some(url => url.includes('__pt_root')));
    if (mount === local) {
      assert.equal(await link.isVisible(), false);
      return;
    }
    assert.ok(!traffic.some(url => url.startsWith('/tools/proxy/')));
    await link.click();
    await add();
    assert.equal(await mode.inputValue(), 'none');
    assert.equal(await control.locator('.address-link').getAttribute('href'), site + local);
    await mode.selectOption('tunnel');
    await control.evaluate(() => app.pending);
    const trial = await context.newPage();
    await trial.goto(site + local + 'page');
    const mark = requests.length;
    const result = await trial.evaluate(async () => (await fetch('/final/echo?x=%2F', { method: 'PATCH', body: 'once' })).json());
    assert.deepEqual(result, { method: 'PATCH', body: 'once' });
    assert.equal(requests.slice(mark).filter(r => r.url === '/final/echo?x=%2F').length, 1);
    assert.ok(traffic.some(url => url.startsWith(local.slice(0, -1) + '?u=') && url.includes('m=PATCH')));
    await link.click();
    assert.equal(await mode.inputValue(), 'root');
    assert.equal(await control.locator('.address-link').getAttribute('href'), site + mount);
    const other = appPort === '8188' ? '7860' : '8188';
    await add(other);
    await control.locator(`tr[data-port="${appPort}"] .action-btn`).click();
    await control.evaluate(() => app.pending);
    assert.deepEqual(await control.locator('tr[data-port]').evaluateAll(rows => rows.map(r => r.dataset.port)), [other]);
    await link.click();
    assert.equal(await mode.inputValue(), 'tunnel');
  });
}

async function echoSocket(page) {
  return page.evaluate(() => new Promise((resolve, reject) => {
    const socket = new WebSocket('/account/echo%2Fchat?a=%2f&a=2', ['echo', 'other']);
    const timer = setTimeout(() => reject(Error('WebSocket echo timeout')), 6000);
    const frames = [], observed = [];
    socket.binaryType = 'arraybuffer';
    socket.onopen = () => {
      const view = new Uint8Array([0, 1, 255, 2]);
      socket.send('开');
      socket.send(new Blob([view.subarray(1, 3)]));
      socket.send(view.subarray(2));
      view.fill(9);
      socket.send('关');
    };
    socket.addEventListener('message', e => observed.push(e.origin));
    socket.onmessage = e => {
      frames.push(typeof e.data === 'string' ? e.data : Array.from(new Uint8Array(e.data)));
      if (frames.length === 4) socket.close(3001, '完成');
    };
    socket.onerror = () => reject(Error('WebSocket error'));
    socket.onclose = e => {
      clearTimeout(timer);
      resolve({ frames, protocol: socket.protocol, observed, url: socket.url,
        instance: socket instanceof WebSocket, state: socket.readyState, code: e.code, reason: e.reason });
    };
  }));
}

test('WebSocket: direct visits and manager settings preserve message order when upgrades fail', { timeout: 45000 }, async t => {
  for (const strategy of ['direct', 'native', 'auto', 'root', 'subpath', 'tunnel', 'hybrid']) {
    await t.test(strategy, async t => {
      const context = await browser.newContext();
      t.after(() => context.close());
      const direct = strategy === 'direct';
      const blocked = !direct && strategy !== 'native';
      const start = direct ? upstreamOrigin + '/' : origin + prefix;
      const wsOrigin = (direct ? upstreamOrigin : origin).replace('http:', 'ws:');
      if (blocked) await context.addCookies([{ name: 'fixture-ws', value: 'blocked', url: origin }]);
      const page = await context.newPage();
      const mark = upgrades.length;
      if (strategy === 'root') {
        await page.goto(origin + '/gate/');
        await page.locator('#addPortBtn').click();
        await page.locator('#addPortInput').fill(new URL(upstreamOrigin).port);
        await page.locator('#addPortInput').press('Enter');
        await page.locator('.proxy-mode-select').selectOption('root');
        await page.waitForFunction(port => JSON.parse(localStorage.getItem(app.strategyKey))?.[port] === 'root',
          new URL(upstreamOrigin).port);
      } else if (blocked && strategy !== 'auto') {
        await page.goto(origin + '/gate/control');
        assert.equal((await configure(page, strategy, { wsFallback: true })).ok, true);
      }
      await page.goto(start + 'dir/page', { waitUntil: 'commit' });
      await page.waitForFunction(() => !!window.rootApplication);
      await page.evaluate(() => { document.cookie = 'session=fixture; Path=/account'; });
      const index = requests.length;
      const result = await echoSocket(page);
      assert.deepEqual(result, { frames: ['开', [1, 255], [255, 2], '关'], protocol: 'echo',
        observed: Array(4).fill(wsOrigin), url: wsOrigin + '/account/echo%2Fchat?a=%2f&a=2',
        instance: true, state: 3, code: 3001, reason: '完成' });
      const echo = requests.slice(index).filter(r => r.path.startsWith('/account/echo'));
      assert.equal(echo.length, 1);
      assert.equal(echo[0].url, '/account/echo%2Fchat?a=%2f&a=2');
      assert.equal(echo[0].platform, false);
      if (['direct', 'native', 'auto', 'root'].includes(strategy)) {
        assert.equal(echo[0].authenticated, true);
        assert.deepEqual(await page.evaluate(() => Promise.all(['/account/socket-cookie', '/other/socket-cookie']
          .map(url => fetch(url).then(r => r.json())))), [true, false]);
      }
      if (blocked) assert.deepEqual(upgrades.slice(mark), ['auto','root'].includes(strategy) ? ['/gate/api/ws-probe'] : []);
    });
  }
});

test('WebSocket: leave cross-origin connections and CSP to the browser and never retry rejected handshakes', { timeout: 20000 }, async t => {
  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  const bridges = [];
  const observe = req => { if (new URL(req.url, origin).searchParams.get('ws') === '1') bridges.push(req.url); };
  server.on('request', observe);
  t.after(() => server.off('request', observe));
  const reject = () => page.evaluate(() => new Promise(resolve => {
    const events = [];
    const ws = new WebSocket('/deny-socket');
    ws.onerror = () => events.push('error');
    ws.onclose = e => resolve([...events, e.code]);
  }));
  const policy = async url => {
    await page.goto(url);
    return page.evaluate(() => {
      const violation = new Promise(resolve => document.addEventListener('securitypolicyviolation',
        event => resolve([event.effectiveDirective, event.disposition]), { once: true }));
      const result = new Promise(resolve => {
        const ws = new WebSocket('/deny-socket');
        ws.onerror = () => resolve('error');
        ws.onopen = () => resolve('open');
      });
      return Promise.all([violation, result]);
    });
  };
  const direct = await policy(upstreamOrigin + '/ws-policy');
  assert.deepEqual(direct, [['connect-src', 'enforce'], 'error']);
  await page.goto(origin + prefix + 'dir/page', {waitUntil:'commit'});
  await page.waitForFunction(() => !!window.rootApplication);
  const start = requests.length;
  assert.deepEqual(await reject(), ['error', 1006]);
  assert.equal(requests.slice(start).filter(r => r.path === '/deny-socket').length, 1);
  assert.equal(bridges.length, 0);
  await page.goto(origin + '/gate/control');
  await configure(page, 'root', {wsFallback:true});
  assert.deepEqual(await policy(origin + prefix + 'ws-policy'), direct);
  assert.equal(requests.slice(start).filter(r => r.path === '/deny-socket').length, 1);
  assert.equal(bridges.length, 0);
  await page.goto(origin + prefix + 'dir/page');
  const external = await page.evaluate(url => new Promise((resolve, fail) => {
    const ws = new WebSocket(url);
    ws.onmessage = e => { resolve(e.data); ws.close(); };
    ws.onerror = () => fail(Error('cross-origin socket rejected'));
  }), upstreamOrigin.replace('http:', 'ws:') + '/external/socket');
  assert.equal(external, 'ok');
  assert.equal(bridges.length, 0);
  assert.deepEqual(await reject(), ['error', 1006]);
  assert.equal(bridges.length, 1);
  assert.equal(requests.slice(start).filter(r => r.path === '/deny-socket').length, 2);
});

test('switching or removing an app worker preserves the platform root worker', async t => {
  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  await page.goto(origin + '/gate/');
  await page.evaluate(async () => {
    await navigator.serviceWorker.register('/platform-sw.js', { scope: '/' });
    await navigator.serviceWorker.ready;
  });
  await page.goto(origin + prefix + 'dir/page', { waitUntil: 'commit' });
  await page.waitForFunction(() => !!window.rootApplication);
  assert.equal(await page.evaluate(() => navigator.serviceWorker.controller.scriptURL), origin + '/gate/unified_service_worker.js');
  await page.goto(origin + '/gate/');
  const remaining = await page.evaluate(async scope => {
    if (!await SwClient.unregisterServiceWorker(scope)) throw Error('failed to unregister the app worker');
    if (await SwClient.unregisterServiceWorker('/')) throw Error('platform worker was removed');
    const service = navigator.serviceWorker;
    return [(await service.getRegistrations()).map(item => item.scope), service.controller.scriptURL,
      await fetch('/platform/owned').then(r => r.text())];
  }, prefix);
  assert.deepEqual(remaining, [[origin + '/'], origin + '/platform-sw.js', 'owned']);
  await page.evaluate(async scope => {
    await navigator.serviceWorker.register('/platform-sw.js', { scope });
  }, prefix);
  await page.waitForFunction(async scope => (await navigator.serviceWorker.getRegistration(scope))?.scope === location.origin + scope, prefix);
  assert.equal(await page.evaluate(async scope => {
    try { await SwClient.registerServiceWorker('/gate/unified_service_worker.js', scope); }
    catch { return !await SwClient.unregisterServiceWorker(scope); }
    return false;
  }, prefix), true);
});

test('root: scripts behave identically with WASM and the JavaScript fallback', async () => {
  const outputs = [];
  for (const blocked of [false, true]) {
    const context = await browser.newContext();
    try {
      if (blocked) await context.route('**/compat/rewriter.wasm', route => route.abort());
      const page = await context.newPage();
      const script = page.waitForResponse(r => r.fromServiceWorker() && r.url().endsWith('/root-app.js'));
      await page.goto(origin + prefix + 'dir/page', { waitUntil: 'commit' });
      outputs.push(await (await script).text());
      await page.waitForFunction(() => !!window.rootApplication);
      assert.equal(await page.evaluate(() => rootApplication.snapshot().path), '/dir/page');
    } finally { await context.close(); }
  }
  assert.notEqual(outputs[0], outputs[1], 'the WASM path must produce distinct output');
});

test('root: responsive images preserve candidate lists and request the selected URL', { timeout: 30000 }, async t => {
  const page = await browser.newPage();
  t.after(() => page.close());
  async function run(base) {
    const mark = requests.length;
    await page.goto(base + 'gallery', { waitUntil: 'commit' });
    await page.waitForSelector('picture', { state: 'attached' });
    const values = await page.evaluate(async () => {
      const img = new Image();
      img.srcset = '../pixel.svg?dynamic 1x';
      document.body.append(img);
      const other = new Image();
      other.setAttribute('srcset', '../pixel.svg?attr 1x');
      document.body.append(other);
      const images = [...document.images];
      await Promise.all(images.map(el => el.decode()));
      return [document.querySelector('link').imageSrcset, document.querySelector('source').srcset,
        ...images.map(el => [el.srcset, el.getAttribute('srcset'), new URL(el.currentSrc).pathname, el.naturalWidth])];
    });
    return { values, urls: requests.slice(mark).filter(r => r.path.endsWith('/pixel.svg')).map(r => r.url).sort() };
  }
  const direct = await run(upstreamOrigin + '/');
  assert.equal(direct.values.length, 6);
  assert.deepEqual(await run(origin + prefix), direct);
});

test('root: HTML, classic scripts and styles respect encodings while modules use UTF-8', { timeout: 30000 }, async t => {
  const page = await browser.newPage();
  t.after(() => page.close());
  async function run(base) {
    const result = [];
    for (const path of ['page', 'utf']) {
      await page.goto(base + 'charset/' + path, { waitUntil: 'commit' });
      await page.waitForFunction(() => !!window.inherited && document.readyState === 'complete');
      result.push(...await page.evaluate(() => [inherited, getComputedStyle(document.body, '::after').content,
        ...('inlineText' in window ? [document.querySelector('p').textContent, inlineText, moduleText] : [headerText, bomText])]));
    }
    return result;
  }
  const direct = await run(upstreamOrigin + '/');
  assert.deepEqual(direct, ['中文', '"中文"', '中文', '中文', '中文', '中文', '"中文"', '中文', '中文']);
  assert.deepEqual(await run(origin + prefix), direct);
});

test('root: serialized functions run in Blob workers without the page runtime', { timeout: 30000 }, async t => {
  const page = await browser.newPage();
  t.after(() => page.close());
  async function run(url) {
    await page.goto(url, { waitUntil: 'commit' });
    await page.waitForFunction(() => !!window.moduleTask);
    return page.evaluate(async () => {
      const sources = [inlineTask.toString(), Function.prototype.toString.call(task), String(moduleTask)];
      const code = `postMessage((${sources[0]})(42.5)); (${sources[1]})(); (${sources[2]})();`;
      const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
      const worker = new Worker(url);
      URL.revokeObjectURL(url);
      const replies = [];
      try {
        await new Promise((resolve, reject) => {
          worker.onmessage = e => { if (replies.push(e.data) === 3) resolve(); };
          worker.onerror = e => reject(Error(e.message));
        });
        return { sources, replies };
      } finally { worker.terminate(); }
    });
  }
  const direct = await run(upstreamOrigin + '/worker/source');
  assert.deepEqual(direct.replies, [42, 42, 42]);
  assert.deepEqual(await run(origin + prefix + 'worker/source'), direct);
});

test('root: stream static HTML before scripts while preserving integrity and URL mapping', { timeout: 30000 }, async t => {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.goto(origin + prefix + 'worker/page', { waitUntil: 'commit' });
  await page.waitForFunction(() => !!window.__proxyToolkitRuntime);
  let release;
  documentTail = new Promise(resolve => { release = resolve; });
  const loaded = page.goto(origin + prefix + 'stream/page');
  try {
    await page.locator('#early').waitFor({ timeout: 7000 });
    assert.equal(await page.locator('#last').count(), 0);
  } finally { release(); await loaded; }
  assert.deepEqual(await page.evaluate(() => [finishedPath, window.internal, !!window.ran, document.querySelector('#last').textContent]),
    ['/stream/page', 0, false, '完成']);
});

test('root: blank and srcdoc frames inherit the app base and retain sandbox and integrity checks', { timeout: 35000 }, async t => {
  const direct = await browser.newPage(), proxy = await browser.newPage();
  t.after(() => Promise.all([direct.close(), proxy.close()]));
  await direct.goto(upstreamOrigin + '/frame/page');
  await proxy.goto(origin + prefix + 'frame/page', { waitUntil: 'commit' });
  await proxy.waitForFunction(() => document.readyState === 'complete' && !!document.getElementById('inline'));
  const inspect = page => page.evaluate(async () => {
    const inline = document.getElementById('inline').contentWindow;
    const blank = document.body.appendChild(document.createElement('iframe')).contentWindow;
    const observe = async child => {
      const a = child.document.createElement('a');
      a.href = './next';
      const request = new child.Request('./data');
      const response = await child.fetch(request);
      const xhr = new child.XMLHttpRequest();
      xhr.open('GET', '/final/data');
      const result = new Promise(resolve => { xhr.onloadend = () => resolve(xhr.status); });
      xhr.send();
      return [new URL(a.href).pathname, a.pathname, new URL(request.url).pathname, response.status,
        new URL(response.url).pathname, await result, new URL(xhr.responseURL).pathname];
    };
    return {
      blank: await observe(document.getElementById('blank').contentWindow),
      dynamic: await observe(blank), inline: await observe(inline),
      image: inline.document.images[0].naturalWidth, module: inline.answer, blocked: !inline.ran,
      opaque: document.getElementById('opaque').contentDocument === null,
    };
  });
  const expected = await inspect(direct);
  const frame = ['/final/next', '/final/next', '/final/data', 200, '/final/data', 200, '/final/data'];
  assert.deepEqual(expected, { blank: frame, dynamic: frame, inline: frame, image: 1, module: 42, blocked: true, opaque: true });
  assert.deepEqual(await inspect(proxy), expected);
  await stopWorker(proxy.context(), proxy);
  assert.deepEqual(await inspect(proxy), expected);
  assert.equal(await proxy.evaluate(() => new Promise(resolve => {
    const child = document.createElement('iframe');
    child.onload = () => resolve(child.contentWindow.answer);
    child.srcdoc = '<script type="module" src="/frame/check.mjs"></script>';
    document.body.append(child);
  })), 42);
});

test('root: worker entries, dependencies and blob and data modules respect browser restrictions', { timeout: 45000 }, async t => {
  const direct = await browser.newPage(), proxy = await browser.newPage();
  t.after(() => Promise.all([direct.close(), proxy.close()]));
  await direct.goto(upstreamOrigin + '/worker/page');
  await proxy.goto(origin + prefix + 'worker/page', { waitUntil: 'commit' });
  await proxy.waitForFunction(() => !!window.__proxyToolkitRuntime);
  const run = page => page.evaluate(async () => {
    function load(url, input) {
      return new Promise(resolve => {
        const worker = new Worker(url, { type: 'module', name: 'probe' });
        const done = value => { clearTimeout(timer); worker.terminate(); resolve(value); };
        const timer = setTimeout(() => done('timeout'), 8000);
        worker.onmessage = e => done(e.data);
        worker.onerror = e => { e.preventDefault(); done('error'); };
        if (input) worker.postMessage(input);
        if (String(url).startsWith('blob:')) URL.revokeObjectURL(url);
      });
    }
    const blob = source => URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
    const lib = location.origin + '/worker/leaf.mjs';
    const cached = location.origin + '/worker/cached.mjs';
    await import(cached);
    const dynamic = path => 'postMessage((await import(' + JSON.stringify(path) + ')).value)';
    const fromMessage = 'data:text/javascript,' + encodeURIComponent(
      'onmessage = async ({data}) => { try { postMessage((await import(data)).value) } catch { postMessage("blocked") } }');
    const fixed = 'import {value} from "' + lib + '"; postMessage(value)';
    return Promise.all([
      load('/worker/sub/main.mjs', '/worker/leaf.mjs'), load(new URL('./sub/main.mjs', document.baseURI), lib),
      load('./start', '../leaf.mjs'),
      load(cached), load(blob('import "' + cached + '"')), load(blob(dynamic(lib))), load(blob(fixed)),
      load('data:text/javascript,' + encodeURIComponent(dynamic(lib))),
      load('data:text/javascript;base64,' + btoa(fixed)),
      load(fromMessage, lib), load(fromMessage, lib + '?private'),
      load('data:text/javascript,' + encodeURIComponent(dynamic(lib + '?private'))),
    ]);
  });
  const expected = await run(direct);
  const moduleResult = [42, true, 'probe', true, true, true, 'options,name', 'conversion'];
  assert.deepEqual(expected, [...Array(3).fill(moduleResult), ...Array(7).fill(42), 'blocked', 'error']);
  const beforeProxy = requests.length;
  assert.deepEqual(await run(proxy), expected);
  assert.ok(requests.slice(beforeProxy).some(r => r.url === '/worker/leaf.mjs?private'));
  const classic = await proxy.evaluateHandle(() => new Promise((resolve, reject) => {
    const worker = new Worker('/worker/classic.js');
    worker.onerror = () => reject(Error('classic worker'));
    worker.onmessage = () => resolve(worker);
  }));
  await stopWorker(proxy.context(), proxy);
  assert.equal(await classic.evaluate(worker => new Promise((resolve, reject) => {
    worker.onerror = () => reject(Error('importScripts'));
    worker.onmessage = e => { worker.terminate(); resolve(e.data); };
    worker.postMessage('go');
  })), 'reply');
  await proxy.goto(origin + prefix + 'worker/page?blocked');
  const start = requests.length;
  assert.equal(await proxy.evaluate(() => new Promise(resolve => {
    const worker = new Worker('/worker/sub/main.mjs', { type: 'module' });
    worker.onerror = e => { e.preventDefault(); resolve('blocked'); };
    worker.onmessage = () => resolve('ran');
  })), 'blocked');
  assert.ok(!requests.slice(start).some(r => r.path.endsWith('.mjs')));
});

test('root: absolute and relative paths connect both pages to one SharedWorker', { timeout: 30000 }, async t => {
  for (const base of [upstreamOrigin + '/', origin + prefix]) {
    const context = await browser.newContext();
    t.after(() => context.close());
    for (const [index, url] of ['/worker/shared.mjs', './shared.mjs'].entries()) {
      const page = await context.newPage();
      await page.goto(base + 'worker/page', { waitUntil: 'commit' });
      if (base.startsWith(origin)) await page.waitForFunction(() => !!window.__proxyToolkitRuntime);
      const result = await page.evaluate(path => new Promise((resolve, reject) => {
        const worker = window.shared = new SharedWorker(path, { type: 'module', name: 'shared' });
        worker.onerror = () => reject(Error('SharedWorker ' + path));
        worker.port.onmessage = e => resolve(e.data);
      }), url);
      assert.deepEqual(result, ['shared', index + 1, 42]);
    }
  }
});

test('root: SRI checks the original script and stylesheet bytes', { timeout: 45000 }, async t => {
  const direct = await browser.newPage(), context = await browser.newContext();
  const proxy = await context.newPage();
  t.after(() => Promise.all([direct.close(), context.close()]));
  await proxy.addInitScript(() => {
    window.addedMaps = [];
    new MutationObserver(records => {
      for (const record of records) for (const node of record.addedNodes) {
        if (node.localName === 'script' && node.type === 'importmap') addedMaps.push(JSON.parse(node.text));
      }
    }).observe(document, { subtree: true, childList: true });
  });
  await proxy.goto(origin + '/gate/control');
  assert.equal((await configure(proxy, 'root')).ok, true);
  for (const mismatch of [true, false]) await t.test(mismatch ? 'strongest hash mismatches' : 'hashes match', async () => {
    async function observe(tab, base) {
      const mark = requests.length;
      await tab.goto(base + 'sri/page' + (mismatch ? '?mismatch' : ''));
      await tab.waitForFunction(() => Object.keys(window.sriEvents || {}).length === 6, null, { timeout: 5000 });
      const same = !mismatch && await tab.evaluate(async () => window.sriModule && (await importSRIEntry()).same);
      const result = await tab.evaluate(() => ({
        events: sriEvents, integrity: Object.fromEntries([...document.querySelectorAll('[integrity]')].map(el => [el.id, el.integrity])),
        classic: window.sriClassic || null, module: window.sriModule || null, moduleRuns: window.sriRuns || 0,
        leafRuns: window.leafRuns || 0, color: getComputedStyle(document.querySelector('#sri')).color,
      }));
      return { ...result, same, pixels: [...new Set(requests.slice(mark).filter(r => r.url.endsWith('/pixel.svg?sri')).map(r => r.url))] };
    }
    const native = await observe(direct, upstreamOrigin + '/');
    const names = [...Object.keys(integrityAssets), 'dom-classic.js', 'dom-style.css'];
    assert.deepEqual(native.events, { ...Object.fromEntries(names.map(name => [name, mismatch ? 'error' : 'load'])), 'cors-denied': 'error' });
    assert.deepEqual(native.integrity, { ...Object.fromEntries(names.map(name => [name, assetIntegrity(name.replace(/^dom-/, ''), mismatch)])),
      'cors-denied': assetIntegrity('classic.js', mismatch) });
    assert.deepEqual(native.classic, mismatch ? null : ['classic.js', 'dom-classic.js'].map(id => [id, '/sri/page', '/sri/page']));
    assert.deepEqual(native.module, mismatch ? null : ['/sri/assets/entry.mjs', '/sri/assets/leaf.mjs']);
    assert.deepEqual(native.pixels, mismatch ? [] : ['/sri/assets/pixel.svg?sri']);
    assert.equal(native.color, mismatch ? 'rgb(0, 0, 0)' : 'rgb(11, 22, 33)');
    assert.equal(native.moduleRuns, mismatch ? 0 : 1);
    assert.equal(native.leafRuns, mismatch ? 0 : 1);
    assert.equal(native.same, !mismatch);
    const proxied = await observe(proxy, origin + prefix);
    // A classic script with SRI runs unchanged and sees the physical document URL.
    assert.deepEqual(proxied, mismatch ? native : { ...native,
      classic: native.classic.map(([id, doc, loc]) => [id, doc, prefix + loc.slice(1)]),
    });
    assert.deepEqual(await proxy.evaluate(() => addedMaps), []);
  });
  await t.test('dynamic preloads preserve module identity and distinct author targets', async () => {
    for (const keys of [[], ['/sri/assets/leaf.mjs'], ['./sri/assets/leaf.mjs', '/sri/assets/leaf.mjs'], ['/unrelated.mjs']]) {
      const remap = keys.some(key => key.endsWith('/leaf.mjs'));
      for (const [page, start] of [[direct, upstreamOrigin + '/'], [proxy, origin + prefix]]) {
        await page.goto(start + 'page');
        await page.evaluate(keys => {
          for (const [index, key] of keys.entries()) {
            const map = document.createElement('script');
            map.type = 'importmap';
            map.text = JSON.stringify({ imports: { [key]: index ? '/later/leaf.mjs' : '/other/leaf.mjs' } });
            document.head.append(map);
          }
        }, keys);
        if (page === proxy && keys.length === 2) await stopWorker(context, page);
        const result = await page.evaluate(async integrity => {
          const src = '/sri/assets/entry.mjs';
          await new Promise((resolve, reject) => {
            const link = document.createElement('link');
            link.rel = 'modulepreload'; link.integrity = integrity; link.href = src;
            link.onload = resolve; link.onerror = () => reject(Error('modulepreload'));
            document.head.append(link);
          });
          const early = window.sriRuns || 0;
          const script = document.createElement('script');
          script.text = 'window.done = import("/sri/assets/entry.mjs")';
          document.head.append(script);
          return [early, (await window.done).same, window.sriRuns, window.leafRuns || 0, window.sriModule[1]];
        }, assetIntegrity('entry.mjs', false));
        assert.deepEqual(result, [0, true, 1, remap ? 0 : 1, remap ? '/other/leaf.mjs' : '/sri/assets/leaf.mjs'], start + ' ' + keys);
      }
    }
  });
  const loadSigned = (page, name, source) => page.evaluate(({ name, integrity }) => new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.type = 'module'; script.integrity = integrity; script.src = '/sri/from/' + name;
    script.onload = resolve; script.onerror = () => reject(Error(name));
    document.head.append(script);
  }), { name, integrity: integrityHash('sha384', source) });
  for (const remap of [false, true]) await t.test('redirected modules with SRI resolve sibling imports, remap during fetch=' + remap, async () => {
    const key = '/sri/assets/leaf.mjs?v=%2f#one';
    for (const [page, start] of [[direct, upstreamOrigin + '/'], [proxy, origin + prefix]]) {
      await page.goto(start + 'page');
      if (remap) beforeDelayedModule = () => page.evaluate(key => {
        const map = document.createElement('script');
        map.type = 'importmap'; map.text = JSON.stringify({ imports: { [key]: '/other/leaf.mjs' } });
        document.head.append(map);
      }, key);
      try {
        await loadSigned(page, 'delayed.mjs', delayedEntry);
      } finally { beforeDelayedModule = undefined; }
      if (page === proxy) await stopWorker(context, page);
      const host = new URL(start).origin;
      const url = host + (remap ? '/other/leaf.mjs' : key), runs = remap ? 0 : 1;
      for (const path of [key, host + key]) {
        assert.deepEqual(await page.evaluate(path => loadAgain(path), path), [true, url, runs], start);
      }
      assert.deepEqual(await page.evaluate(path => loadAgain(path), key + '2'), [false, url, runs + 1], start);
    }
  });
  await t.test('a module with SRI resolves relative, root-relative and absolute URLs at runtime', async () => {
    for (const [page, start] of [[direct, upstreamOrigin + '/'], [proxy, origin + prefix]]) {
      await page.goto(start + 'page');
      await loadSigned(page, 'dynamic.mjs', dynamicEntry);
      if (page === proxy) await stopWorker(context, page);
      const result = await page.evaluate(async () => {
        const results = [];
        for (const [index, id] of ['relative', 'root', 'absolute'].entries()) {
          const name = 'leaf.mjs?v=%2f#' + id, root = '/sri/assets/' + name;
          const paths = ['./' + name, root, location.origin + root];
          const first = await loadModule(paths[index]);
          results.push([first === await loadModule(paths[0]), first === await loadModule(paths[1]),
            first === await loadModule(paths[2]), window.leafRuns]);
        }
        return results;
      });
      assert.deepEqual(result, [1, 2, 3].map(runs => [true, true, true, runs]), start);
    }
  });
  for (const mode of ['concurrent', 'literal', 'preloaded']) await t.test('first imports of a module with SRI share one instance in mode ' + mode, async () => {
    for (const [page, start] of [[direct, upstreamOrigin + '/'], [proxy, origin + prefix]]) {
      await page.goto(start + 'page');
      await loadSigned(page, 'dynamic.mjs', dynamicEntry);
      const result = await page.evaluate(async mode => {
        const name = 'leaf.mjs?' + (mode === 'literal' ? 'late' : 'id=%2F#' + mode);
        const root = '/sri/assets/' + name, relative = './' + name;
        if (mode === 'preloaded') await new Promise((resolve, reject) => {
          const link = document.createElement('link');
          link.href = root; link.rel = 'modulepreload';
          link.onload = resolve; link.onerror = () => reject(Error('preload'));
          document.head.append(link);
        });
        const before = window.leafRuns || 0;
        const [a, b] = mode === 'preloaded' ? [await loadModule(relative), await loadModule(root)]
          : await Promise.all([loadModule(relative), mode === 'literal' ? loadLiteral() : loadModule(root)]);
        return [before, a === b, window.leafRuns];
      }, mode);
      assert.deepEqual(result, [0, true, 1], start);
    }
  });
  await t.test('import maps registered after the protected module loads apply to its first dynamic import', async () => {
    for (const [page, start] of [[direct, upstreamOrigin + '/'], [proxy, origin + prefix]]) {
      await page.goto(start + 'page');
      await loadSigned(page, 'dynamic.mjs', dynamicEntry);
      const result = await page.evaluate(async () => {
        function register(imports) {
          const map = document.createElement('script');
          map.type = 'importmap'; map.text = JSON.stringify({ imports });
          document.head.append(map);
        }
        register({ '/sri/assets/leaf.mjs?late': '/other/leaf.mjs' });
        const first = await loadLiteral();
        register({ '/other/leaf.mjs': '/later/leaf.mjs' });
        const later = await loadModule('/other/leaf.mjs');
        return [first === await loadModule('./leaf.mjs?late'), new URL(first.url).pathname, new URL(later.url).pathname, window.leafRuns || 0];
      });
      assert.deepEqual(result, [true, '/other/leaf.mjs', '/later/leaf.mjs', 0], start);
    }
  });
  await t.test('the initiating document determines whether a resource needs original bytes', async () => {
    const other = await context.newPage();
    await other.goto(origin + prefix + 'dir/page');
    const logical = await other.evaluate(() => new Promise((resolve, reject) => {
      const el = document.createElement('script'); el.src = '/sri/assets/classic.js';
      el.onload = () => resolve(window.sriClassic[0][2]); el.onerror = reject; document.head.append(el);
    }));
    assert.equal(logical, '/dir/page');
  });
});

test('root: modules, preloads and inline references use the original base and fetch the entry once', async t => {
  const page = await browser.newPage(); t.after(() => page.close());
  await page.goto(origin + '/gate/control');
  assert.equal((await configure(page, 'root')).ok, true);
  for (const start of [upstreamOrigin + '/', origin + prefix]) {
    const mark = requests.length;
    await page.goto(start + 'module/prepared');
    await page.waitForFunction(() => window.observed && window.preloads, null, { timeout: 3000 });
    assert.deepEqual(await page.evaluate(() => [observed, preloads]),
      [['/changed/deep/prepared.mjs', '/changed/leaf.mjs', true, true], 1], start);
    assert.equal(await page.evaluate(() => window.synchronous), '/changed/deep/prepared.js', start);
    const files = requests.slice(mark).filter(r => r.path.endsWith('/prepared.mjs')).map(r => r.path);
    if (start === origin + prefix) assert.deepEqual(files, ['/changed/deep/prepared.mjs']);
  }
});

test('root: modules and crossorigin scripts may share names with mount, bootstrap and platform paths', async t => {
  const page = await browser.newPage(); t.after(() => page.close());
  await page.goto(origin + '/gate/control');
  assert.equal((await configure(page, 'root')).ok, true);
  const paths = ['/identity.mjs', prefix + 'identity.mjs', '/gate/compat/runtime.mjs', '/platform/login.js'];
  for (const start of [upstreamOrigin + '/', origin + prefix]) {
    await page.goto(start + 'page');
    const result = await page.evaluate(async ({ paths, prefix }) => {
      const script = document.createElement('script');
      script.src = prefix + 'classic.js'; script.crossOrigin = 'anonymous';
      await new Promise((resolve, reject) => {
        script.onload = resolve; script.onerror = () => reject(Error('classic')); document.head.append(script);
      });
      const load = document.createElement('script');
      load.text = 'window.loadBusiness = name => import(name)'; document.head.append(load);
      const modules = await Promise.all(paths.map(name => loadBusiness(name)));
      return [modules.map(m => m.path), new URL(loadedClassic).pathname, !!window.loginScript];
    }, { paths, prefix });
    assert.deepEqual(result, [paths, prefix + 'classic.js', false], start);
  }
});

test('root: loading a module and a crossorigin script from one URL works in either order', async t => {
  const page = await browser.newPage(); t.after(() => page.close());
  await page.goto(origin + '/gate/control');
  assert.equal((await configure(page, 'root')).ok, true);
  for (const firstModule of [true, false]) for (const start of [upstreamOrigin + '/', origin + prefix]) {
    const query = firstModule ? '?module' : '?classic';
    await page.goto(start + 'module/reuse' + query);
    const loads = await page.evaluate(async ({ firstModule, query }) => {
      const script = document.createElement('script');
      if (firstModule) script.crossOrigin = 'anonymous'; else script.type = 'module';
      script.src = '/shared-script.js' + query;
      await new Promise((resolve, reject) => {
        script.onload = resolve; script.onerror = () => reject(Error('script load failed')); document.head.append(script);
      });
      return [contextLoads, modules.kind];
    }, { firstModule, query });
    assert.deepEqual(loads, [[firstModule, !firstModule].map(module => ({ module, path: '/module/reuse' })), [true, '/module/reuse']], start + query);
  }
});

test('root: relative import map scopes and prefixes preserve target hashes', async t => {
  const page = await browser.newPage(); t.after(() => page.close());
  await page.goto(origin + '/gate/control');
  assert.equal((await configure(page, 'root')).ok, true);
  for (const query of ['', '?mismatch', '?redirect', '?redirect&mismatch']) for (const start of [upstreamOrigin + '/', origin + prefix]) {
    const response = await page.goto(start + 'module/scoped' + query);
    assert.equal(response.status(), 200, start);
    assert.deepEqual(await page.evaluate(() => [!!window.blocked, !!window.same,
      window.scoped && new URL(scoped[1]).pathname]), query.includes('mismatch') ? [true, false, undefined] : [false, true, '/selected/leaf.mjs'], start + query);
  }
});

test('root: Integrity-Policy enforces app constraints and accepts the hashed bootstrap scripts', async t => {
  const observe = async start => {
    const page = await browser.newPage(); t.after(() => page.close());
    await page.goto(start + 'sri/policy', { waitUntil: 'commit' });
    await page.waitForFunction(() => window.sriInline === 1 && window.sriClassic, null, { timeout: 8000 });
    return page.evaluate(() => window.sriClassic.map(([id, doc]) => [id, doc]));
  };
  const direct = await observe(upstreamOrigin + '/');
  assert.deepEqual(direct[0], ['allowed', '/sri/policy']);
  assert.deepEqual(await observe(origin + prefix), direct);
});

test('root: module preloads and static and dynamic imports retain original hashes under strict CSP', async t => {
  const page = await browser.newPage(); t.after(() => page.close());
  await page.goto(origin + '/gate/control');
  assert.equal((await configure(page, 'root')).ok, true);
  const cases = ['', '?bad', '?dynamic', '?dynamic&bad', '?relative&chain', '?relative&chain&bad',
    '?dynamic&relative&chain', '?dynamic&relative&chain&bad'];
  for (const query of cases) await t.test(query || 'static', async () => {
    for (const start of [upstreamOrigin + '/', origin + prefix]) {
      const root = new URL(start).origin + '/sri/';
      const chain = query.includes('chain');
      const requested = root + (chain ? 'first.mjs' : 'dep.mjs');
      const final = chain ? root + 'final/dep.mjs?q=%2f#part' : requested;
      const response = await page.goto(start + 'sri/check' + query);
      assert.equal(response.status(), 200);
      await page.waitForFunction(() => window.check, null, { timeout: 3000 });
      const observed = await page.evaluate(() => [check, window.depRuns || 0]);
      assert.deepEqual(observed, query.includes('bad') ? ['blocked', 0] : [[final, true, true, requested], 1], start);
    }
  });
});

test('root: static dependencies honor parent integrity and preload timing under strict CSP', async t => {
  const page = await browser.newPage(); t.after(() => page.close());
  await page.goto(origin + '/gate/control');
  assert.equal((await configure(page, 'root')).ok, true);
  const chain = ['/sri/first.mjs', '/sri/next/second.mjs', '/sri/final/dep.mjs'];
  for (const query of ['static', 'static&bad', 'static&signed', 'static&signed&bad', 'static&signed&invalid',
    'static&unrelated', 'preload', 'preload&signed']) await t.test(query, async () => {
    let early;
    for (const start of [upstreamOrigin + '/', origin + prefix]) {
      const mark = requests.length;
      const children = () => requests.slice(mark).filter(r => r.path.startsWith('/sri/') && r.path.endsWith('.mjs') &&
        r.path !== '/sri/static.mjs').map(r => r.path);
      const preload = query.includes('preload');
      await page.goto(start + 'sri/check?relative&chain&' + query, { waitUntil: preload ? 'networkidle' : 'load' });
      if (preload) {
        assert.equal(await page.evaluate(() => window.depRuns || 0), 0);
        const fetched = children();
        if (early === undefined) early = fetched;
        const loaded = await page.evaluate(() => new Promise(resolve => {
          const hint = document.querySelector('link[rel="modulepreload"]'), el = document.createElement('script');
          el.type = 'module';
          if (hint.integrity) el.integrity = hint.integrity;
          el.onload = el.onerror = e => resolve(e.type);
          el.src = hint.href;
          document.head.append(el);
        }));
        assert.deepEqual([fetched, loaded], [early, 'load'], start);
      }
      const valid = !query.includes('invalid') && !query.includes('bad');
      const target = new URL('/sri/final/dep.mjs?q=%2f#part', start).href;
      assert.deepEqual(await page.evaluate(() => [window.staticDep?.url, window.depRuns || 0]),
        valid ? [target, 1] : [undefined, 0], start);
      assert.deepEqual(children(), query.includes('invalid') ? [] : chain, start);
      assert.equal(requests.slice(mark).filter(r => r.path === '/sri/static.mjs').length, 1, start);
    }
  });
});

function observeBaseViolations() {
  window.baseViolations = [];
  document.addEventListener('securitypolicyviolation', e => {
    if (e.effectiveDirective === 'base-uri') baseViolations.push(e.blockedURI);
  });
}

test('root: a protected module resolves dynamic imports at call time under strict CSP', async t => {
  const page = await browser.newPage(); t.after(() => page.close());
  await page.addInitScript(observeBaseViolations);
  await page.goto(origin + '/gate/control');
  assert.equal((await configure(page, 'root')).ok, true);
  for (const query of ['runtime', 'runtime&bad', 'runtime&chain&hint', 'runtime&chain&hint&bad',
    'runtime&chain', 'runtime&chain&bad', 'runtime&chain&self-base', 'runtime&chain&self-base&bad',
    'runtime&chain&self-base&dynamic', 'runtime&chain&self-base&dynamic&bad',
    'runtime&chain&root', 'runtime&chain&root&bad']) await t.test(query, async () => {
    let direct;
    for (const start of [upstreamOrigin + '/', origin + prefix]) {
      const mark = requests.length;
      await page.goto(start + 'sri/check?' + (query.includes('root') ? '' : 'relative&') + query);
      const chain = query.includes('chain');
      const path = chain ? '/sri/first.mjs' : '/sri/dep.mjs';
      const final = chain ? '/sri/final/dep.mjs?q=%2f#part' : path;
      assert.ok(!requests.slice(mark).some(r => r.path === path));
      if (query.includes('hint')) {
        const state = await page.evaluate(path => new Promise(resolve => {
          const hint = document.createElement('link');
          hint.rel = 'modulepreload'; hint.href = path;
          hint.onload = hint.onerror = e => resolve(e.type);
          document.head.append(hint);
        }), path);
        assert.equal(state, query.includes('bad') ? 'error' : 'load', start);
      }
      const result = await page.evaluate(async path => [
        await loadModule(path).then(m => m.url, () => 'blocked'), window.depRuns || 0,
      ], path);
      assert.deepEqual(await page.evaluate(() => window.baseViolations), []);
      assert.deepEqual(result, query.includes('bad') ? ['blocked', 0] : [new URL(final, start).href, 1], start);
      // A failed preload may be retried on import. Compare the full browser request sequence.
      const sequence = requests.slice(mark).filter(r => r.path.startsWith('/sri/') && r.path.endsWith('.mjs') &&
        r.path !== '/sri/assets/dynamic.mjs').map(r => r.url);
      if (direct) assert.deepEqual(sequence, direct, start);
      else {
        assert.equal(sequence.at(-1), final.split('#')[0], start);
        direct = sequence;
      }
    }
  });
});

test('root: redirects to one module check each entry independently and preserve unhashed targets', async t => {
  const page = await browser.newPage(); t.after(() => page.close());
  await page.goto(origin + '/gate/control');
  assert.equal((await configure(page, 'root')).ok, true);
  for (const query of ['', '?reverse', '?concurrent', '?reverse&concurrent', '?concurrent&pin-target',
    '?multiple', '?multiple&reverse', '?multiple&concurrent', '?multiple&reverse&concurrent',
    '?native&concurrent', '?native&concurrent&pin-target']) {
    await t.test(query || 'invalid hash before valid hash', async () => {
      let direct;
      for (const start of [upstreamOrigin + '/', origin + prefix]) {
        const mark = requests.length;
        await page.goto(start + 'sri/aliases' + query);
        const observed = await page.evaluate(async () => {
          const names = location.search.includes('reverse') ? ['good', 'bad', 'dep'] : ['bad', 'good', 'dep'];
          const results = [];
          if (location.search.includes('concurrent')) results.push(...await Promise.all(names.map(loadAlias)));
          else for (const name of names) results.push(await loadAlias(name));
          return [Object.fromEntries(names.map((name, i) => [name, results[i]])), window.depRuns || 0];
        });
        const target = new URL('/sri/dep.mjs', start).href, pinned = query.includes('pin-target');
        const outcome = [Object.fromEntries(Object.entries(observed[0]).map(([name, value]) =>
          [name, value === target ? '/sri/dep.mjs' : value])), observed[1]];
        if (!direct) direct = outcome;
        else {
          assert.deepEqual(outcome, direct, start);
          assert.deepEqual(observed, [{ bad: 'blocked', good: target, dep: pinned ? 'blocked' : '/sri/aliases' }, pinned ? 1 : 2], start);
        }
        assert.equal(requests.slice(mark).filter(r => r.path === '/sri/dep.mjs').length, 3, start);
      }
    });
  }
});

test('root: cross-origin redirects preserve integrity, CORS, credentials and referrer policy under strict CSP', async t => {
  const page = await browser.newPage(); t.after(() => page.close());
  await page.goto(origin + '/gate/control');
  assert.equal((await configure(page, 'root')).ok, true);
  for (const query of ['', '?header', '?bad', '?csp', '?cors', '?credentials', '?static', '?static&header', '?static&credentials']) {
    await t.test(query || 'dynamic import', async () => {
      for (const start of [upstreamOrigin + '/', origin + prefix]) {
        const mark = requests.length;
        await page.goto(start + 'sri/external' + query);
        const fixed = query.includes('static'), blocked = /bad|csp|cors|credentials/.test(query);
        if (!fixed) await page.waitForFunction(() => window.externalModule, null, { timeout: 5000 });
        const target = upstreamOrigin.replace('localhost', '127.0.0.1') + '/sri/external.mjs' + query;
        assert.deepEqual(await page.evaluate(() => [window.externalModule, window.depRuns || 0]),
          blocked ? [fixed ? undefined : 'blocked', 0] : [fixed ? 'ok' : target, 1], start);
        const received = requests.slice(mark).filter(r => r.path === '/sri/external.mjs').map(r => r.referrer);
        assert.deepEqual(received, query.includes('csp') ? [] : [undefined], start);
      }
    });
  }
});

test('root: import map integrity applies to the resolved module URL', async t => {
  const direct = await browser.newPage(), proxy = await browser.newPage();
  t.after(() => Promise.all([direct.close(), proxy.close()]));
  for (const page of [direct, proxy]) await page.addInitScript(observeBaseViolations);
  await proxy.goto(origin + '/gate/control');
  assert.equal((await configure(proxy, 'root')).ok, true);
  for (const [query, expected] of [['?mismatch', 'blocked'], ['', '/sri/map'],
    ['?dynamic&mismatch', 'blocked'], ['?dynamic', '/sri/map'], ['?dynamic&mismatch&collision', 'blocked'],
    ['?dynamic&csp', '/sri/map'], ['?csp', '/sri/map'],
    ['?dynamic&csp&mismatch', 'blocked'], ['?csp&mismatch', 'blocked'],
    ['?relative&csp', '/sri/map'], ['?relative&csp&mismatch', 'blocked'],
    ['?dynamic&relative&csp', '/sri/map'], ['?dynamic&relative&csp&mismatch', 'blocked'],
    ['?relative&csp&no-base', '/sri/map'], ['?dynamic&relative&csp&no-base', '/sri/map'],
    ['?relative&csp&no-base&mismatch', 'blocked'], ['?dynamic&relative&csp&no-base&mismatch', 'blocked'],
    ['?relative&csp&redirect', '/sri/map'], ['?relative&csp&redirect&mismatch', 'blocked'],
    ['?relative&csp&no-base&redirect', '/sri/map'], ['?relative&csp&no-base&redirect&mismatch', 'blocked'],
    ['?relative&csp&base', '/sri/map'], ['?dynamic&relative&csp&base', '/sri/map'],
    ['?relative&csp&base&mismatch', 'blocked'], ['?dynamic&relative&csp&base&mismatch', 'blocked'],
    ['?routing', '/sri/map'], ['?dynamic&routing', '/sri/map'],
    ['?routing&mismatch', 'blocked'], ['?dynamic&routing&mismatch', 'blocked'],
    ['?routing&signed', '/sri/map'], ['?routing&root', '/sri/map'], ['?dynamic&routing&root', '/sri/map'],
    ['?routing&root&mismatch', 'blocked'], ['?dynamic&routing&root&mismatch', 'blocked'],
    ['?dynamic&routing&root&signed', '/sri/map'], ['?routing&signed&relative', '/sri/map'],
    ['?routing&root&signed&relative&mismatch', 'blocked'], ['?dynamic&routing&root&signed&relative&mismatch', 'blocked'],
    ['?routing&exact&signed', '/sri/map'], ['?routing&exact&signed&mismatch', 'blocked'],
    ['?dynamic&routing&exact&signed', '/sri/map'], ['?dynamic&routing&exact&signed&mismatch', 'blocked']]) await t.test(query || 'static match', async () => {
    let original, policy;
    for (const [page, base] of [[direct, upstreamOrigin + '/'], [proxy, origin + prefix]]) {
      const mark = requests.length;
      const response = await page.goto(base + 'sri/map' + query);
      assert.equal(response.status(), 200, query);
      if (page === direct) policy = response.headers()['content-security-policy'];
      else assert.equal(response.headers()['content-security-policy'], policy, query);
      await page.waitForFunction(() => typeof window.mapResult === 'string', null, { timeout: 5000 });
      assert.equal(await page.evaluate(() => window.mapResult), expected,
        (page === direct ? 'direct ' : 'proxied ') + (query || 'static match'));
      if (query.includes('routing')) {
        assert.equal(await page.evaluate(() => window.preloaded), expected !== 'blocked', query);
      }
      const map = await page.locator('#author-map').textContent();
      if (page === direct) original = map; else assert.equal(map, original);
      if (query.includes('no-base')) {
        assert.deepEqual(await page.evaluate(() => baseViolations), [], query);
        const deps = requests.slice(mark).filter(r => ['/sri/start.mjs', '/sri/map-dep.mjs'].includes(r.path));
        assert.deepEqual(deps.map(r => r.path), query.includes('redirect')
          ? ['/sri/start.mjs', '/sri/map-dep.mjs'] : ['/sri/map-dep.mjs'], query);
      }
      if (query.includes('&base')) {
        assert.deepEqual(await page.evaluate(() => [document.querySelectorAll('base').length,
          document.querySelector('base').getAttribute('href'), new URL(document.baseURI).pathname]),
          [1, '../sri/nested/', '/sri/nested/']);
        assert.deepEqual(requests.slice(mark).filter(r => r.url.endsWith('?around-map')).map(r => r.path), ['/sri/nested/main.css']);
      }
    }
  });
});

test('root: app URLs, requests and navigation without source changes', { timeout: 60000 }, async t => {
  const context = await browser.newContext();
  t.after(() => context.close());
  const control = await context.newPage();
  await control.goto(origin + '/gate/control');
  assert.equal((await configure(control, 'root')).ok, true);
  const page = await context.newPage();
  page.on('pageerror', error => console.error('root page:', error.message));
  const ready = async (url = 'dir/page') => {
    await page.goto(origin + prefix + url);
    await page.waitForFunction(() => !!window.rootApplication, null, { timeout: 8000 });
  };
  await ready();
  await control.close();

  await t.test('Location and Document aliases agree without affecting locals or globals', async () => {
    assert.deepEqual(await page.evaluate(() => rootApplication.snapshot()), {
      path: '/dir/page', href: origin + '/dir/page', base: origin + '/dir/page',
      documentURL: origin + '/dir/page', alias: true, frameAliases: true, global: 'preserved', local: [1, '/local', 2]
    });
  });
  await t.test('Request and Response preserve parent paths and repeated mount prefixes', async () => {
    const result = await page.evaluate(() => rootApplication.request());
    assert.deepEqual(result, { request: origin + '/probe', response: origin + '/probe', value: { path: '/probe' } });
    const collision = await page.evaluate(input => rootApplication.request(input), prefix + 'keep');
    assert.equal(collision.value.path, prefix + 'keep');
  });
  await t.test('canceled clicks, SPA state, URL objects, history traversal and reload work together', async () => {
    const token = await page.evaluate(() => rootApplication.token);
    await page.click('#spa');
    assert.equal(await page.textContent('#route'), '/next');
    assert.equal(page.url(), origin + prefix + 'next');
    assert.equal(await page.evaluate(() => rootApplication.token), token);
    await page.evaluate(() => rootApplication.move('../final?x=1#part'));
    assert.equal(page.url(), origin + prefix + 'final?x=1#part');
    await page.goBack();
    assert.equal(await page.textContent('#route'), '/next');
    await page.goForward();
    assert.equal(await page.textContent('#route'), '/final');
    await page.reload();
    await page.waitForFunction(() => !!window.rootApplication);
    assert.equal((await page.evaluate(() => rootApplication.snapshot())).path, '/final');
  });
  await t.test('dynamic bases and DOM attributes preserve author values and resolve app URLs', async () => {
    const result = await page.evaluate(() => rootApplication.changeBase('/assets/deep/'));
    assert.deepEqual(result, { base: origin + '/assets/deep/', raw: '../probe', resolved: origin + '/assets/probe' });
    await ready();
  });
  await t.test('dynamic modules use the final app URL after redirects', async () => {
    const result = await page.evaluate(() => rootApplication.module());
    assert.deepEqual(result, { value: 42, url: origin + '/final/main.mjs' });
  });
  await t.test('a crossorigin script and module at the same URL retain distinct execution semantics', async () => {
    await page.goto(origin + prefix + 'mixed-script-page');
    await page.waitForFunction(() => window.contextLoads?.length === 2);
    assert.deepEqual(await page.evaluate(() => contextLoads), [
      { module: false, path: '/mixed-script-page' }, { module: true, path: '/mixed-script-page' }
    ]);
    await ready();
  });
  await t.test('native WebSocket connections expose the app URL', { timeout: 5000 }, async () => {
    const start = requests.length;
    const result = await page.evaluate(() => rootApplication.socket());
    assert.deepEqual(result, { value: 'ok', url: origin.replace('http:', 'ws:') + '/socket?value=1', instance: true });
    assert.equal(requests.slice(start).find(request => request.path === '/socket').url, '/socket?value=1');
  });
  await t.test('new windows and downloads retain native behavior', async () => {
    const opened = page.waitForEvent('popup');
    await page.click('#new-tab');
    const popup = await opened;
    await popup.waitForLoadState();
    assert.equal(popup.url(), origin + prefix + 'other');
    await popup.close();
    const downloaded = page.waitForEvent('download');
    await page.click('#download');
    assert.equal((await downloaded).suggestedFilename(), 'note.txt');
  });
  await t.test('requestSubmit and submit preserve POST, submitter and formaction', async () => {
    for (const native of [false, true]) {
      await ready();
      const start = requests.length;
      await Promise.all([page.waitForURL('**/' + (native ? 'submit' : 'submit-other')), page.evaluate(native => rootApplication.submit(native), native)]);
      const sent = requests.slice(start).filter(r => r.path === (native ? '/submit' : '/submit-other'));
      assert.equal(sent.length, 1); assert.equal(sent[0].method, 'POST');
      assert.equal(sent[0].body, native ? 'item=original' : 'item=original&action=save');
    }
  });
  await t.test('a cold worker restores URL mapping before the first request', async () => {
    await ready(); await stopWorker(context, page); await page.reload();
    await page.waitForFunction(() => !!window.rootApplication);
    assert.equal((await page.evaluate(() => rootApplication.snapshot())).path, '/dir/page');
    assert.equal((await page.evaluate(() => rootApplication.request())).value.path, '/probe');
  });
});

test('root: inline styles and modules use the base URL at preparation', async t => {
  const context = await browser.newContext(); t.after(() => context.close());
  const page = await context.newPage();
  await page.goto(origin + '/gate/control');
  assert.equal((await configure(page, 'root')).ok, true);
  for (const [start, host] of [[upstreamOrigin + '/', upstreamOrigin], [origin + prefix, origin]]) {
    let release;
    parserStylesheet = new Promise(resolve => { release = resolve; });
    try {
      await page.goto(start + 'module/page', { waitUntil: 'commit' });
      await page.locator('#parser-tail').waitFor({ state: 'attached', timeout: 8000 });
    } finally { release(); parserStylesheet = undefined; }
    await page.waitForFunction(() => window.modules?.first && modules.second && modules.inserted && modules.root && modules.last,
      null, { timeout: 8000 });
    const styles = await page.evaluate(() => {
      const computed = getComputedStyle(document.documentElement);
      const rule = document.getElementById('paths').sheet.cssRules[1];
      return { paths: ['sheet', 'parent', 'shallow'].map(name => computed.getPropertyValue('--' + name).trim()),
        href: rule.href, sheet: rule.styleSheet.href, rule: rule.cssText };
    });
    assert.deepEqual(styles.paths, ['"/prepared/deep/palette.css"', '"/prepared/palette.css"', '"/palette.css"']);
    assert.equal(styles.href, '../palette.css?parent#theme');
    assert.equal(styles.sheet, host + '/prepared/palette.css?parent#theme');
    assert.ok(styles.rule.includes('../palette.css?parent#theme') && !styles.rule.includes('~pt-import.'));
    assert.deepEqual(await page.evaluate(() => modules), {
      first: [host + '/module/page', host + '/module/leaf.mjs', true],
      kind: [true, '/module/page'],
      second: [host + '/prepared/deep/?version=1#part', host + '/at-execution/', 'edited', false,
        host + '/prepared/leaf.mjs', host + '/prepared/leaf.mjs', host + '/leaf.mjs', true, true, true,
        ['options', 'convert', 'returned', 'specifier']],
      inserted: [host + '/inserted/', host + '/inserted/leaf.mjs'],
      root: [host + '/leaf.mjs', true],
      last: host + '/leaf.mjs',
    });
  }
});

test('root: reusing image and media currentSrc adds the mount only once', { timeout: 15000 }, async t => {
  for (const start of [upstreamOrigin + '/', origin + prefix]) {
    const page = await browser.newPage(); t.after(() => page.close());
    await page.goto(start + 'page', { waitUntil: 'commit' });
    await page.locator('#probe').waitFor({ state: 'attached' });
    const mark = requests.length;
    const result = await page.evaluate(async () => {
      const img = new Image(), audio = document.createElement('audio');
      const empty = [img.currentSrc, audio.currentSrc];
      img.src = '/media/swatch.svg?q=%2f#green';
      await img.decode();
      await (await fetch(img.currentSrc)).arrayBuffer();
      audio.preload = 'none';
      await new Promise(resolve => { audio.onloadstart = resolve; audio.src = '/media/clip.wav?part=1'; });
      return [empty, img.currentSrc, audio.currentSrc];
    });
    const host = new URL(start).origin;
    assert.deepEqual(requests.slice(mark).filter(r => r.path.endsWith('/swatch.svg')).map(r => r.url),
      ['/media/swatch.svg?q=%2f', '/media/swatch.svg?q=%2f']);
    assert.deepEqual(result, [['', ''], host + '/media/swatch.svg?q=%2f#green', host + '/media/clip.wav?part=1']);
  }
});

test('root: background images preserve requests, CSSOM and SVG fragments across base changes', async t => {
  const external = upstreamOrigin.replace('localhost', '127.0.0.1') + '/external/deep/';
  for (const base of ['/prepared/deep/', '/', external]) await t.test(base, async t => {
    let direct;
    for (const [start, host] of [[upstreamOrigin + '/', upstreamOrigin], [origin + prefix, origin]]) {
      const page = await browser.newPage(); t.after(() => page.close());
      const mark = requests.length;
      await page.goto(start + 'css-base/page?base=' + encodeURIComponent(base), { waitUntil: 'commit' });
      const reference = await page.locator('#green').screenshot();
      const green = [];
      const ids = base === external ? ['rule', 'attribute', 'allow', 'deny'] : ['rule', 'attribute'];
      for (const id of ids) green.push((await page.locator('#' + id).screenshot()).equals(reference));
      const css = await page.evaluate(host => {
        const rule = document.querySelector('#sheet').sheet.cssRules[0];
        return ['rule', 'attribute'].map(id => {
          const element = document.getElementById(id);
          const author = id === 'rule' ? rule.style : element.style;
          return [author, getComputedStyle(element)].map(s => [s.backgroundImage, s.getPropertyValue('background-image')]
            .map(value => value.replace(host, '<origin>')));
        });
      }, host);
      const urls = requests.slice(mark).filter(r => r.path.endsWith('/swatch.svg')).map(r => r.url).sort();
      // Use a second image to verify that writing the declaration back triggers a fresh request.
      const rewritten = await page.evaluate(() => {
        const element = document.getElementById('attribute'), style = element.style;
        const initial = element.getAttribute('STYLE');
        style.cssText = style.cssText;
        const serialized = element.getAttribute('style');
        element.removeAttribute('style');
        const removed = element.getAttribute('style');
        const comment = '/*pt-style*/color: lime';
        element.setAttribute('style', comment);
        const authorComment = element.getAttribute('style');
        element.setAttribute('STYLE', "  background-image: url('../swatch.svg?#green') ; ");
        const assigned = element.getAttribute('style');
        style.setProperty('background-image', style.backgroundImage.replace('swatch.svg?', 'swatch.svg?edit'));
        style.cssText = style.cssText;
        style.backgroundImage = style.backgroundImage;
        return { initial, serialized, removed, authorComment, assigned, last: element.getAttribute('style'),
          value: style.getPropertyValue('background-image') };
      });
      green.push((await page.locator('#attribute').screenshot()).equals(reference));
      const edited = requests.slice(mark).filter(r => r.url.includes('swatch.svg?edit')).map(r => r.url);
      if (!direct) {
        direct = { urls, css, green, edited, rewritten };
        assert.deepEqual(green, base === external ? [true, true, true, false, true] : [true, true, true]);
        assert.equal(urls.length, ids.length);
        assert.equal(edited.length, 1);
        assert.notEqual(rewritten.initial, rewritten.serialized);
      } else assert.deepEqual({ urls, css, green, edited, rewritten }, direct);
    }
  });
});

test('concurrent tabs opening the same URL each receive their own initial response', { timeout: 45000 }, async t => {
  for (const direct of [false, true]) {
    const context = await browser.newContext(); t.after(() => context.close());
    await context.addInitScript(({port, direct}) => {
      const key = direct ? 'port_strategies:builtin:/gate/proxy/{{port}}/' : 'port_strategies';
      localStorage.setItem(key, JSON.stringify({ [port]: 'none' }));
    }, {port: new URL(upstreamOrigin).port, direct});
    const url = origin + prefix + 'first-document?view=both#target';
    const start = requests.length;
    const pages = await Promise.all(['A', 'B'].map(async tab => {
      const page = await context.newPage();
      await page.setExtraHTTPHeaders({ 'X-Test': tab });
      await page.goto(url, { waitUntil: 'commit' });
      await page.getByRole('heading', { name: 'Tab ' + tab }).waitFor();
      assert.equal(page.url(), url);
      assert.equal(await page.evaluate(() => !!navigator.serviceWorker.controller), !direct);
      return page;
    }));
    assert.deepEqual(requests.slice(start).filter(r => r.path === '/first-document').map(r => r.tag).sort(), ['A', 'B']);
    if (!direct) {
      const account = await pages[0].evaluate(() => fetch('/account/cookie-check').then(r => r.json()));
      assert.equal(account.authenticated, true, 'the browser must receive the HttpOnly cookie from the initial response');
    }
    assert.equal((await pages[0].reload()).status(), 200);
    await pages[0].getByRole('heading', { name: 'Tab A' }).waitFor();
  }
});

test('first visit, reload after sign-in, cookie scope and sign-out', { timeout: 60000 }, async t => {
  for (const start of [upstreamOrigin + '/', origin + prefix]) {
    const proxied = start === origin + prefix;
    const context = await browser.newContext(); t.after(() => context.close());
    if (proxied) await context.addCookies([
      { name: 'fixture-decoding', value: 'slash', url: origin }, { name: 'platform_fixture', value: 'local', url: origin },
    ]);
    const page = await context.newPage();
    const from = requests.length, login = 'account/sign-in?next=%2Faccount%2Fhome#form';
    await page.goto(start + login, { waitUntil: 'commit' });
    await page.getByRole('button', { name: 'Sign in' }).waitFor();
    assert.equal(page.url(), start + login);
    assert.equal(await page.evaluate(() => !!navigator.serviceWorker.controller), proxied);
    assert.equal(requests.slice(from).filter(r => r.path === '/account/sign-in').length, 1);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.getByRole('heading', { name: 'Account' }).waitFor();
    assert.equal(page.url(), start + 'account/home');
    assert.equal((await page.reload()).status(), 200);
    assert.equal(await page.evaluate(() => document.cookie), 'theme=blue');
    const cookies = await page.evaluate(async () => {
      document.cookie = 'theme=dark; Path=/account';
      const paths = ['/account/a%2Fb/cookie-check', '/accounting/cookie-check'];
      return Promise.all(paths.map(path => fetch(path).then(r => r.json())));
    });
    assert.deepEqual(cookies, [{ authenticated: true, theme: true, platform: false },
      { authenticated: false, theme: false, platform: false }]);
    if (proxied) {
      const fresh = await browser.newContext({ storageState: { cookies: await context.cookies(), origins: [] } });
      t.after(() => fresh.close());
      const reopened = await fresh.newPage();
      await reopened.goto(start + 'account/home', { waitUntil: 'commit' });
      await reopened.getByRole('heading', { name: 'Account' }).waitFor();
      const mark = requests.length;
      await page.evaluate(() => new Promise((resolve, reject) => {
        const socket = new WebSocket('/account/socket');
        socket.onmessage = () => { socket.close(); resolve(); }; socket.onerror = reject;
      }));
      assert.equal(requests.slice(mark).find(r => r.path === '/account/socket')?.authenticated, true);
    }
    await page.getByRole('button', { name: 'Sign out' }).click();
    await page.getByRole('heading', { name: 'Signed out' }).waitFor();
    assert.equal((await page.reload()).status(), 401);
  }
});

test('root: React Router navigation without a basename', { skip: !process.env.COMPAT_FRAMEWORK_BUNDLE, timeout: 60000 }, async t => {
  const context = await browser.newContext(); t.after(() => context.close());
  const page = await context.newPage();
  page.on('pageerror', error => console.error('framework page:', error.message));
  await page.goto(origin + prefix, { waitUntil: 'commit' });
  const title = page.locator('[data-testid="page-title"]');
  const shown = async expected => {
    await page.waitForFunction(expected => document.querySelector('[data-testid="page-title"]')?.textContent === expected, expected, { timeout: 15000 });
    assert.equal(await title.textContent(), expected);
  };
  await shown('Home');
  assert.equal(page.url(), origin + prefix);
  await page.click('[data-testid="nav-users"]'); await shown('Users');
  await page.click('[data-testid="user-42"]'); await shown('User details');
  await page.goBack(); await shown('Users');
  await page.click('[data-testid="open-user"]');
  await shown('User details');
  assert.equal(page.url(), origin + prefix + 'users/42?tab=info#detail');
  await page.reload(); await shown('User details');
  assert.equal(await page.textContent('[data-testid="window-pathname"]'), '/users/42');
  await page.click('[data-testid="nav-settings"]'); await shown('Settings');
});

test('platform pages and resources keep their URLs as access changes', async t => {
  const context = await browser.newContext(); t.after(() => context.close());
  const app = await context.newPage(), other = await context.newPage();
  const url = origin + prefix + 'dir/page?view=a%2fb&item=1&item=2';
  const gate = value => context.addCookies([{ name: 'platform_fixture', value, httpOnly: true, url: origin }]);
  await gate('local');
  await app.goto(url, { waitUntil: 'commit' });
  await app.waitForFunction(() => !!window.rootApplication);
  const mark = requests.length;
  for (const [access, status] of [['login', 200], ['deny', 403]]) {
    await gate(access);
    const response = await other.goto(url);
    assert.equal(response.status(), status);
    assert.equal(other.url(), url);
    assert.deepEqual(await other.evaluate(async () => ({
      runtime: !!window.__proxyToolkitRuntime, script: window.loginScript,
      session: await fetch('/platform/session').then(r => r.text())
    })), { runtime: false, script: prefix + 'dir/page', session: 'platform' });
  }
  assert.equal(await app.evaluate(() => fetch('/probe').then(r => r.status)), 403);
  assert.equal(await other.evaluate(() => new Promise(resolve => {
    const frame = document.createElement('iframe');
    frame.onload = async () => resolve(await frame.contentWindow.fetch('/platform/session').then(r => r.text()));
    frame.srcdoc = '<p>Gateway</p>';
    document.body.append(frame);
  })), 'platform');
  assert.equal(await other.evaluate(() => new Promise(resolve => {
    const code = 'fetch(location.origin + "/platform/session").then(r => r.text()).then(text => postMessage(text))';
    const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
    const worker = new Worker(url);
    URL.revokeObjectURL(url);
    worker.onmessage = e => { worker.terminate(); resolve(e.data); };
    worker.onerror = () => resolve('error');
  })), 'platform');
  if (browser.browserType().name() === 'chromium') {
    await stopWorker(context, other);
    assert.equal(await other.evaluate(() => fetch('/platform/session').then(r => r.text())), 'platform');
    assert.equal(await app.evaluate(() => fetch('/probe').then(r => r.status)), 403);
  }
  await gate('redirect');
  await other.reload();
  assert.equal(new URL(other.url()).pathname, '/platform/login');
  assert.equal(await other.locator('#back').evaluate(a => a.href), url);
  assert.equal(requests.length, mark, 'expired platform access must prevent app requests');
  await gate('local');
  await Promise.all([other.waitForURL(url), other.click('#back')]);
  assert.equal(await other.evaluate(() => rootApplication.snapshot().path), '/dir/page');
  assert.equal(await app.evaluate(() => fetch('/probe').then(r => r.status)), 200);
});

test('root: public navigation preserves return URLs and scopes cookies to app paths', async t => {
  const context = await browser.newContext(); t.after(() => context.close());
  const control = await context.newPage();
  await control.goto(origin + '/gate/control');
  assert.equal((await configure(control, 'root')).ok, true);
  const page = await context.newPage();
  await page.goto(origin + prefix + 'account/sign-in?next=%2Faccount%2Fhome#form');
  assert.equal(page.url(), origin + prefix + 'account/sign-in?next=%2Faccount%2Fhome#form');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('heading', { name: 'Account' }).waitFor();
  assert.equal(page.url(), origin + prefix + 'account/home');
  const scoped = (await context.cookies()).filter(cookie => cookie.name.startsWith('session.__ptc.'));
  assert.equal(scoped.length, 1);
  assert.equal(scoped[0].path, prefix.slice(0, -1));
  const checks = await page.evaluate(async () => Promise.all(
    ['/account/cookie-check', '/accounting/cookie-check'].map(path => fetch(path).then(response => response.json()))));
  assert.deepEqual(checks.map(value => value.authenticated), [true, false]);
  assert.equal((await page.reload()).status(), 200);
});

test('root: error pages retain status and URL mapping while empty responses remain untouched', { timeout: 30000 }, async t => {
  const context = await browser.newContext(); t.after(() => context.close());
  const control = await context.newPage(); await control.goto(origin + '/gate/control');
  assert.equal((await configure(control, 'root')).ok, true);
  await control.close();
  for (const status of [401, 404, 500]) await t.test(`${status} HTML, relative assets, reload and back links`, async t => {
    const page = await context.newPage(); t.after(() => page.close());
    const logical = `/errors/${status}/page`;
    const response = await page.goto(origin + prefix + logical.slice(1) + '?from=start#section');
    assert.equal(response.status(), status);
    assert.equal(response.headers()['x-error-page'], String(status));
    const inspect = () => page.evaluate(() => ({ initialized: !!window.rootApplication,
      snapshot: window.rootApplication?.snapshot(), relative: window.errorRelativePath,
      color: getComputedStyle(document.getElementById('route')).color }));
    const first = await inspect();
    assert.equal(first.initialized, true, 'HTML error pages must initialize URL mapping');
    assert.equal(first.snapshot.path, logical);
    assert.equal(first.snapshot.href, origin + logical + '?from=start#section');
    assert.equal(first.relative, logical);
    assert.equal(first.color, 'rgb(12, 34, 56)');
    assert.equal((await page.reload()).status(), status);
    assert.equal((await inspect()).snapshot.path, logical);
    await Promise.all([page.waitForURL(origin + prefix + 'dir/page'), page.click('#error-back')]);
    assert.equal(await page.textContent('#route'), '/dir/page');
  });
  await t.test('JSON, binary data and HTML fetched as data keep their original bodies', async t => {
    const page = await context.newPage(); t.after(() => page.close());
    await page.goto(origin + prefix + 'dir/page');
    const values = await page.evaluate(async () => {
      const responses = await Promise.all(['/errors/data.json', '/errors/data.bin', '/errors/404/page'].map(url => fetch(url)));
      return Promise.all(responses.map(async response => ({ status: response.status,
        bytes: [...new Uint8Array(await response.arrayBuffer())] })));
    });
    assert.deepEqual(values, [
      { status: 422, bytes: [...Buffer.from('{"error":"invalid","path":"/unchanged"}')] },
      { status: 500, bytes: [0, 255, 1, 128, 13, 10] },
      { status: 404, bytes: [...Buffer.from(relativePageHTML())] },
    ]);
  });
  await t.test('204, 205 and 304 responses stay empty and 204 and 205 navigations keep the document', async t => {
    const page = await context.newPage(); t.after(() => page.close());
    await page.goto(origin + prefix + 'dir/page');
    const clean = await browser.newContext(); t.after(() => clean.close());
    const control = await clean.newPage();
    await control.goto(origin + '/gate/control');
    assert.equal(await control.evaluate(() => !!navigator.serviceWorker.controller), false);
    const native = await control.evaluate(async prefix => Promise.all([204, 205, 304].map(async status => {
      const response = await fetch(prefix + 'empty/' + status, { cache: 'no-store' });
      return { status: response.status, empty: response.body === null, text: await response.text() };
    })), prefix);
    const values = await page.evaluate(async () => Promise.all([204, 205, 304].map(async status => {
      const response = await fetch('/empty/' + status, { cache: 'no-store' });
      return { status: response.status, empty: response.body === null, text: await response.text() };
    })));
    // Chromium can expose an empty stream. Compare with a native request instead of assuming a null body.
    assert.deepEqual(values, native);
    assert.deepEqual(values.map(({ status, text }) => ({ status, text })), [204, 205, 304].map(status => ({ status, text: '' })));
    const token = await page.evaluate(() => rootApplication.token);
    for (const status of [204, 205]) {
      const start = requests.length;
      await assert.rejects(control.goto(origin + prefix + 'empty/' + status), /ERR_ABORTED|NS_BINDING_ABORTED/);
      assert.equal(control.url(), origin + '/gate/control');
      await assert.rejects(page.goto(origin + prefix + 'empty/' + status), /ERR_ABORTED|NS_BINDING_ABORTED/);
      assert.equal(page.url(), origin + prefix + 'dir/page');
      assert.equal(await page.evaluate(() => rootApplication.token), token);
      assert.deepEqual(requests.slice(start).filter(r => r.path === '/empty/' + status).map(r => r.method), ['GET', 'GET']);
    }
    const mark = requests.length;
    const download = control.waitForEvent('download');
    await control.evaluate(path => location.assign(path), origin + prefix + 'first-attachment');
    assert.equal((await download).suggestedFilename(), 'example.html');
    assert.equal(control.url(), origin + '/gate/control');
    assert.equal(requests.slice(mark).filter(r => r.path === '/first-attachment').length, 1);
    const json = await control.goto(origin + prefix + 'errors/data.json');
    assert.equal(json.status(), 422);
    assert.deepEqual(await json.json(), { error: 'invalid', path: '/unchanged' });
    assert.equal(await control.evaluate(() => !!navigator.serviceWorker.controller), false);
  });
});

test('root: encoding compensation applies only to transport URLs', { timeout: 30000 }, async t => {
  for (const slashExtraDecoding of [false, true]) await t.test(`resource with decodeDepth=1, slashExtra=${slashExtraDecoding}`, async t => {
    const context = await browser.newContext(); t.after(() => context.close());
    await context.addCookies([{ name: 'fixture-decoding', value: slashExtraDecoding ? 'slash' : 'once', url: origin }]);
    const control = await context.newPage(); await control.goto(origin + '/gate/control');
    assert.equal((await configure(control, 'root', { decodeDepth: 1, slashExtraDecoding })).ok, true);
    const page = await context.newPage(); await page.goto(origin + prefix + 'dir/page');
    for (const segment of ['a%2Fb', 'a%20b']) {
      for (const query of ['?q=%2f&x=1&x=2', '?']) {
        const logical = `/encoded/${segment}/data${query}`;
        const result = await page.evaluate(input => rootApplication.request(input), logical);
        assert.deepEqual(result, { request: origin + logical, response: origin + logical, value: { url: logical } });
      }
      const start = requests.length;
      const result = await page.evaluate(input => rootApplication.module(input), `/encoded/${segment}/main.mjs`);
      assert.deepEqual(result, { value: 42, url: origin + `/encoded/${segment}/main.mjs` });
      assert.deepEqual(requests.slice(start).filter(r => /\/(?:main|dep)\.mjs$/.test(r.path)).map(r => r.url), [
        `/encoded/${segment}/main.mjs`, `/encoded/${segment}/dep.mjs`
      ]);
    }
  });
  await t.test('encoded subpath navigation preserves URLs, bodies and relative resources for 302 GET and 307 POST', async t => {
    const context = await browser.newContext(); t.after(() => context.close());
    await context.addCookies([{ name: 'fixture-decoding', value: 'once', url: origin }]);
    const control = await context.newPage(); await control.goto(origin + '/gate/control');
    assert.equal((await configure(control, 'root', { decodeDepth: 1 })).ok, true);
    const page = await context.newPage();
    for (const segment of ['a%20b', 'a%2Fb']) {
      const logical = `/encoded/${segment}/page`;
      assert.equal((await page.goto(origin + prefix + logical.slice(1))).status(), 200);
      for (const status of [302, 307]) {
        const start = requests.length;
        const target = logical + '?arrived=' + status;
        await Promise.all([
          page.waitForURL(origin + prefix + target.slice(1)),
          page.evaluate(({ url, post }) => rootApplication.navigate(url, post), {
            url: `/encoded/${segment}/redirect?status=${status}`, post: status === 307
          }),
        ]);
        const result = await page.evaluate(() => ({ path: rootApplication.snapshot().path,
          href: rootApplication.snapshot().href, relative: errorRelativePath,
          color: getComputedStyle(document.getElementById('route')).color }));
        assert.deepEqual(result, { path: logical, href: origin + target, relative: logical, color: 'rgb(12, 34, 56)' });
        const navigations = requests.slice(start).filter(r => /\/(?:redirect|page)$/.test(r.path));
        assert.deepEqual(navigations.map(({ url, method, body }) => ({ url, method, body })), [
          { url: `/encoded/${segment}/redirect?status=${status}`, method: status === 307 ? 'POST' : 'GET', body: status === 307 ? 'operation=save' : '' },
          { url: target, method: status === 307 ? 'POST' : 'GET', body: status === 307 ? 'operation=save' : '' },
        ]);
      }
    }
  });
});
test('root: method overrides preserve native redirect behavior', { timeout: 45000 }, async t => {
  const direct = await browser.newPage(); t.after(() => direct.close());
  await direct.goto(upstreamOrigin + '/dir/page');
  const context = await browser.newContext(); t.after(() => context.close());
  await context.addCookies([{ name: 'fixture-methods', value: 'limited', url: origin },
    { name: 'fixture-decoding', value: 'slash', url: origin }]);
  const page = await context.newPage(); await page.goto(origin + '/gate/control');
  assert.equal((await configure(page, 'root', { decodeDepth: 1, slashExtraDecoding: true })).ok, true);
  await page.goto(origin + prefix + 'dir/page');
  const external = upstreamOrigin.replace('localhost', '127.0.0.1') + '/external/data?x=%2f';
  const same = './data?x=%2f&x=2', chain = '/redirect/status?status=303';
  const loop = './redirect?status=302&to=%23again'; // The fragment points to the same resource.
  const signedBody = JSON.stringify({ url: '/encoded/a%2Fb/data?x=%2f&x=2' });
  for (const [status, method, to, redirect = 'follow', sri = ''] of [
    ...[301, 302, 303, 307, 308].map(status => [status, status === 302 ? 'DELETE' : 'PUT', status === 308 ? chain : same]),
    [307, 'PUT', same, 'manual'], [307, 'PUT', same, 'error'],
    [302, 'PUT', external + '&cors'], [303, 'DELETE', external + '&cors'], [307, 'PUT', external],
    [303, 'PUT', loop], [307, 'PUT', same, 'follow', 'valid'], [307, 'PUT', same, 'follow', 'invalid'],
  ]) await t.test(`${method} ${status} ${redirect} ${to} ${sri}`.trimEnd(), async () => {
    const integrity = sri && 'sha256-' + createHash('sha256').update(sri === 'valid' ? signedBody : 'wrong body').digest('base64');
    const privateRedirect = status === 302 && to.startsWith('http');
    const source = '/encoded/a%2Fb/redirect?status=' + status + '&to=' + encodeURIComponent(to) + (privateRedirect ? '&private' : '');
    async function observe(tab, base) {
      const mark = requests.length;
      const response = await tab.evaluate(async ({ source, method, redirect, integrity }) => {
        try {
          const r = await fetch(source, { method, redirect, integrity, body: '{"n":1}', headers: { 'Content-Type': 'application/json', Authorization: 'Test fixture' },
            signal: AbortSignal.timeout(4000) });
          return { type: r.type, url: r.url, redirected: r.redirected, status: r.status, text: await r.text() };
        } catch (error) { return { error: error.name }; }
      }, { source, method, redirect, integrity });
      if (response.url?.startsWith(base + '/')) response.url = response.url.slice(base.length);
      // Browsers may cache CORS preflights. Compare upstream requests, retries and body headers after a 303.
      const hops = requests.slice(mark).filter(r => r.method !== 'OPTIONS' && /\/(?:redirect|status|data|echo)$/.test(r.path))
        .map(({ url, method, body, contentType, authorization, relay, path, referrer }) => ({ url, method, body, contentType, authorization, relay,
          ...(privateRedirect && path === '/external/data' ? { referrer } : {}) }));
      return { response, hops };
    }
    const native = await observe(direct, upstreamOrigin);
    const follows = redirect === 'follow' && (!to.startsWith('http') || to.endsWith('&cors'));
    assert.equal(native.hops.length, !follows ? 1 : to === loop ? 21 : to === chain ? 3 : 2);
    if (follows) {
      if (to === loop || sri === 'invalid') assert.equal(native.response.error, 'TypeError');
      else assert.equal(native.response.status, 200);
      assert.equal(native.hops[1].method, status === 303 ? 'GET' : method);
    }
    assert.deepEqual(await observe(page, origin), native);
  });
  await t.test('PUT redirects at the default endpoint work without path encoding', async () => {
    await page.goto(origin + '/gate/control');
    assert.equal((await configure(page, 'root')).ok, true);
    await page.goto(origin + prefix + 'dir/page');
    const result = await page.evaluate(() => fetch('/redirect/status?status=307', { method: 'PUT', body: 'saved' }).then(r => r.json()));
    assert.deepEqual(result, { method: 'PUT', body: 'saved' });
  });
});

test('root: encoded redirects preserve browser behavior', { timeout: 45000 }, async t => {
  for (const slashExtraDecoding of [false, true]) {
    const context = await browser.newContext(); t.after(() => context.close());
    await context.addCookies([{ name: 'fixture-decoding', value: slashExtraDecoding ? 'slash' : 'once', url: origin }]);
    const control = await context.newPage(); await control.goto(origin + '/gate/control');
    assert.equal((await configure(control, 'root', { decodeDepth: 1, slashExtraDecoding })).ok, true);
    const page = await context.newPage(); await page.goto(origin + prefix + 'dir/page');
    await t.test(`fetch redirects preserve the final URL, redirected flag and POST method, slashExtra=${slashExtraDecoding}`, async () => {
      for (const segment of ['a%2Fb', 'a%20b']) {
        const target = `/encoded/${segment}/data?q=%2f&x=1&x=2`;
        const source = `/encoded/${segment}/redirect?status=307&to=` + encodeURIComponent('./data?q=%2f&x=1&x=2');
        const start = requests.length;
        const result = await page.evaluate(async input => {
          const response = await fetch(input, { method: 'POST', body: 'operation=save' });
          return { url: response.url, redirected: response.redirected, status: response.status, text: await response.text() };
        }, source);
        assert.deepEqual(result, { url: origin + target, redirected: true, status: 200, text: JSON.stringify({ url: target }) });
        assert.deepEqual(requests.slice(start).map(({ url, method, body }) => ({ url, method, body })), [
          { url: source, method: 'POST', body: 'operation=save' },
          { url: target, method: 'POST', body: 'operation=save' },
        ]);
      }
      const target = '/encoded/a%2Fb/data?';
      const result = await page.evaluate(async input => {
        const response = await fetch(input);
        return { url: response.url, redirected: response.redirected, status: response.status, text: await response.text() };
      }, '/redirect/reference?to=' + encodeURIComponent(target));
      assert.deepEqual(result, { url: origin + target, redirected: true, status: 200, text: JSON.stringify({ url: target }) });
    });
    if (slashExtraDecoding) await t.test('unwrap only the transport layer when the app query looks like a proxy context', async () => {
      for (const extra of [{}, { unknown: true }]) {
        const inner = Buffer.from(JSON.stringify({ v: 1, scope: prefix, entry: prefix.slice(0, -1),
          uri: '/wrong', depth: 1, slash: true, navigate: false, ...extra })).toString('base64url');
        const logical = '/encoded/a%2Fb/data?__pt_root=' + inner;
        const result = await page.evaluate(input => rootApplication.request(input), logical);
        assert.deepEqual(result, { request: origin + logical, response: origin + logical, value: { url: logical } });
      }
    });
    await t.test(`redirected modules resolve dependencies from the final app URL, slashExtra=${slashExtraDecoding}`, async () => {
      for (const segment of ['a%2Fb', 'a%20b']) {
        const start = requests.length;
        const result = await page.evaluate(input => rootApplication.module(input),
          `/encoded/${segment}/redirect?status=302&to=` + encodeURIComponent('./main.mjs'));
        assert.deepEqual(result, { value: 42, url: origin + `/encoded/${segment}/main.mjs` });
        assert.deepEqual(requests.slice(start).filter(r => /\/(?:main|dep)\.mjs$/.test(r.path)).map(r => r.url), [
          `/encoded/${segment}/main.mjs`, `/encoded/${segment}/dep.mjs`
        ]);
      }
    });
    if (slashExtraDecoding) await t.test('classic script and CSS redirects preserve no-cors mode and resolve relative assets', async () => {
      const start = requests.length;
      const [, result] = await Promise.all([
        page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/pixel.svg'), { timeout: 5000 }),
        page.evaluate(async () => {
          const probe = document.createElement('div'); probe.id = 'probe'; document.body.append(probe);
          const script = document.createElement('script');
          script.src = '/encoded/a%2Fb/redirect?status=302&to=relative.js';
          const link = document.createElement('link'); link.rel = 'stylesheet';
          link.href = '/encoded/a%2Fb/redirect?status=302&to=main.css';
          await Promise.all([script, link].map(element => new Promise((resolve, reject) => {
            element.onload = resolve; element.onerror = () => reject(new Error('resource failed'));
            document.head.append(element);
          })));
          return { path: window.errorRelativePath, color: getComputedStyle(probe).color };
        })
      ]);
      assert.deepEqual(result, { path: '/dir/page', color: 'rgb(11, 22, 33)' });
      const resources = requests.slice(start).filter(r => /\/(?:relative\.js|main\.css|nested\.css|pixel\.svg)$/.test(r.path));
      assert.deepEqual(resources.map(r => r.url).sort(), ['relative.js', 'main.css', 'nested.css', 'pixel.svg']
        .map(name => '/encoded/a%2Fb/' + name).sort());
      assert.ok(resources.every(r => r.mode === 'no-cors'));
    });
    if (slashExtraDecoding) await t.test('XHR responseURL and manual and error redirect modes match native behavior', async () => {
      const target = '/encoded/a%2Fb/data?x=%2f';
      const source = '/encoded/a%2Fb/redirect?status=302&to=' + encodeURIComponent('./data?x=%2f');
      const result = await page.evaluate(input => new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest(); xhr.open('GET', input);
        xhr.onload = () => resolve({ url: xhr.responseURL, status: xhr.status, text: xhr.responseText });
        xhr.onerror = () => reject(new Error('XHR failed')); xhr.send();
      }), source);
      assert.deepEqual(result, { url: origin + target, status: 200, text: JSON.stringify({ url: target }) });
      for (const redirect of ['manual', 'error']) {
        const start = requests.length;
        const result = await page.evaluate(async ({ source, redirect }) => {
          try {
            const response = await fetch(source, { redirect });
            return { type: response.type, status: response.status, url: response.url, redirected: response.redirected };
          } catch (error) { return { error: error.name }; }
        }, { source, redirect });
        assert.deepEqual(result, redirect === 'manual'
          ? { type: 'opaqueredirect', status: 0, url: origin + source, redirected: false } : { error: 'TypeError' });
        assert.deepEqual(requests.slice(start).map(r => r.url), [source]);
      }
    });
    if (slashExtraDecoding) await t.test('cross-origin redirects preserve CORS and opaque responses without exposing proxy metadata', async () => {
      const externalOrigin = upstreamOrigin.replace('localhost', '127.0.0.1');
      for (const [mode, cors] of [['cors', true], ['cors', false], ['no-cors', false]]) {
        const target = '/external/data?q=%2f&x=1&x=2' + (cors ? '&cors=1' : '');
        const source = '/encoded/a%2Fb/redirect?status=302&to=' + encodeURIComponent(externalOrigin + target);
        const start = requests.length;
        const result = await page.evaluate(async ({ source, mode }) => {
          try {
            const response = await fetch(source, { mode, referrerPolicy: 'unsafe-url' });
            return { type: response.type, status: response.status, url: response.url, text: await response.text() };
          } catch (error) { return { error: error.name }; }
        }, { source, mode });
        const expected = cors ? { type: 'cors', status: 200, url: externalOrigin + target, text: JSON.stringify({ url: target }) }
          : mode === 'cors' ? { error: 'TypeError' } : { type: 'opaque', status: 0, url: '', text: '' };
        assert.deepEqual(result, expected);
        const external = requests.slice(start).filter(r => r.path === '/external/data');
        assert.equal(external.length, 1);
        assert.equal(external[0].url, target);
        assert.equal(external[0].mode, mode);
        assert.ok(!external[0].referrer?.includes('__pt_root'));
      }
    });
    if (slashExtraDecoding) await t.test('encoded slash navigation preserves URLs, fragments and relative assets for 302 GET and 307 POST', async () => {
      for (const status of [302, 307]) {
        await page.goto(origin + prefix + 'dir/page');
        const source = '/encoded/a%2Fb/redirect?status=' + status + '&to=' + encodeURIComponent('./page?q=%2f&x=1&x=2#section');
        const target = '/encoded/a%2Fb/page?q=%2f&x=1&x=2';
        const start = requests.length;
        await Promise.all([
          page.waitForURL(origin + prefix + target.slice(1) + '#section', { timeout: 5000 }),
          page.evaluate(({ source, post }) => rootApplication.navigate(source, post), { source, post: status === 307 }),
        ]);
        assert.deepEqual(await page.evaluate(() => ({ path: rootApplication.snapshot().path,
          href: rootApplication.snapshot().href, relative: errorRelativePath,
          color: getComputedStyle(document.getElementById('route')).color })), {
          path: '/encoded/a%2Fb/page', href: origin + target + '#section',
          relative: '/encoded/a%2Fb/page', color: 'rgb(12, 34, 56)'
        });
        const navigations = requests.slice(start).filter(r => /\/(?:redirect|page)$/.test(r.path));
        assert.deepEqual(navigations.map(({ url, method, body }) => ({ url, method, body })), [
          { url: source, method: status === 307 ? 'POST' : 'GET', body: status === 307 ? 'operation=save' : '' },
          { url: target, method: status === 307 ? 'POST' : 'GET', body: status === 307 ? 'operation=save' : '' },
        ]);
      }
    });
  }
});
after(async () => {
  for (const ws of sockets.clients) ws.terminate();
  sockets.close();
  if (browser) await browser.close();
  for (const socket of upgradedSockets) socket.destroy(); // closeAllConnections skips upgraded sockets.
  await close(server);
  await close(upstream);
  if (proxy && proxy.exitCode === null) {
    const exited = new Promise(resolve => proxy.once('exit', resolve));
    proxy.kill(); await exited;
  }
});

async function configure(page, strategy, configuration = {}) {
  return page.evaluate(async ({ prefix, strategy, configuration }) => {
    let registration = await navigator.serviceWorker.getRegistration(location.origin + prefix);
    if (!registration) registration = await navigator.serviceWorker.register('/gate/unified_service_worker.js', { scope: prefix });
    if (!registration.active) await new Promise((resolve, reject) => {
      const worker = registration.installing || registration.waiting;
      const changed = () => {
        if (worker.state === 'activated') resolve();
        if (worker.state === 'redundant') reject(new Error('SW activation failed'));
      };
      worker.addEventListener('statechange', changed);
      changed();
    });
    return new Promise((resolve, reject) => {
      const channel = new MessageChannel();
      const timer = setTimeout(() => reject(new Error('CONFIGURE timeout')), 5000);
      channel.port1.onmessage = event => { clearTimeout(timer); resolve(event.data); };
      registration.active.postMessage({ type: 'CONFIGURE', data: {
        strategy, decodeDepth: 0, slashExtraDecoding: false, wsFallback: false,
        builtin: true, ...configuration
      } }, [channel.port2]);
    });
  }, { prefix, strategy, configuration });
}

async function stopWorker(context, page) {
  const cdp = await context.newCDPSession(page);
  const versions = new Map();
  cdp.on('ServiceWorker.workerVersionUpdated', ({ versions: updates }) => {
    for (const version of updates) versions.set(version.versionId, version);
  });
  await cdp.send('ServiceWorker.enable');
  for (let i = 0; i < 100; i++) {
    const active = [...versions.values()].find(v => v.status === 'activated' && v.runningStatus === 'running');
    if (active) {
      await cdp.send('ServiceWorker.stopWorker', { versionId: active.versionId });
      for (let j = 0; j < 100 && versions.get(active.versionId).runningStatus !== 'stopped'; j++) await pause(20);
      assert.equal(versions.get(active.versionId).runningStatus, 'stopped');
      await cdp.detach();
      return;
    }
    await pause(20);
  }
  throw new Error('No running SW found');
}

for (const strategy of ['subpath', 'tunnel']) test(strategy, { timeout: 30000 }, async t => {
  const context = await browser.newContext();
  t.after(() => context.close());
  if (strategy === 'tunnel') await context.addCookies([{ name: 'fixture-methods', value: 'limited', url: origin }]);
  const control = await context.newPage();
  await control.goto(origin + '/gate/control');
  assert.equal((await configure(control, strategy)).ok, true);
  const page = await context.newPage();
  await page.goto(origin + prefix + 'page');
  await control.close(); // A cold start must work without the manager.

  await t.test('concurrent requests to one URL each get their own response without extra requests', async () => {
    const start = requests.length;
    const values = await page.evaluate(() => Promise.all(['A', 'B'].map(body => fetch('/echo', {
      method: 'POST', body, headers: { 'x-test': body }
    }).then(response => response.json()))));
    assert.deepEqual(values, [{ body: 'A', tag: 'A' }, { body: 'B', tag: 'B' }]);
    assert.equal(requests.slice(start).filter(r => r.path === '/echo').length, 2);
  });

  for (const redirected of [false, true]) await t.test(`relative module and CSS resources, redirect=${redirected}`, async () => {
    const start = requests.length;
    const directory = redirected ? '/redirect/' : '/ordinary/';
    const expectedDirectory = redirected ? '/final/' : '/ordinary/';
    const expectedBase = origin + (redirected || strategy === 'subpath' ? prefix.slice(0, -1) : '') + expectedDirectory;
    const module = await page.evaluate(directory => import(directory + 'main.mjs').then(m => m.result), directory);
    assert.equal(module.value, 42);
    assert.equal(module.url, expectedBase + 'main.mjs');
    const style = await page.evaluate(async directory => {
      document.querySelectorAll('link').forEach(link => link.remove());
      const link = document.createElement('link');
      link.rel = 'stylesheet'; link.href = directory + 'main.css';
      await new Promise((resolve, reject) => {
        link.onload = resolve; link.onerror = () => reject(new Error('stylesheet failed'));
        document.head.appendChild(link);
      });
      const style = getComputedStyle(document.getElementById('probe'));
      return { color: style.color, background: style.backgroundImage };
    }, directory);
    assert.equal(style.color, 'rgb(11, 22, 33)');
    assert.ok(style.background.includes(expectedBase + 'pixel.svg'));
    for (const resource of ['dep.mjs', 'nested.css']) {
      assert.ok(requests.slice(start).some(r => r.path === expectedDirectory + resource));
      assert.ok(!requests.slice(start).some(r => r.path === '/redirect/' + resource));
    }
  });

  await t.test('redirect modes follow, manual and error match browser behavior', async () => {
    for (const policy of ['follow', 'manual', 'error']) {
      const value = await page.evaluate(async policy => {
        try {
          const response = await fetch('/redirect/data', { redirect: policy });
          return { status: response.status, type: response.type, url: response.url, redirected: response.redirected };
        } catch { return { failed: true }; }
      }, policy);
      if (policy === 'follow') {
        assert.equal(value.status, 200); assert.equal(value.redirected, true);
        assert.equal(value.url, origin + prefix + 'final/data');
      } else if (policy === 'manual') assert.equal(value.type, 'opaqueredirect');
      else assert.equal(value.failed, true);
    }
  });

  await t.test('301, 302, 303, 307 and 308 redirects follow native method and body rules', async () => {
    for (const status of [301, 302, 303, 307, 308]) for (const method of ['GET', 'POST']) {
      const start = requests.length;
      const value = await page.evaluate(async ({ status, method }) => {
        const response = await fetch('/redirect/status?status=' + status, {
          method, body: method === 'POST' ? 'operation' : undefined,
        });
        return { url: response.url, value: await response.json() };
      }, { status, method });
      const preserved = method === 'POST' && [307, 308].includes(status);
      assert.deepEqual(value.value, { method: preserved ? 'POST' : 'GET', body: preserved ? 'operation' : '' });
      assert.equal(value.url, origin + prefix + 'final/echo?status=' + status);
      assert.equal(requests.slice(start).filter(r => r.path === '/redirect/status').length, 1);
      assert.equal(requests.slice(start).filter(r => r.path === '/final/echo').length, 1);
    }
  });

  await t.test('307 preserves the PUT method and body', async () => {
    const value = await page.evaluate(() => fetch('/redirect/status?status=307', {
      method: 'PUT', body: 'replacement',
    }).then(response => response.json()));
    assert.deepEqual(value, { method: 'PUT', body: 'replacement' });
  });

  await t.test('root-relative, relative, same-origin and query-only redirects', async () => {
    for (const [location, expected] of [
      ['/final/data?x=1', 'final/data?x=1'],
      ['../final/data?x=2', 'final/data?x=2'],
      [upstreamOrigin + '/final/data?x=3', 'final/data?x=3'],
      ['/final/a%2Fb?x=%2f&empty=', 'final/a%2Fb?x=%2f&empty='],
      ['/%2e%2E/final/data', 'final/data'],
      ['%2e./final/data', 'final/data'],
      ['?done=1', 'redirect/reference?done=1'],
      ['?', 'redirect/reference?'],
    ]) {
      const value = await page.evaluate(async location => {
        const response = await fetch('/redirect/reference?to=' + encodeURIComponent(location));
        return { url: response.url, value: await response.json() };
      }, location);
      assert.equal(value.url, origin + prefix + expected);
      assert.equal(value.value.ok, true);
    }
  });

  await t.test('navigation redirects update the URL, fragment and base for relative resources', async () => {
    try {
      for (const empty of [false, true]) {
        const response = await page.goto(origin + prefix + 'redirect/page' + (empty ? '?empty=1#old' : ''));
        assert.equal(response.status(), 200);
        assert.equal(page.url(), origin + prefix + 'final/page' + (empty ? '#' : '?view=1#section'));
        assert.equal(await page.evaluate(() => window.navigationAssetLoaded), true);
        assert.equal(await page.evaluate(() => getComputedStyle(document.getElementById('probe')).color), 'rgb(11, 22, 33)');
      }
    } finally { await page.goto(origin + prefix + 'page'); }
  });

  await t.test('stream failure after headers does not retry the request', async () => {
    const start = requests.length;
    const value = await page.evaluate(async () => {
      const response = await fetch('/stream-error', { method: 'POST', body: 'once' });
      try { await response.text(); return { failed: false }; }
      catch { return { status: response.status, failed: true }; }
    });
    assert.deepEqual(value, { status: 200, failed: true });
    assert.equal(requests.slice(start).filter(r => r.path === '/stream-error').length, 1);
  });

  await t.test('the first request, reload and navigation scripts recover after a worker restart', async () => {
    await stopWorker(context, page);
    const first = await page.evaluate(() => fetch('/echo', { method: 'POST', body: 'cold' }).then(r => r.json()));
    assert.equal(first.body, 'cold');
    await stopWorker(context, page);
    await page.reload();
    const pathname = await page.evaluate(() => {
      history.pushState({}, '', '/after-restart');
      return location.pathname;
    });
    assert.equal(pathname, prefix + 'after-restart');
  });

  await t.test('HTML with implicit html and head elements keeps standards mode and navigation', async () => {
    await page.goto(origin + prefix + 'worker/page');
    assert.deepEqual(await page.evaluate(() => {
      history.pushState(null, '', '/implicit');
      return [document.title, document.compatMode, location.pathname];
    }), ['Workers', 'CSS1Compat', prefix + 'implicit']);
  });

  await t.test('reapplying settings skips reload and re-registering starts with a clean configuration', async () => {
    await page.evaluate(() => { window.keepAcrossConfiguration = true; });
    assert.equal((await configure(page, strategy)).ok, true);
    await pause(100);
    assert.equal(await page.evaluate(() => window.keepAcrossConfiguration), true);
    const manager = await context.newPage();
    await manager.goto(origin + '/gate/control');
    assert.equal((await configure(manager, 'none')).ok, true);
    await page.close();
    const result = await manager.evaluate(async prefix => {
      const registration = await navigator.serviceWorker.register('/gate/unified_service_worker.js', { scope: prefix });
      while (!registration.active) await new Promise(resolve => setTimeout(resolve, 20));
      return new Promise(resolve => {
        const channel = new MessageChannel(); channel.port1.onmessage = event => resolve(event.data);
        registration.active.postMessage({ type: 'GET_CONFIG' }, [channel.port2]);
      });
    }, prefix);
    assert.equal(result.strategy, 'none');
  });
});
