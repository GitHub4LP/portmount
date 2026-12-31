const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');

const source = readFileSync(join(__dirname, '../build/web/unified_service_worker.js'), 'utf8');
const clientSource = readFileSync(join(__dirname, '../build/web/sw_client.js'), 'utf8');
const origin = 'https://proxy.test';
const scope = `${origin}/gateway/proxy/3000/`;
const config = { strategy: 'subpath', decodeDepth: 0, slashExtraDecoding: false,
  builtin: true, wsFallback: false };
const tick = () => new Promise(setImmediate);
function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

function storage() {
  const entries = new Map();
  const cache = {
    async match(key) { return entries.get(key)?.clone(); },
    async put(key, value) { entries.set(key, value.clone()); },
    async delete(key) { return entries.delete(key); },
  };
  return { entries, cache, open: async name => {
    assert.equal(name, 'proxy-toolkit-config-v2');
    return cache;
  } };
}

function worker(caches, options = {}) {
  const handlers = new Map(), calls = [], refreshes = [];
  let unregisters = 0;
  const self = {
    location: new URL(`${origin}/gateway/unified_service_worker.js`),
    registration: { scope: options.scope || scope, unregister: async () => {
      unregisters++;
      if (options.unregister) return options.unregister();
      return true;
    } },
    clients: {
      claim: async () => {},
      matchAll: async selection => {
        refreshes.push(selection);
        return options.clients || [];
      },
    },
    skipWaiting: async () => {},
    addEventListener: (type, handler) => handlers.set(type, handler),
  };
  vm.runInNewContext(source, {
    self, caches, URL, Headers, Request, Response,
    importScripts() { if (options.importError) throw options.importError; },
    console: { log() {}, warn() {}, error() {} },
    fetch: async input => {
      const url = typeof input === 'string' ? input : input.url;
      calls.push(url);
      if (options.fetch) return options.fetch(input);
      return new Response('resource');
    },
  }, { filename: 'unified_service_worker.js' });
  return {
    calls, refreshes, get unregisters() { return unregisters; },
    activate() {
      const waits = [];
      handlers.get('activate')({ waitUntil: promise => waits.push(promise) });
      return Promise.all(waits);
    },
    message(type, data, options) {
      const reply = deferred(), waits = [];
      let active = true;
      handlers.get('message')({
        data: { type, data, ...options }, ports: [{ postMessage: reply.resolve }],
        waitUntil(promise) { assert.ok(active); waits.push(promise); },
      });
      active = false;
      assert.equal(waits.length, 1);
      return { reply: reply.promise, done: Promise.all(waits) };
    },
    dispatch(url = `${origin}/api/items`, navigate = false, intercept = true) {
      const request = new Request(url);
      if (navigate) Object.defineProperty(request, 'mode', { value: 'navigate' });
      let active = true, response, count = 0;
      handlers.get('fetch')({ request,
        respondWith(promise) { assert.ok(active); count++; response = promise; },
        waitUntil() { assert.ok(active); },
      });
      active = false;
      assert.equal(count, Number(intercept), 'respondWith must be synchronous on cold start');
      return response;
    },
  };
}

async function configure(sw, value = config) {
  const operation = sw.message('CONFIGURE', value);
  assert.equal((await operation.reply).ok, true);
  await operation.done;
}

test('compiler load failure preserves the active mode and rejects root configuration', async () => {
  const sw = worker(storage(), { importError: new Error('compiler unavailable') });
  await configure(sw);
  assert.equal(await (await sw.dispatch()).text(), 'resource');
  assert.equal((await sw.message('CONFIGURE', { ...config, strategy: 'root' }).reply).ok, false);
  assert.equal((await sw.message('GET_CONFIG').reply).strategy, 'subpath');
});

test('the first request after restart waits for the saved configuration', async () => {
  const caches = storage();
  await configure(worker(caches));
  const reading = deferred();
  const originalMatch = caches.cache.match;
  caches.cache.match = async key => { await reading.promise; return originalMatch(key); };
  const restarted = worker(caches);
  const response = restarted.dispatch();
  await tick();
  assert.equal(restarted.calls.length, 0);
  reading.resolve();
  assert.equal(await (await response).text(), 'resource');
  assert.deepEqual(restarted.calls, [`${scope}api/items`]);
  assert.equal((await restarted.message('GET_CONFIG').reply).strategy, 'subpath');
});

test('an unconfigured worker passes navigation through unchanged', async () => {
  const sw = worker(storage());
  await sw.activate();
  assert.equal(sw.unregisters, 0);
  sw.dispatch(scope, true, false);
  assert.equal(sw.calls.length, 0);
});

