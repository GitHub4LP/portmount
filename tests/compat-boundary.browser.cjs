// Run the same script directly and through the rewriter. Only read results with evaluate.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { chromium } = require('playwright');

const { toolkit, serveCompat } = require('./compat.cjs');
const prefix = '/gate/proxy/3000/';
const scenarios = {
  nodes: `
    const walker = document.createTreeWalker(document);
    const other = document.implementation.createHTMLDocument('other');
    const query = document.querySelector;
    return {
      walkerRoot: walker.root === document,
      owner: document.body.ownerDocument === document,
      root: document.body.getRootNode() === document,
      documentRoot: document.getRootNode() === document,
      view: document.defaultView === window,
      otherOwner: other.body.ownerDocument === other,
      otherRoot: other.getRootNode() === other,
      borrowed: query.call(other, 'body') === other.body,
      distinct: other !== document,
    };`,
  observer: `
    return await new Promise(resolve => {
      const marker = document.createComment('boundary');
      const observer = new MutationObserver(function (records, owner) {
        observer.disconnect();
        const result = {
          receiver: this === observer,
          observer: owner === observer,
          target: records[0].target === document,
          added: records[0].addedNodes[0] === marker,
          owner: records[0].addedNodes[0].ownerDocument === document,
        };
        marker.remove();
        resolve(result);
      });
      observer.observe(document, { childList: true });
      document.appendChild(marker);
    });`,
  reflection: `
    const descriptor = Object.getOwnPropertyDescriptor(window, 'location');
    const value = descriptor.get.call(window);
    let invalid;
    try { descriptor.get.call({}); } catch (error) { invalid = error.name; }
    return {
      location: value === location,
      path: value.pathname,
      getterIdentity: descriptor.get === Object.getOwnPropertyDescriptor(window, 'location').get,
      enumerable: descriptor.enumerable,
      configurable: descriptor.configurable,
      invalid,
      values: Object.values(window).includes(location),
      entries: Object.entries(window).find(([name]) => name === 'location')[1] === location,
      assigned: Object.assign({}, window).location === location,
    };`,
  events: `
    let calls = 0, result;
    const detail = { value: 'application object' };
    function listener(event) {
      calls++;
      result = {
        receiver: this === document,
        currentTarget: event.currentTarget === document,
        target: event.target === document,
        detail: event.detail === detail,
      };
    }
    document.addEventListener('boundary-event', listener);
    document.dispatchEvent(new CustomEvent('boundary-event', { detail }));
    document.removeEventListener('boundary-event', listener);
    document.dispatchEvent(new CustomEvent('boundary-event', { detail }));
    return { ...result, calls };`,
  customMethods: `
    function documentMethod(value) { return this === document && value === document; }
    function windowMethod() { return this === window; }
    function documentTag(parts, value) {
      return this === document && parts.raw[0] === 'before:' && value === document;
    }
    document.boundaryMethod = documentMethod;
    window.boundaryMethod = windowMethod;
    document.boundaryTag = documentTag;
    const extractedDocument = document.boundaryMethod;
    const extractedWindow = window.boundaryMethod;
    return {
      documentReceiver: document.boundaryMethod(document),
      windowReceiver: window.boundaryMethod(),
      documentIdentity: extractedDocument === documentMethod && extractedDocument === document.boundaryMethod,
      windowIdentity: extractedWindow === windowMethod && extractedWindow === window.boundaryMethod,
      documentBorrowed: extractedDocument.call(document, document),
      windowBorrowed: extractedWindow.call(window),
      reflected: Reflect.get(document, 'boundaryMethod').call(document, document),
      tagIdentity: document.boundaryTag === documentTag,
      taggedReceiver: document.boundaryTag\`before:\${document}\`,
    };`,
  documentAddresses: `
    const other = document.implementation.createHTMLDocument('other');
    const values = subject => ['URL', 'documentURI'].map(name => ({
      reflected: Reflect.get(subject, name),
      descriptor: Object.getOwnPropertyDescriptor(Document.prototype, name).get.call(subject),
    }));
    return {
      own: values(document).map(value => ({
        reflected: new URL(value.reflected).pathname,
        descriptor: new URL(value.descriptor).pathname,
      })),
      other: values(other),
      otherProperties: [other.URL, other.documentURI],
    };`,
  addressSyntax: `
    const { location: alias } = window;
    const parameterAlias = (({ location: value }) => value === location)(window);
    const absent = null;
    let evaluated = 0;
    const argument = () => { evaluated++; return 'document'; };
    const skipped = absent?.[argument()].location.pathname === undefined &&
      absent?.method(argument()).location.pathname === undefined;
    let parenthesizedError;
    try { (absent?.document).location; } catch (error) { parenthesizedError = error.name; }
    function tag(parts) { return this === document && parts[0] === 'body'; }
    document.boundaryTag = tag;
    window.boundaryDelete = 'temporary';
    const removed = delete window?.boundaryDelete;
    const locationRetained = !(delete window?.location);
    return {
      paths: [window?.document.location.pathname, document?.defaultView.location.pathname,
        window?.document.querySelector('body').ownerDocument.location.pathname],
      alias: alias === location,
      parameterAlias,
      skipped, evaluated, parenthesizedError,
      method: (document.querySelector)('body') === document.body,
      optionalMethod: (window?.document.querySelector)('body') === document.body,
      tagged: (document.boundaryTag)\`body\`,
      optionalTagged: (window?.document.boundaryTag)\`body\`,
      removed: removed && !Object.hasOwn(window, 'boundaryDelete'),
      locationRetained,
      absentDelete: delete absent?.location,
    };`,
  reflectedWrites: `
    const before = location.href;
    let conversions = 0, invalid;
    const url = { toString() { conversions++; return '/outside'; } };
    try { invalid = { returned: Reflect.set(window, 'location', url, {}) }; }
    catch (error) { invalid = { error: error.name }; }
    const calls = [], payload = {}, alternate = {};
    Object.defineProperty(window, 'boundarySetting', { configurable: true, set(value) {
      calls.push({ receiver: this === window ? 'window' : this === alternate ? 'alternate' : 'other',
        payload: value === payload });
    } });
    const reflected = Reflect.set(window, 'boundarySetting', payload, alternate);
    let sourceReads = 0;
    const assigned = Object.assign(window, { get boundarySetting() { sourceReads++; return payload; } }) === window;
    const application = {}, order = [];
    Object.defineProperty(application, 'blocked', { value: 'fixed', writable: false });
    let partialError;
    try { Object.assign(application, {
      get first() { order.push('first'); return payload; },
      get blocked() { order.push('blocked'); return 'changed'; },
      get late() { order.push('late'); return true; },
    }); } catch (error) { partialError = error.name; }
    return { invalid, conversions, unchanged: location.href === before, reflected, assigned, calls, sourceReads,
      partialError, order, first: application.first === payload, blocked: application.blocked,
      noLate: !Object.hasOwn(application, 'late') };
  `,
  navigation: `
    const query = new URL(location.href).searchParams;
    const method = query.get('method');
    if (query.get('done') === '1') return { done: true, path: location.pathname, method };
    const destination = '/dir/page?case=navigation&done=1&method=' + method;
    if (method === 'reflect') Reflect.set(window, 'location', destination);
    else Object.assign(window, { location: destination });
    await new Promise(() => {});
  `,
  nativeOrder: `
    const order = [], errors = [];
    const query = document.querySelector;
    const selector = { toString() { order.push('selector'); return 'body'; } };
    try { query.call({}, selector); } catch (error) { errors.push(error.name); }
    const selected = query.call(document, selector) === document.body;
    const mask = { valueOf() { order.push('mask'); return NodeFilter.SHOW_ALL; } };
    try { document.createTreeWalker({}, mask); } catch (error) { errors.push(error.name); }
    const walked = document.createTreeWalker(document, mask).root === document;
    const marker = {};
    let thrownIdentity = false;
    try { query.call(document, { toString() { order.push('throwing-selector'); throw marker; } }); }
    catch (error) { thrownIdentity = error === marker; }
    return { order, errors, selected, walked, thrownIdentity };`,
  applicationObjects: `
    const application = {
      window: 'business window', document: 'business document', location: 'business location',
      payload: {},
      method(value) { return { receiver: this === application, argument: value === application }; },
    };
    const aliases = { document, window };
    const map = new Map([[document, application]]);
    const set = new Set([window]);
    let reads = 0;
    const object = new Proxy({ value: application }, {
      get(target, key, receiver) { reads++; return Reflect.get(target, key, receiver); },
    });
    return {
      ...application.method(application),
      payload: application.payload === application.payload,
      userProxy: object.value === application,
      reads,
      map: map.get(document) === application,
      set: set.has(window),
      array: Array.of(document)[0] === document,
      descriptor: Object.getOwnPropertyDescriptor(aliases, 'document').value === document,
      aliases: aliases.document === document && aliases.window === window,
      fields: [application.window, application.document, application.location],
    };`,
};

