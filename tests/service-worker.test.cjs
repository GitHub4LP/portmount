// Mock the network and worker events. Browser tests cover base URL resolution.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');
let addressTools, resourceText;
test.before(async () => {
  addressTools = await import('../web/compat/address.ts');
  ({ resourceText } = await import('../web/compat/rewrite/encoding.js'));
});

const source = readFileSync(join(__dirname, '../build/web/unified_service_worker.js'), 'utf8');
const origin = 'https://proxy.test';
const scope = `${origin}/gateway/proxy/3000/`;
const target = `${origin}/api/items?view=full`;
const deferred = () => {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
};

function networkResponse(body, init = {}, metadata = {}) {
  const response = new Response(body, init);
  for (const [key, value] of Object.entries({ url: `${scope}asset`, type: 'basic', ...metadata })) {
    Object.defineProperty(response, key, { value, configurable: true });
  }
  return response;
}

function worker(strategy, network, options = {}) {
  const handlers = new Map();
  const calls = [];
  const records = new Map();
  const cache = {
    match: async key => records.get(key)?.clone(),
    put: async (key, response) => { records.set(key, response.clone()); },
    delete: async key => records.delete(key),
  };
  const self = {
    location: new URL(`${origin}/gateway/unified_service_worker.js`),
    registration: { scope },
    clients: { matchAll: async () => [] },
    addEventListener: (type, handler) => handlers.set(type, handler),
  };
  vm.runInNewContext(source, {
    self, URL, Headers, Request, Response, ReadableStream, console, importScripts() {},
    ProxyToolkitCompat: options.compiler,
    caches: { open: async () => cache },
    setTimeout: (...args) => setTimeout(...args).unref(), clearTimeout,
    fetch: async (input, init) => {
      const request = new Request(input, { ...init, duplex: 'half' });
      const call = {
        url: request.url, method: request.method, headers: request.headers,
        mode: request.mode, redirect: request.redirect,
        body: await request.text(),
      };
      calls.push(call);
      return network(call);
    },
  }, { filename: 'unified_service_worker.js' });
  handlers.get('message')({
    data: { type: 'CONFIGURE', data: { strategy, builtin: true, ...options.config } },
    ports: [{ postMessage: reply => assert.equal(reply.ok, true) }],
    waitUntil: () => {},
  });
  return {
    calls,
    dispatch(request = new Request(target)) {
      let active = true, count = 0, response;
      handlers.get('fetch')({
        request,
        waitUntil: () => {},
        respondWith(value) {
          assert.ok(active, 'call respondWith before the fetch handler returns');
          assert.equal(++count, 1, 'call respondWith once per event');
          response = Promise.resolve(value);
        },
      });
      active = false;
      assert.equal(count, 1, 'the worker must handle the request synchronously');
      return response;
    },
  };
}

