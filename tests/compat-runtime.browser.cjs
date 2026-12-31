// Check page APIs and DOM behavior in isolation.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { chromium } = require('playwright');

const { toolkit, serveCompat } = require('./compat.cjs');
const prefix = '/gate/proxy/3000/';
let browser, server, origin;
const requests = [];
const pageHTML = '<!doctype html><html><head><title>runtime</title></head><body><a id="link" href="/next">next</a><form id="form" action="/submit" method="post"><input name="value" value="A"><button id="submitter" name="button" value="B" formaction="/alternate">save</button></form></body></html>';
const baseTimingHTML = `<!doctype html><html><head>
  <script>window.loads=[]; window.readers=[name => import(name)];</script>
  <script src="asset.js?before-base"></script>
  <base href="/before/">
  <script>readers.push(name => import(name));</script>
  <script src="./asset.js?before-change"></script>
  <script>
    const pending = document.createElement('script');
    pending.src = 'asset.js?detached';
    document.querySelector('base').href = '/after/deep/';
    document.head.append(pending);
  </script>
  <script src="asset.js?after-change"></script>
  <script>readers.push(name => import(name));</script>
  <script>
    document.querySelector('base').remove();
    history.replaceState(null, '', '/moved/page');
  </script>
  <script src="asset.js?after-history"></script>
  <script>readers.push(name => import(name));</script>
  </head><body>base timing</body></html>`;
const blockedHTML = (base, dynamic) => `<!doctype html><base href="${dynamic ? '/declared/' : base}">
  ${dynamic ? `<script>document.querySelector('base').href = '${base}'</script>` : ''}
  <link rel="stylesheet" href="/hold.css">
  <script id="blocked">
    async function loadPaths(name, same) {
      const mod = await import(name);
      return [(await import('../leaf.mjs')).path, (await import('../../../leaf.mjs')).path,
        mod.path, mod === await import(same), mod !== await import('/3000/runtime/leaf.mjs')];
    }
  </script>`;

before(async () => {
  server = http.createServer(async (req, res) => {
    if (req.url.startsWith('/gate/compat/')) return serveCompat(new URL(req.url, origin).pathname, res);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ url: req.url, method: req.method, body: Buffer.concat(chunks).toString() });
    const proxied = req.url.startsWith(prefix);
    const logical = new URL(proxied ? '/' + req.url.slice(prefix.length) : req.url, origin);
    if (logical.pathname.endsWith('/leaf.mjs')) {
      res.setHeader('content-type', 'application/javascript');
      return res.end(`export const path = ${JSON.stringify(logical.pathname)};`);
    }
    if (logical.pathname.endsWith('/asset.js')) {
      res.setHeader('content-type', 'application/javascript');
      return res.end(`window.loads.push(${JSON.stringify(logical.pathname + logical.search)});`);
    }
    if (logical.pathname.endsWith('/pixel.svg')) {
      res.setHeader('content-type', 'image/svg+xml');
      return res.end('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>');
    }
    if (!proxied && logical.pathname !== '/timing/page') { res.writeHead(404); return res.end('outside proxy'); }
    if (req.url.includes('/echo')) {
      res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ path: req.url }));
    }
    const config = JSON.stringify({ scope: origin + prefix, runtimeModuleURL: origin + '/gate/compat/runtime.mjs' }).replaceAll('"', '&quot;');
    const bootstrap = `<script data-pt-internal>window.__nativeAPI={query:document.querySelector,fetch:window.fetch,open:window.open};</script><script src="/gate/compat/compiler.js" data-pt-internal></script><script src="/gate/compat/runtime.js" data-pt-internal data-config="${config}"></script>`;
    const html = logical.pathname !== '/timing/page' ? pageHTML : logical.searchParams.has('blocked')
      ? blockedHTML(logical.searchParams.has('shallow') ? '/' : '/prepared/deep/', logical.searchParams.has('dynamic')) : baseTimingHTML;
    res.setHeader('content-type', 'text/html');
    res.end(proxied ? toolkit.rewriteHTML(html, { url: logical.href, scope: origin + prefix, bootstrap,
      runtimeModuleURL: origin + '/gate/compat/runtime.mjs' }) : html);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE_PATH || undefined, headless: true });
});
after(async () => {
  if (browser) await browser.close();
  if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});

async function pageFor(t) {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.goto(origin + prefix + 'dir/page');
  await page.waitForFunction(() => !!window.__proxyToolkitRuntime);
  return page;
}

test('parser-created and dynamically inserted scripts capture the base URL at preparation', async t => {
  const results = [];
  for (const proxied of [false, true]) {
    const page = await browser.newPage();
    t.after(() => page.close());
    const start = requests.length;
    await page.goto(origin + (proxied ? prefix : '/') + 'timing/page');
    results.push(await page.evaluate(() => ({ loads: window.loads.slice().sort(), base: document.baseURI })));
    if (proxied) {
      const scripts = requests.slice(start).filter(request => new URL(request.url, origin).pathname.endsWith('/asset.js'));
      assert.ok(scripts.length >= 5);
      assert.ok(scripts.every(request => request.url.startsWith(prefix)), 'script requests must stay inside the proxy prefix');
    }
  }
  assert.deepEqual(results[0], {
    loads: ['/timing/asset.js?before-base', '/before/asset.js?before-change', '/after/deep/asset.js?detached',
      '/after/deep/asset.js?after-change', '/moved/asset.js?after-history'].sort(), base: origin + '/moved/page',
  });
  assert.deepEqual(results[1], results[0]);
});