let browser, server, origin;

before(async () => {
  server = http.createServer((req, res) => {
    const requestURL = new URL(req.url, origin);
    if (requestURL.pathname.startsWith('/gate/compat/')) return serveCompat(requestURL.pathname, res);
    const scenario = scenarios[requestURL.searchParams.get('case')];
    const proxied = requestURL.pathname === prefix + 'dir/page';
    if (!scenario || (!proxied && requestURL.pathname !== '/dir/page')) {
      res.writeHead(404); return res.end();
    }
    const script = `(async function () { ${scenario} })().then(
      value => { window.__boundaryResult = { ok: true, value }; },
      error => { window.__boundaryResult = { ok: false, name: error.name, message: error.message }; }
    );`;
    let html = '<!doctype html><html><head><title>boundary</title></head><body><script>' + script + '</script></body></html>';
    if (proxied) {
      const runtimeModuleURL = origin + '/gate/compat/runtime.mjs';
      const config = JSON.stringify({ scope: origin + prefix, runtimeModuleURL }).replaceAll('"', '&quot;');
      const bootstrap = '<script data-pt-internal src="/gate/compat/compiler.js"></script>' +
        `<script data-pt-internal src="/gate/compat/runtime.js" data-config="${config}"></script>`;
      html = toolkit.rewriteHTML(html, { url: origin + '/dir/page' + requestURL.search,
        scope: origin + prefix, bootstrap, runtimeModuleURL });
    }
    res.setHeader('content-type', 'text/html');
    res.end(html);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE_PATH || undefined, headless: true });
});