for (const strategy of ['subpath', 'tunnel']) {
  test(`${strategy}: concurrent POSTs to one URL keep separate bodies, headers and responses`, { timeout: 2000 }, async () => {
    const pending = { A: deferred(), B: deferred() };
    const started = deferred();
    const sw = worker(strategy, call => {
      const id = call.headers.get('x-request');
      assert.equal(call.body, id);
      assert.equal(call.method, 'POST');
      if (sw.calls.length === 2) started.resolve();
      return pending[id].promise;
    });
    const replies = ['A', 'B'].map(id => sw.dispatch(new Request(target, {
      method: 'POST', body: id, headers: { 'x-request': id },
    })));
    await started.promise;
    pending.B.resolve(networkResponse('result B'));
    pending.A.resolve(networkResponse('result A'));
    assert.deepEqual(await Promise.all(replies.map(async p => (await p).text())), ['result A', 'result B']);
    assert.equal(sw.calls.length, 2);
    assert.deepEqual(sw.calls.map(c => c.headers.get('x-request')).sort(), ['A', 'B']);
    for (const call of sw.calls) {
      const url = new URL(call.url);
      assert.equal(url.pathname, strategy === 'subpath' ? '/gateway/proxy/3000/api/items' : '/gateway/proxy/3000');
      assert.equal(strategy === 'subpath' ? url.search : url.searchParams.get('u'), strategy === 'subpath' ? '?view=full' : '/api/items?view=full');
    }
  });

  test(`${strategy}: propagate network errors without retries`, async () => {
    const failure = new Error('network failed after request dispatch');
    const sw = worker(strategy, () => Promise.reject(failure));
    await assert.rejects(sw.dispatch(new Request(target, { method: 'POST', body: 'once' })), error => error === failure);
    assert.equal(sw.calls.length, 1);
  });

  for (const metadata of [
    { redirected: true, url: `${origin}/login` },
    { status: 0, type: 'opaque', url: '' },
    { status: 0, type: 'opaqueredirect', url: '' },
  ]) {
    test(`${strategy}: preserve ${metadata.type || 'redirect'} response identity and metadata`, async () => {
      // Node disallows status 0. Override only read-only metadata.
      const upstream = networkResponse(null, {}, metadata);
      const sw = worker(strategy, () => upstream);
      assert.strictEqual(await sw.dispatch(), upstream);
      assert.equal(sw.calls.length, 1);
    });
  }
}

test('subpath: preserve the original Response and URL', async () => {
  const upstream = networkResponse('original', { headers: { 'x-source': 'upstream' } }, {
    url: `${scope}api/items?view=full`,
  });
  const sw = worker('subpath', () => upstream);
  const response = await sw.dispatch();
  assert.strictEqual(response, upstream);
  assert.equal(response.url, `${scope}api/items?view=full`);
  assert.equal(await response.text(), 'original');
  assert.equal(sw.calls.length, 1);
});

test('basic modes strip only a complete mount and preserve the application path', async () => {
  for (const strategy of ['subpath', 'tunnel', 'hybrid']) {
    const sw = worker(strategy, () => networkResponse('ok'));
    for (const path of ['/gateway/items', '/gateway/proxy/30001/items', '/gateway/%2F//items']) {
      for (const url of [origin + path, scope + path.slice(1)]) {
        await sw.dispatch(new Request(url + '?q=%2f', { method: 'PATCH' }));
        const sent = new URL(sw.calls.at(-1).url);
        if (strategy === 'subpath') assert.equal(sent.href, scope + path.slice(1) + '?q=%2f');
        else assert.equal(sent.searchParams.get('u'), path + '?q=%2f');
      }
    }
  }
});

test('tunnel: stream non-redirect responses with status, headers and body intact', { timeout: 2000 }, async () => {
  let controller;
  const body = new ReadableStream({ start(value) { controller = value; } });
  const upstream = networkResponse(body, {
    status: 202, statusText: 'Accepted', headers: { 'content-type': 'text/plain', 'x-source': 'upstream' },
  });
  const sw = worker('tunnel', () => upstream);
  const response = await sw.dispatch(); // The body is still pending. Buffering it would time out.
  assert.notStrictEqual(response, upstream);
  assert.equal(response.url, '');
  assert.equal(response.status, 202);
  assert.equal(response.statusText, 'Accepted');
  assert.deepEqual([...response.headers], [...upstream.headers]);
  const reader = response.body.getReader();
  for (const text of ['first', 'second']) {
    controller.enqueue(new TextEncoder().encode(text));
    const chunk = await reader.read();
    assert.equal(chunk.done, false);
    assert.equal(new TextDecoder().decode(chunk.value), text);
  }
  controller.close();
  assert.equal((await reader.read()).done, true);
  assert.equal(sw.calls.length, 1);
});

