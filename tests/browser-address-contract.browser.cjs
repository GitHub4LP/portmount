// Check native browser behavior without the proxy.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createHash } = require('node:crypto');
const { chromium } = require('playwright');

let browser, server, origin;
const moduleFiles = {
  '/assets/entry.mjs': 'import { leaf } from "./leaf.mjs"; export const view = [import.meta.url, leaf, location.pathname]; (window.runs ||= []).push(view);',
  '/assets/leaf.mjs': 'export const leaf = import.meta.url;',
};
const moduleRequests = [];
const worker = `
  self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
  self.addEventListener('activate', event => event.waitUntil(clients.claim()));
  self.addEventListener('fetch', event => {
    const url = new URL(event.request.url);
    if (url.pathname.startsWith('/assets/')) {
      event.respondWith(fetch('/controlled' + url.pathname).then(r => new Response(r.body, r)));
    } else if (event.request.mode !== 'navigate') event.respondWith(Response.json({ url: event.request.url }));
  });`;
const preparation = `<!doctype html><html><head><script>
  window.events = [];
  new MutationObserver(records => {
    const scripts = new Set();
    for (const record of records) {
      if (record.target.nodeName === 'SCRIPT') scripts.add(record.target);
      for (const node of record.addedNodes) if (node.nodeName === 'SCRIPT') scripts.add(node);
    }
    for (const script of scripts) {
      if (!script.hasAttribute('data-probe') || script.hasAttribute('data-done')) continue;
      script.setAttribute('data-done', '');
      events.push(['observe', script.id]);
      script.textContent = script.textContent.replaceAll('ORIGINAL', 'REWRITTEN');
    }
  }).observe(document, { subtree: true, childList: true, characterData: true });
</script>
<script data-probe id="classic">events.push(['classic', 'ORIGINAL']);</script>
<base href="/before/">
<script data-probe id="module" type="module">
  events.push(['module', 'ORIGINAL', import.meta.url, document.baseURI]);
</script>
<script>
  document.querySelector('base').href = '/after/';
  document.write('<script data-probe id="nested">events.push(["nested", "ORIGINAL"]);<\\/script>');
</script></head><body>preparation</body></html>`;

before(async () => {
  server = http.createServer((request, response) => {
    const pathname = new URL(request.url, origin).pathname;
    if (pathname === '/worker.js') {
      response.writeHead(200, { 'content-type': 'text/javascript', 'service-worker-allowed': '/' });
      return response.end(worker);
    }
    if (pathname.startsWith('/alias-')) {
      response.writeHead(302, { location: '/module.mjs' });
      return response.end();
    }
    if (pathname === '/module.mjs') {
      response.setHeader('content-type', 'text/javascript');
      return response.end('window.evaluations = (window.evaluations || 0) + 1; export const url = import.meta.url;');
    }
    if (pathname.startsWith('/controlled/assets/') || pathname.startsWith('/assets/')) {
      moduleRequests.push(pathname);
      const source = pathname.startsWith('/controlled/') ? moduleFiles[pathname.slice('/controlled'.length)] : undefined;
      response.writeHead(source ? 200 : 404, { 'content-type': 'text/javascript' });
      return response.end(source);
    }
    response.setHeader('content-type', 'text/html');
    response.end(pathname === '/preparation' ? preparation : '<!doctype html><title>native</title>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE_PATH || undefined,
    headless: true, args: ['--disable-features=BackForwardCache'] });
});
after(async () => {
  if (browser) await browser.close();
  if (server) {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('distinct app paths can resolve to one browser URL', () => {
  const references = ['../../../x', '/gate/x'];
  const logical = references.map(reference => new URL(reference, origin + '/dir/page').href);
  const physical = references.map(reference => new URL(reference, origin + '/gate/proxy/3000/dir/page').href);
  assert.deepEqual(logical, [origin + '/x', origin + '/gate/x']);
  assert.deepEqual(physical, [origin + '/gate/x', origin + '/gate/x']);
});

async function control(page) {
  await page.evaluate(async () => {
    await navigator.serviceWorker.register('/worker.js', { scope: '/controlled/' });
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) {
      await new Promise(resolve => navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true }));
    }
  });
}

test('out-of-scope resources use the current worker, while navigation selects a new controller', async t => {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.goto(origin + '/controlled/page');
  await control(page);
  const result = await page.evaluate(async () => (await fetch('/outside-resource')).json());
  assert.equal(result.url, origin + '/outside-resource');
  await page.goto(origin + '/outside-page');
  assert.equal(await page.evaluate(() => navigator.serviceWorker.controller), null);
});

test('a protected module resolves siblings once at the app URL while the document stays mounted', async t => {
  const page = await browser.newPage(); t.after(() => page.close());
  await page.goto(origin + '/controlled/page');
  await control(page);
  const integrity = 'sha384-' + createHash('sha384').update(moduleFiles['/assets/entry.mjs']).digest('base64');
  const result = await page.evaluate(async integrity => {
    await new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.type = 'module'; script.integrity = integrity; script.src = '/assets/entry.mjs';
      script.onload = resolve; script.onerror = () => reject(Error('Module failed to load'));
      document.head.append(script);
    });
    const { view } = await import('/assets/entry.mjs');
    return { view, same: runs[0] === view, count: runs.length };
  }, integrity);
  assert.deepEqual(result, { view: [origin + '/assets/entry.mjs', origin + '/assets/leaf.mjs', '/controlled/page'], same: true, count: 1 });
  assert.deepEqual(moduleRequests, ['/controlled/assets/entry.mjs', '/controlled/assets/leaf.mjs']);
});

test('history keeps the controller until a reload matches the new URL', async t => {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.goto(origin + '/controlled/start');
  await control(page);
  await page.evaluate(() => history.replaceState(null, '', '/logical/start'));
  assert.equal(await page.evaluate(() => !!navigator.serviceWorker.controller), true);
  await page.goto(origin + '/controlled/next');
  await page.evaluate(() => {
    navigation.addEventListener('navigate', event => {
      if (event.navigationType === 'traverse') {
        sessionStorage.setItem('traverse', JSON.stringify({ cancelable: event.cancelable, canIntercept: event.canIntercept }));
      }
    });
  });
  await page.goBack();
  assert.equal(page.url(), origin + '/logical/start');
  assert.deepEqual(await page.evaluate(() => ({
    controlled: !!navigator.serviceWorker.controller,
    traverse: JSON.parse(sessionStorage.getItem('traverse')),
  })), { controlled: false, traverse: { cancelable: false, canIntercept: false } });
});

test('modules capture the base URL at preparation, which may precede a parser microtask', async t => {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.goto(origin + '/preparation');
  assert.deepEqual(await page.evaluate(() => events), [
    ['observe', 'classic'], ['classic', 'REWRITTEN'], ['observe', 'module'],
    ['nested', 'ORIGINAL'], ['observe', 'nested'],
    ['module', 'REWRITTEN', origin + '/before/', origin + '/after/'],
  ]);
});

test('distinct request URLs keep separate module identities after a shared redirect', async t => {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.goto(origin + '/page');
  const result = await page.evaluate(async () => {
    const first = await import('/alias-first.mjs');
    const second = await import('/alias-second.mjs');
    const repeated = await import('/alias-first.mjs');
    return { same: first === second, repeated: first === repeated, urls: [first.url, second.url], evaluations };
  });
  assert.deepEqual(result, { same: false, repeated: true, urls: [origin + '/module.mjs', origin + '/module.mjs'], evaluations: 2 });
});