test('delayed imports retain their script directories and distinct module identities', async t => {
  for (const proxied of [false, true]) {
    const page = await browser.newPage();
    t.after(() => page.close());
    await page.goto(origin + (proxied ? prefix : '/') + 'timing/page');
    const result = await page.evaluate(async () => {
      const modules = await Promise.all(readers.map(load => load('./leaf.mjs')));
      const parents = await Promise.all(readers.map(load => load('../leaf.mjs')));
      const root = parents[0];
      const nested = await readers[0]('../../3000/leaf.mjs');
      return { paths: modules.map(m => m.path), parents: parents.map(m => m.path), nested: nested.path,
        shared: root === await readers[1]('/leaf.mjs') && root === parents[3], distinct: root !== nested };
    });
    assert.deepEqual(result, {
      paths: ['/timing/leaf.mjs', '/before/leaf.mjs', '/after/deep/leaf.mjs', '/moved/leaf.mjs'],
      parents: ['/leaf.mjs', '/leaf.mjs', '/after/leaf.mjs', '/leaf.mjs'],
      nested: '/3000/leaf.mjs', shared: true, distinct: true,
    });
  }
});

for (const [query, changed, parent] of [['?blocked', '/', '/prepared/'], ['?blocked&shallow', '/changed/deep/', '/']]) {
test('changing the base to ' + changed + ' while CSS blocks the script preserves the original import base', async t => {
  for (const dynamic of ['', '&dynamic']) for (const proxied of [false, true]) {
    const page = await browser.newPage();
    t.after(() => page.close());
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    await page.route('**/hold.css', async route => {
      await pending;
      await route.fulfill({ contentType: 'text/css', body: '' });
    });
    try {
      await page.goto(origin + (proxied ? prefix : '/') + 'timing/page' + query + dynamic, { waitUntil: 'commit' });
      await page.locator('#blocked').waitFor({ state: 'attached', timeout: 5000 });
      await page.evaluate(value => { document.querySelector('base').href = value; }, changed);
    } finally { release(); }
    await page.waitForLoadState('load');
    const expected = parent + 'runtime/leaf.mjs';
    const result = await page.evaluate(target => loadPaths('../runtime/leaf.mjs', target), expected);
    assert.deepEqual(result, [parent + 'leaf.mjs', '/leaf.mjs', expected, true, true]);
  }
});
}

test('a base change updates image URLs without replacing loaded resources', async t => {
  const results = [];
  for (const proxied of [false, true]) {
    const page = await browser.newPage();
    t.after(() => page.close());
    await page.goto(origin + (proxied ? prefix : '/') + 'timing/page');
    const result = await page.evaluate(async () => {
      const base = document.createElement('base'); base.href = '/before/'; document.head.append(base);
      const img = document.createElement('img');
      const loaded = new Promise((resolve, reject) => { img.onload = resolve; img.onerror = reject; });
      img.src = './pixel.svg'; document.body.append(img); await loaded;
      const before = img.currentSrc;
      base.href = '/after/';
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return { before, after: img.currentSrc, reflected: img.src, raw: img.getAttribute('src') };
    });
    assert.equal(result.before, origin + '/before/pixel.svg');
    assert.equal(result.after, result.before);
    results.push({ reflected: result.reflected, raw: result.raw });
  }
  assert.deepEqual(results[0], { reflected: origin + '/after/pixel.svg', raw: './pixel.svg' });
  assert.deepEqual(results[1], results[0]);
});

test('Location, Request, Response and modules expose the same app URLs', async t => {
  const page = await pageFor(t);
  const result = await page.evaluate(async () => {
    const runtime = window.__proxyToolkitRuntime;
    const request = new Request('../../echo');
    const response = await fetch(request.clone());
    const meta = { url: location.origin + '/gate/proxy/3000/module/main.js', resolve: value => new URL(value, location.href).href };
    const view = runtime.moduleMeta(meta, location.origin + '/module/main.js');
    return { pathname: runtime.location.pathname, href: runtime.document.baseURI,
      aliases: runtime.window === window && runtime.document === document && runtime.wrap(window).location === runtime.location,
      functionIdentity: runtime.window.fetch === fetch && runtime.window.open === open,
      request: request.url, response: response.url, body: await response.json(),
      sameMeta: view === runtime.moduleMeta(meta, 'ignored'), meta: view.url,
      resolved: view.resolve('../../echo') };
  });
  assert.equal(result.pathname, '/dir/page');
  assert.equal(result.href, origin + '/dir/page');
  assert.equal(result.aliases, true);
  assert.equal(result.functionIdentity, true);
  assert.equal(result.request, origin + '/echo');
  assert.equal(result.response, origin + '/echo');
  assert.equal(result.body.path, prefix + 'echo');
  assert.equal(result.sameMeta, true);
  assert.equal(result.meta, origin + '/module/main.js');
  assert.equal(result.resolved, origin + '/echo');
  assert.deepEqual(await page.evaluate(() => [fetch, open].map(fn => {
    try { new fn(); return false; } catch (error) { return error.name; }
  })), ['TypeError', 'TypeError']);
});