for (const [method, status] of [['GET', 204], ['GET', 205], ['GET', 304], ['HEAD', 200]]) {
  test(`tunnel: ${method}/${status} keeps an empty body`, async () => {
    const upstream = networkResponse(null, { status, headers: { 'x-empty': 'yes' } }, {
      // Chromium can expose empty streams for statuses that require a null body.
      body: new ReadableStream({ start(controller) { controller.close(); } }),
    });
    const sw = worker('tunnel', () => upstream);
    const response = await sw.dispatch(new Request(target, { method }));
    assert.equal(response.status, status);
    assert.equal(response.headers.get('x-empty'), 'yes');
    assert.equal(response.body, null);
    assert.equal(await response.text(), '');
    assert.equal(sw.calls.length, 1);
    assert.equal(sw.calls[0].method, method);
  });
}

test('tunnel: encode PUT as POST with m and preserve headers and body', async () => {
  const sw = worker('tunnel', () => networkResponse('updated'));
  const response = await sw.dispatch(new Request(target, {
    method: 'PUT', body: 'replacement', headers: { 'x-operation': 'replace' },
  }));
  assert.equal(await response.text(), 'updated');
  assert.equal(sw.calls.length, 1);
  const call = sw.calls[0], url = new URL(call.url);
  assert.equal(call.method, 'POST');
  assert.equal(url.pathname, '/gateway/proxy/3000');
  assert.equal(url.searchParams.get('m'), 'PUT');
  assert.equal(url.searchParams.get('u'), '/api/items?view=full');
  assert.equal(call.body, 'replacement');
  assert.equal(call.headers.get('x-operation'), 'replace');
});

test('tunnel: preserve the app URI and empty query in u without double encoding', async () => {
  for (const suffix of ['/a%2Fb?x=%2F', '/a%2Fb?']) {
    const sw = worker('tunnel', () => networkResponse('ok'), { config: { decodeDepth: 1 } });
    await sw.dispatch(new Request(origin + suffix));
    assert.equal(new URL(sw.calls[0].url).searchParams.get('u'), suffix);
    assert.equal(sw.calls.length, 1);
  }
});

function rootCompiler(compilations) {
  const rewrite = kind => (source, options) => { compilations.push({ kind, source, ...options }); return source; };
  return {
    ...addressTools, resourceText,
    rewriteHTMLResponse: async (response, options) => rewrite('html')(await response.text(), options),
    rewriteJavaScript: rewrite('script'), rewriteCSS: rewrite('style'),
  };
}

function resourceRequest(url, init = {}, destination = '', navigation = false) {
  const request = new Request(url, init);
  Object.defineProperty(request, 'destination', { value: destination });
  if (navigation) Object.defineProperty(request, 'mode', { value: 'navigate' });
  return request;
}

test('root: bootstrap hashes match the served scripts', async () => {
  const compilations = [];
  const sw = worker('root', () => networkResponse('<html></html>', { headers: {
    'content-type': 'text/html', 'X-Proxy-Toolkit-Document': 'application', 'Integrity-Policy': 'blocked-destinations=(script)',
  } }), { compiler: rootCompiler(compilations) });
  await sw.dispatch(resourceRequest(scope + 'page', {}, 'document', true));
  const [{ bootstrap, runtimeModuleIntegrity }] = compilations;
  const digest = name => 'sha256-' + createHash('sha256')
    .update(readFileSync(join(__dirname, '../build/web/compat', name))).digest('base64');
  const { parseFragment } = await import('parse5');
  const scripts = parseFragment(bootstrap()).childNodes.map(node => Object.fromEntries(node.attrs.map(a => [a.name, a.value])));
  assert.deepEqual(scripts.map(s => s.integrity), ['compiler.js', 'runtime.js'].map(digest));
  assert.equal(runtimeModuleIntegrity, digest('runtime.mjs'));
});