after(async () => {
  if (browser) await browser.close();
  if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});

async function compare(t, scenario, expected, extraQuery = '') {
  const results = [];
  for (const mount of ['/', prefix]) {
    const page = await browser.newPage();
    t.after(() => page.close());
    await page.goto(origin + mount + 'dir/page?case=' + scenario + extraQuery);
    await page.waitForFunction(() => Object.hasOwn(window, '__boundaryResult'), null, { timeout: 5000 });
    results.push(await page.evaluate(() => window.__boundaryResult));
    assert.equal(new URL(page.url()).pathname, mount + 'dir/page', 'the document must stay under its mount');
  }
  assert.deepEqual(results[0], { ok: true, value: expected }, 'unexpected direct browser result');
  assert.deepEqual(results[1], results[0], 'rewriting must preserve native object semantics');
}

test('native APIs accept the document and preserve returned object identity', t => compare(t, 'nodes', {
  walkerRoot: true, owner: true, root: true, documentRoot: true, view: true,
  otherOwner: true, otherRoot: true, borrowed: true, distinct: true,
}));

test('MutationObserver accepts the document and preserves callback identity', t => compare(t, 'observer', {
  receiver: true, observer: true, target: true, added: true, owner: true,
}));

test('reflected Location getters preserve identity, app URLs and receiver checks', t => compare(t, 'reflection', {
  location: true, path: '/dir/page', getterIdentity: true, enumerable: true, configurable: false, invalid: 'TypeError',
  values: true, entries: true, assigned: true,
}));

test('native events preserve this, targets and listener removal', t => compare(t, 'events', {
  receiver: true, currentTarget: true, target: true, detail: true, calls: 1,
}));

test('custom Window and Document methods retain identity and receivers, including tagged calls', t => compare(t, 'customMethods', {
  documentReceiver: true, windowReceiver: true, documentIdentity: true, windowIdentity: true,
  documentBorrowed: true, windowBorrowed: true, reflected: true, tagIdentity: true, taggedReceiver: true,
}));

test('Reflect.get and native getters map only the current document URL', t => compare(t, 'documentAddresses', {
  own: [{ reflected: '/dir/page', descriptor: '/dir/page' }, { reflected: '/dir/page', descriptor: '/dir/page' }],
  other: [{ reflected: 'about:blank', descriptor: 'about:blank' }, { reflected: 'about:blank', descriptor: 'about:blank' }],
  otherProperties: ['about:blank', 'about:blank'],
}));

test('optional chains, destructuring, grouped calls and delete preserve native URL semantics', t => compare(t, 'addressSyntax', {
  paths: ['/dir/page', '/dir/page', '/dir/page'], alias: true, parameterAlias: true,
  skipped: true, evaluated: 0, parenthesizedError: 'TypeError', method: true, optionalMethod: true,
  tagged: true, optionalTagged: true, removed: true, locationRetained: true, absentDelete: true,
}));

test('reflective writes preserve receivers, coercion order, setters and partial Object.assign failures', t => compare(t, 'reflectedWrites', {
  invalid: { error: 'TypeError' }, conversions: 0, unchanged: true, reflected: true, assigned: true,
  calls: [{ receiver: 'alternate', payload: true }, { receiver: 'window', payload: true }], sourceReads: 1,
  partialError: 'TypeError', order: ['first', 'blocked'], first: true, blocked: 'fixed', noLate: true,
}));

test('navigation via Reflect.set and Object.assign stays under the mount', async t => {
  for (const method of ['reflect', 'assign']) await t.test(method, t => compare(t, 'navigation', {
    done: true, path: '/dir/page', method,
  }, '&method=' + method));
});

test('brand checks, coercion order and thrown values match native behavior', t => compare(t, 'nativeOrder', {
  order: ['selector', 'mask', 'throwing-selector'], errors: ['TypeError', 'TypeError'],
  selected: true, walked: true, thrownIdentity: true,
}));

test('app objects and proxies retain identity through native containers', t => compare(t, 'applicationObjects', {
  receiver: true, argument: true, payload: true, userProxy: true, reads: 1,
  map: true, set: true, array: true, descriptor: true, aliases: true,
  fields: ['business window', 'business document', 'business location'],
}));