test('history preserves coercion order, argument count and exceptions without duplicate calls', async t => {
  const page = await pageFor(t);
  const value = await page.evaluate(() => {
    const order = [];
    history.pushState({}, { toString() { order.push('title'); return ''; } }, { toString() { order.push('url'); return '../../next'; } });
    let serialization = 0;
    try { history.pushState({ get value() { serialization++; return () => {}; } }, '', '/bad'); } catch {}
    const errors = [];
    for (const action of [() => history.pushState(), () => history.pushState.call({}, {}, '', '/wrong'), () => history.pushState({}, '', 'https://example.test/')]) {
      try { action(); } catch (error) { errors.push(error.name); }
    }
    return { order, serialization, errors, path: window.__proxyToolkitRuntime.location.pathname };
  });
  assert.deepEqual(value.order, ['title', 'url']);
  assert.equal(value.serialization, 1);
  assert.deepEqual(value.errors, ['TypeError', 'TypeError', 'SecurityError']);
  assert.equal(value.path, '/next');
});

test('borrowed document methods preserve native receiver checks', async t => {
  const page = await pageFor(t);
  const value = await page.evaluate(async () => {
    const runtime = window.__proxyToolkitRuntime;
    const other = document.implementation.createHTMLDocument('other');
    other.body.innerHTML = '<p id="other">other</p>';
    const borrowed = runtime.document.querySelector;
    const capture = async action => {
      let synchronous = true;
      try { const result = action(); synchronous = false; await result; return { result: 'returned' }; }
      catch (error) { return { error: error.name, synchronous }; }
    };
    const results = [];
    let conversions = 0;
    const argument = { toString() { conversions++; return location.href; } };
    for (const [native, wrapped] of [[__nativeAPI.query, borrowed], [__nativeAPI.fetch, fetch], [__nativeAPI.open, open]]) {
      results.push({ native: await capture(() => native.call({}, argument)), wrapped: await capture(() => wrapped.call({}, argument)) });
    }
    return {
      own: borrowed.call(runtime.document, '#link') === document.getElementById('link'),
      other: borrowed.call(other, '#other') === other.getElementById('other'),
      results, conversions,
    };
  });
  assert.equal(value.own, true);
  assert.equal(value.other, true);
  assert.equal(value.conversions, 0);
  for (const result of value.results) {
    assert.equal(result.native.error, 'TypeError');
    assert.deepEqual(result.wrapped, result.native);
  }
});

test('DOM attributes preserve author values across base changes and canceled clicks', async t => {
  const page = await pageFor(t);
  const value = await page.evaluate(() => {
    const link = document.getElementById('link');
    const initial = [link.getAttribute('href'), link.href, link.pathname];
    const base = document.createElement('base'); base.href = 'assets/'; document.head.append(base);
    link.href = 'target';
    const first = link.href;
    history.pushState({}, '', '/moved/page');
    const frozen = document.baseURI;
    const baseReflection = base.href;
    base.href = '/other/';
    let observed;
    link.addEventListener('click', event => {
      observed = [event.defaultPrevented, link.getAttribute('href'), link.href]; event.preventDefault();
    });
    link.click();
    return { initial, first, frozen, baseReflection, observed, path: location.pathname };
  });
  assert.deepEqual(value.initial, ['/next', origin + '/next', '/next']);
  assert.equal(value.first, origin + '/dir/assets/target');
  assert.equal(value.frozen, origin + '/dir/assets/');
  assert.equal(value.baseReflection, origin + '/moved/assets/');
  assert.deepEqual(value.observed, [false, 'target', origin + '/other/target']);
  assert.equal(value.path, prefix + 'moved/page');
});

test('innerHTML and native form submissions preserve author URLs, submitters and POST bodies', async t => {
  const page = await pageFor(t);
  const href = await page.evaluate(() => {
    const node = document.createElement('div'); node.innerHTML = '<a href="../../next">next</a>'; document.body.append(node);
    return [node.firstChild.getAttribute('href'), node.firstChild.href];
  });
  assert.deepEqual(href, ['../../next', origin + '/next']);
  const start = requests.length;
  await Promise.all([
    page.waitForURL(origin + prefix + 'alternate'),
    page.evaluate(() => document.getElementById('form').requestSubmit(document.getElementById('submitter'))),
  ]);
  const posted = requests.slice(start).filter(request => request.method === 'POST');
  assert.equal(posted.length, 1);
  assert.equal(posted[0].url, prefix + 'alternate');
  assert.equal(posted[0].body, 'value=A&button=B');
});