test('platform workers ignore cached probes from the PortMount gateway', async () => {
  const caches = storage(), mount = origin + '/workspace/3000/';
  await caches.cache.put(mount, new Response(JSON.stringify({
    strategy: 'subpath', builtin: false, decodeDepth: 1, slashExtraDecoding: true, wsFallback: true,
  })));
  const sw = worker(caches, { scope: mount });
  const saved = await sw.message('GET_CONFIG').reply;
  assert.deepEqual([saved.decodeDepth, saved.slashExtraDecoding, saved.wsFallback], [0, false, false]);
  await sw.dispatch(origin + '/items/a%2Fb');
  assert.deepEqual(sw.calls, [mount + 'items/a%2Fb']);
});

test('CONFIGURE acknowledges saved changes and processes subsequent messages in order', async () => {
  const caches = storage(), firstWrite = deferred(), writing = deferred();
  const originalPut = caches.cache.put;
  let writes = 0;
  caches.cache.put = async (key, value) => {
    if (++writes === 1) { writing.resolve(); await firstWrite.promise; }
    await originalPut(key, value);
  };
  const sw = worker(caches);
  const first = sw.message('CONFIGURE', config);
  const between = sw.message('GET_CONFIG');
  const second = sw.message('CONFIGURE', { ...config, strategy: 'tunnel' });
  let acknowledged = false;
  first.reply.then(() => { acknowledged = true; });
  await writing.promise;
  assert.equal(acknowledged, false);
  assert.equal(writes, 1);
  firstWrite.resolve();
  assert.equal((await first.reply).ok, true);
  assert.equal((await between.reply).strategy, 'subpath');
  assert.equal((await second.reply).ok, true);
  assert.equal((await sw.message('GET_CONFIG').reply).strategy, 'tunnel');
  assert.equal((await caches.entries.get(scope).clone().json()).strategy, 'tunnel');
});

test('activation reloads settings changed or cleared by the previous worker during installation', async () => {
  for (const strategy of ['tunnel', 'none']) {
    const caches = storage(), active = worker(caches);
    await configure(active);
    const installing = worker(caches);
    assert.equal((await installing.message('GET_CONFIG').reply).strategy, 'subpath');
    await configure(active, { ...config, strategy });
    await installing.activate();
    assert.equal((await installing.message('GET_CONFIG').reply).strategy, strategy);
  }
});

test('optional settings may be omitted and malformed messages leave the scope untouched', async () => {
  const caches = storage(), sw = worker(caches);
  await configure(sw, { strategy: 'subpath' });
  const saved = await caches.entries.get(scope).clone().text();
  for (const data of [undefined, {}, { strategy: 'other' }, { ...config, decodeDepth: 9 },
    { ...config, wsFallback: 'false' }, { ...config, builtin: 42 }]) {
    assert.equal((await sw.message('CONFIGURE', data).reply).ok, false);
  }
  assert.equal(sw.unregisters, 0);
  assert.equal((await sw.message('GET_CONFIG').reply).strategy, 'subpath');
  assert.equal(await caches.entries.get(scope).clone().text(), saved);
});

test('failed writes preserve the active configuration and allow later updates', async () => {
  const caches = storage(), sw = worker(caches);
  await configure(sw);
  const originalPut = caches.cache.put;
  caches.cache.put = async () => { throw new Error('storage unavailable'); };
  assert.equal((await sw.message('CONFIGURE', { ...config, strategy: 'tunnel' }).reply).ok, false);
  assert.equal((await sw.message('GET_CONFIG').reply).strategy, 'subpath');
  assert.equal((await caches.entries.get(scope).clone().json()).strategy, 'subpath');
  caches.cache.put = originalPut;
  await configure(sw, { ...config, strategy: 'tunnel' });
});

test('read failures surface until configuration succeeds', async () => {
  const caches = storage();
  caches.cache.match = async () => { throw new Error('read failed'); };
  const sw = worker(caches);
  await assert.rejects(sw.dispatch(), /read failed/);
  assert.equal(sw.calls.length, 0);
  assert.equal((await sw.message('GET_CONFIG').reply).ok, false);
  await configure(sw);
  assert.equal(await (await sw.dispatch()).text(), 'resource');
});

test('navigation retries a failed interceptor load after restart without consuming HTML', async () => {
  const caches = storage();
  await configure(worker(caches));
  let scriptCalls = 0;
  const sw = worker(caches, { fetch: async input => {
    if (String(input).endsWith('/navigation_interceptor.js')) {
      if (++scriptCalls === 1) throw new Error('temporary failure');
      return new Response('window.__navigationLoaded = true;');
    }
    return new Response('<html><head></head><body>page</body></html>', {
      headers: { 'content-type': 'text/html', 'X-Proxy-Toolkit-Document': 'application' },
    });
  } });
  const first = await sw.dispatch(scope, true);
  assert.equal(await first.text(), '<html><head></head><body>page</body></html>');
  const next = await sw.dispatch(scope, true);
  assert.match(await next.text(), /window\.__navigationLoaded = true;/);
  await sw.dispatch(scope, true);
  assert.equal(scriptCalls, 2, 'reuse the loaded script for the lifetime of the worker');
});