test('root: reuse compilation only for cacheable scripts with matching source, base and options', async () => {
  const compilations = [];
  let source = 'original', policy = 'max-age=60', revision = 0;
  const sw = worker('root', () => networkResponse(source, { headers: {
    'content-type': 'text/javascript', 'cache-control': policy, 'x-revision': String(++revision),
  } }), { compiler: rootCompiler(compilations) });
  const load = async (name = 'main.js', init = {}) => {
    const res = await sw.dispatch(resourceRequest(origin + '/' + name, { mode: 'cors', ...init }, 'script'));
    assert.equal(res.headers.get('x-revision'), String(revision));
    assert.equal(await res.text(), source);
  };
  await load(); await load();
  assert.equal(revision, 2);
  assert.equal(compilations.length, 1);
  source = 'updated';
  await load(); await load('other.js'); await load('main.js', { credentials: 'include' });
  assert.equal(compilations.length, 4);
  policy = 'private, no-store';
  await load(); await load();
  policy = 'no-cache';
  await load(); await load(); await load('main.js', { cache: 'no-store' });
  assert.equal(compilations.length, 8);
});

test('root: compile against the browser URL and hide transport encoding from API responses', async () => {
  const compilations = [];
  const sw = worker('root', call => networkResponse('source', {
    status: 202, headers: { 'content-type': 'application/javascript', 'x-upstream': 'kept' },
  }, { url: call.url }), { compiler: rootCompiler(compilations), config: { decodeDepth: 1 } });
  const url = scope + 'dir%20space/main.js?';
  await sw.dispatch(resourceRequest(url, { mode: 'no-cors' }, 'script'));
  assert.equal(new URL(sw.calls[0].url).pathname, new URL(scope).pathname);
  assert.equal(addressTools.createAddressSpace(scope).fromResponse(sw.calls[0].url).href, origin + '/dir%20space/main.js?');
  assert.equal(compilations[0].url, origin + '/dir%20space/main.js?');
  const response = await sw.dispatch(new Request(url));
  assert.equal(response.url, sw.calls[1].url, 'the runtime must unwrap only the outer transport URL');
  assert.equal(addressTools.createAddressSpace(scope).fromResponse(response.url).href, origin + '/dir%20space/main.js?');
  assert.equal(response.status, 202);
  assert.equal(response.headers.get('x-upstream'), 'kept');
  assert.equal(await response.text(), 'source');
  assert.equal(compilations.length, 1, 'fetching source as text must skip compilation');
  assert.equal(sw.calls.length, 2);
});

test('root: retain app paths that share segments with the platform prefix', async () => {
  const sw = worker('root', call => networkResponse('ok', {}, { url: call.url }), {
    compiler: rootCompiler([]),
  });
  await sw.dispatch(new Request(origin + '/gateway/business'));
  assert.equal(addressTools.createAddressSpace(scope).fromResponse(sw.calls[0].url).href, origin + '/gateway/business');
});

test('root: distinguish app and mounted script URLs by request mode', async () => {
  const sw = worker('root', call => networkResponse('ok', {}, { url: call.url }), { compiler: rootCompiler([]) });
  for (const mode of ['cors', 'no-cors']) await sw.dispatch(resourceRequest(scope + 'a.js?x=1', { mode }, 'script'));
  const space = addressTools.createAddressSpace(scope);
  assert.deepEqual(sw.calls.map(call => space.fromResponse(call.url).href), [scope + 'a.js?x=1', origin + '/a.js?x=1']);
});

test('root: redirects from unencoded paths retain response identity and use the final app URL', async () => {
  const compilations = [];
  const finalURL = addressTools.withRootContext(scope + 'final%2520dir/main.js', {
    scope: new URL(scope).pathname, entry: '/gateway/proxy/3000',
    uri: '/final%20dir/main.js?', depth: 1, slash: false, navigate: false,
  }).href;
  let upstream;
  const sw = worker('root', () => (upstream = networkResponse('source', {
    headers: { 'content-type': 'application/javascript' },
  }, { url: finalURL, redirected: true })), { compiler: rootCompiler(compilations), config: { decodeDepth: 1 } });
  await sw.dispatch(resourceRequest(scope + 'start', { mode: 'no-cors' }, 'script'));
  assert.equal(sw.calls[0].mode, 'no-cors');
  assert.equal(sw.calls[0].redirect, 'follow');
  assert.equal(addressTools.createAddressSpace(scope).fromResponse(sw.calls[0].url).href, origin + '/start');
  assert.equal(compilations[0].url, origin + '/final%20dir/main.js?');
  const response = await sw.dispatch(new Request(scope + 'start'));
  assert.strictEqual(response, upstream);
  assert.equal(response.redirected, true);
  assert.equal(addressTools.createAddressSpace(scope).fromResponse(response.url).href, origin + '/final%20dir/main.js?');
  assert.equal(sw.calls.length, 2);
});

test('root: encoded navigation keeps manual redirects, method and body under browser control', async () => {
  const compilations = [];
  const redirect = networkResponse(null, {}, { status: 0, type: 'opaqueredirect' });
  const sw = worker('root', () => redirect, { compiler: rootCompiler(compilations), config: { decodeDepth: 1 } });
  const response = await sw.dispatch(resourceRequest(scope + 'dir%20space/start', {
    method: 'POST', body: 'once', redirect: 'manual',
  }, 'document', true));
  assert.equal(new URL(sw.calls[0].url).pathname, new URL(scope).pathname);
  assert.equal(addressTools.createAddressSpace(scope).fromResponse(sw.calls[0].url).href, origin + '/dir%20space/start');
  assert.equal(sw.calls[0].mode, 'same-origin');
  assert.equal(sw.calls[0].redirect, 'manual');
  assert.equal(sw.calls[0].method, 'POST');
  assert.equal(sw.calls[0].body, 'once');
  assert.strictEqual(response, redirect);
  assert.equal(sw.calls.length, 1);
  assert.equal(compilations.length, 0);
});

test('root: adapt HTML error pages and preserve empty responses, downloads and failed resources', async () => {
  for (const entry of [
    { status: 401, destination: 'document', navigation: true, compile: true },
    { status: 404, destination: 'document', navigation: true, compile: true },
    { status: 500, destination: 'document', navigation: true, compile: true },
    { status: 204, destination: 'document', navigation: true, empty: true },
    { status: 205, destination: 'document', navigation: true, empty: true },
    { status: 304, destination: 'document', navigation: true, empty: true },
    { status: 200, method: 'HEAD', destination: 'document', navigation: true, empty: true },
    { status: 404, destination: 'script', type: 'application/javascript' },
    { status: 404, destination: 'style', type: 'text/css' },
    { status: 200, destination: 'document', navigation: true, attachment: true },
    { status: 404, destination: '' },
  ]) {
    const compilations = [];
    const headers = { 'content-type': entry.type || 'text/html', 'x-upstream': 'kept', 'X-Proxy-Toolkit-Document': 'application' };
    if (entry.attachment) headers['content-disposition'] = 'attachment; filename="page.html"';
    const upstream = networkResponse(entry.empty ? null : '<html>source</html>', {
      status: entry.status, headers,
    }, { url: scope + 'page', ...(entry.empty ? { body: new ReadableStream({ start(c) { c.close(); } }) } : {}) });
    const sw = worker('root', () => upstream, { compiler: rootCompiler(compilations) });
    const response = await sw.dispatch(resourceRequest(scope + 'page', { method: entry.method || 'GET' }, entry.destination, entry.navigation));
    assert.equal(response.status, entry.status);
    assert.equal(response.headers.get('x-upstream'), 'kept');
    assert.equal(compilations.length, entry.compile ? 1 : 0, JSON.stringify(entry));
    if (!entry.compile) assert.strictEqual(response, upstream);
    assert.equal(sw.calls.length, 1);
  }
});