test('unregistration clears only its own scope and acknowledges completion before reuse', async () => {
  const caches = storage(), otherScope = `${origin}/gateway/proxy/4000/`;
  const unregister = deferred();
  const first = worker(caches, { unregister: () => unregister.promise });
  await configure(first);
  await configure(worker(caches, { scope: otherScope }), { ...config, strategy: 'tunnel' });
  const operation = first.message('CONFIGURE', { strategy: 'none' });
  let acknowledged = false;
  operation.reply.then(() => { acknowledged = true; });
  await tick();
  assert.equal(first.unregisters, 1);
  assert.equal(acknowledged, false);
  assert.equal(caches.entries.has(scope), false);
  assert.equal(caches.entries.has(otherScope), true);
  unregister.resolve(true);
  assert.equal((await operation.reply).ok, true);
  assert.equal((await worker(caches).message('GET_CONFIG').reply).strategy, 'none');
  assert.equal((await worker(caches, { scope: otherScope }).message('GET_CONFIG').reply).strategy, 'tunnel');
});

test('only controlled windows reload and their requests do not block the configuration queue', { timeout: 2000 }, async () => {
  const caches = storage();
  let navigations = 0;
  const sw = worker(caches, { clients: [{ url: scope, navigate: async () => {
    navigations++;
    await sw.dispatch();
  } }] });
  await configure(sw);
  assert.equal(navigations, 1);
  assert.equal(sw.refreshes[0].includeUncontrolled, undefined);
  await configure(sw);
  assert.equal(navigations, 1, 'unchanged settings must not trigger a reload');
  await sw.message('CONFIGURE', { strategy: 'none' }, { reload: false }).done;
  assert.equal(sw.unregisters, 1);
  assert.equal(navigations, 1, 'removing a port must not start a direct visit');
});

test('templates identify exactly one same-origin application directory', async () => {
  const { normalizeTemplate, portFromScope } = await import('../web/paths.ts');
  const base = origin + '/tools/pm/';
  for (const template of ['/proxy/{{port}}/', '/{{port}}/', '/a.b/p-{{port}}/app/']) {
    assert.equal(normalizeTemplate(origin + template.slice(0, -1), base), template);
    const path = template.replace('{{port}}', '8188');
    assert.equal(portFromScope(path, template), 8188);
    for (const other of ['/other' + path, path + 'nested/', path.replace('8188', '65536')]) {
      assert.equal(portFromScope(other, template), null);
    }
  }
  for (const input of ['https://other.test/{{port}}/', '//other.test/{{port}}', '/{{port}}/../',
    '/?port={{port}}', '/p/{{port}}#frag', '/{{port}}/{{port}}/', '/%2f/{{port}}']) {
    assert.equal(normalizeTemplate(input, base), null);
  }
});

test('the client requires a positive acknowledgment and unregisters via CONFIGURE none', async () => {
  let sent;
  const active = { scriptURL: origin + '/gateway/unified_service_worker.js', postMessage(message, ports) {
    sent = message;
    ports[0].postMessage({ ok: message.data.strategy === 'none' });
  } };
  const window = {};
  class MessageChannel {
    constructor() {
      this.port1 = {};
      this.port2 = { postMessage: data => queueMicrotask(() => this.port1.onmessage({ data })) };
    }
  }
  vm.runInNewContext(clientSource, { window, MessageChannel, setTimeout, clearTimeout, URL, console, location: new URL(origin + '/gateway/'),
    navigator: { serviceWorker: { getRegistrations: async () => [{ scope, active }] } },
  });
  assert.equal(await window.SwClient.configureServiceWorker(active, config), false);
  assert.equal(await window.SwClient.unregisterServiceWorker(scope), true);
  assert.equal(sent.data.strategy, 'none');
});

test('concurrent first visits wait for script identity and leave other workers and the root alone', async () => {
  const script = origin + '/gateway/unified_service_worker.js';
  for (const owner of [script, origin + '/platform.js']) {
    const registration = new EventTarget();
    registration.scope = scope;
    const window = {};
    let installs = 0;
    const serviceWorker = {
      async getRegistration() { return registration; },
      async register() { installs++; return registration; }
    };
    vm.runInNewContext(clientSource, { window, navigator: { serviceWorker },
      location: new URL(origin + '/gateway/'), URL, setTimeout, clearTimeout });
    await assert.rejects(window.SwClient.registerServiceWorker(script, '/'), /^Error: Cannot register at the site root$/);
    await assert.rejects(window.SwClient.registerServiceWorker(script, '/gateway/'), /PortMount service/);
    const pending = window.SwClient.registerServiceWorker(script, scope);
    await tick();
    assert.equal(installs, 0);
    registration.active = { scriptURL: owner, state: 'activated' };
    registration.dispatchEvent(new Event('updatefound'));
    if (owner === script) assert.equal(await pending, registration);
    else await assert.rejects(pending, /^Error: Another service worker owns this scope$/);
    assert.equal(installs, Number(owner === script));
  }
});
