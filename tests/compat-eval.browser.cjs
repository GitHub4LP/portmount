// Run scripts without a function wrapper to preserve direct eval scope.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { chromium, firefox } = require('playwright');
const browserName = process.env.COMPAT_BROWSER || 'chromium';
const browserType = { chromium, firefox }[browserName];
if (!browserType) throw new Error('Unsupported COMPAT_BROWSER: ' + browserName);

const { toolkit, serveCompat } = require('./compat.cjs');
const prefix = '/gate/proxy/3000/';
const csp = "script-src 'self' 'nonce-eval-test'; object-src 'none'";
const scenarios = {
  completion: `
    eval('var __evalGlobal = 11;');
    window.__evalResult = { ok: true, value: {
      simple: eval('1+2'), sequence: eval('1; 2;'), block: eval('if (true) { 7; }'),
      declaration: eval('var __evalDeclaration;') === undefined,
      empty: eval('') === undefined, introduced: window.__evalGlobal,
    } };`,
  localScope: `
    function localReadWrite() {
      let counter = 1; const label = 'local';
      const result = eval('counter += 2; label + ":" + counter');
      return { counter, result };
    }
    function receiverAndArguments(value) {
      const owner = this;
      return eval('({ argument: arguments[0], receiver: this === owner, path: location.pathname })');
    }
    function strictScope() {
      'use strict';
      let value = 1;
      eval('value = 2; var evalOnly = 9;');
      return { value, leaked: typeof evalOnly !== 'undefined', path: eval('location.pathname'), receiver: this === undefined };
    }
    window.__evalResult = { ok: true, value: {
      local: localReadWrite(), receiver: receiverAndArguments.call({ name: 'owner' }, 'argument'), strict: strictScope(),
    } };`,
  introducedBindings: `
    function introduced() {
      eval('var location = { pathname: "/eval-local" }; var window = { marker: "eval-window" };');
      return { path: location.pathname, marker: window.marker, again: eval('location.pathname') };
    }
    function existing() {
      let location = { pathname: '/before' };
      eval('location = { pathname: "/changed" };');
      return location.pathname;
    }
    function strictSource() {
      eval('"use strict"; var sourceOnly = 1;');
      return typeof sourceOnly === 'undefined';
    }
    window.__evalResult = { ok: true, value: { introduced: introduced(), existing: existing(), strictSource: strictSource() } };`,
  valuesAndErrors: `
    function inspect() {
      let conversions = 0;
      const object = { toString() { conversions++; return '1+2'; }, valueOf() { conversions++; return 3; } };
      const boxed = new String('1+2'), symbol = Symbol('eval'), marker = {};
      let thrownIdentity = false, syntax, range;
      try { eval('throw marker'); } catch (error) { thrownIdentity = error === marker; }
      try { eval('let ='); } catch (error) { syntax = error.name; }
      try { eval('throw new RangeError("failure")'); } catch (error) { range = error.name; }
      return { object: eval(object) === object, indirectObject: (0, eval)(object) === object,
        boxed: window.eval(boxed) === boxed, symbol: eval(symbol) === symbol,
        number: eval(42), nullValue: eval(null), undefinedValue: eval(undefined) === undefined,
        conversions, thrownIdentity, syntax, range };
    }
    window.__evalResult = { ok: true, value: inspect() };`,
  indirectScope: `
    window.__indirectScope = 'global';
    function inspect() {
      const __indirectScope = 'local', alias = eval;
      alias('var __indirectIntroduced = 9;');
      return { comma: (0, eval)('__indirectScope'), member: window.eval('__indirectScope'),
        alias: alias('__indirectScope'), optional: eval?.('__indirectScope'),
        path: alias('location.pathname'), introduced: window.__indirectIntroduced };
    }
    window.__evalResult = { ok: true, value: inspect() };`,
  customCallees: `
    const raw = 'location.pathname';
    function shadowed(eval) { return eval(raw); }
    let reads = 0, calls = 0;
    const holder = { get eval() { reads++; return value => { calls++; return value; }; } };
    let factoryCalls = 0;
    function choose() { factoryCalls++; return eval; }
    function rebound() {
      let eval = window.eval; const local = 2;
      const result = eval((eval = value => 'custom:' + value, 'local + 1'));
      return { result, custom: eval(raw) };
    }
    window.__evalResult = { ok: true, value: {
      shadowed: shadowed(value => value), member: holder.eval(raw), reads, calls,
      selected: choose()('location.pathname'), factoryCalls, rebound: rebound(),
    } };`,
  calleeGetter: `
    const original = eval;
    let reads = 0, argumentsRead = 0;
    Object.defineProperty(window, 'eval', { configurable: true, get() {
      reads++;
      Object.defineProperty(window, 'eval', { configurable: true, writable: true, value: original });
      return source => source;
    } });
    const returned = eval((argumentsRead++, 'location.pathname'));
    window.__evalResult = { ok: true, value: { returned, reads, argumentsRead, native: eval('1+2') } };`,
  branchScopes: `
    eval((() => '1')());
    function local() { eval('var location=4'); location+=1; return location; }
    function parameter(input=eval('var location=6')) { location+=1; return location; }
    function nested() { eval('eval("var location=8")'); location+=1; return location; }
    window.__evalResult = { ok: true, value: { local: local(), parameter: parameter(), nested: nested() } };`,
  nativeFallback: `
    const savedEval = eval, descriptor = Object.getOwnPropertyDescriptor(window, 'eval');
    Object.defineProperty(window, 'eval', { configurable: true, get() { return savedEval; } });
    function local() { eval('var location=1'); location='local'; return location; }
    function identical() { eval('var location=window.location'); location='same-object'; return location; }
    function identityDuringRHS() {
      eval('var location=window.location;var same=()=>location===window.location');
      location=same()?'same':'changed'; return location;
    }
    function parameter(input=eval('var location=3')) { location+=1; return location; }
    function closure() { eval('var location=5'); return () => ++location; }
    const values = [local(), identical(), parameter(), closure()(), identityDuringRHS()];
    Object.defineProperty(window, 'eval', descriptor);
    function unsupported() { eval('with({}){}; var location=7'); location+=1; return location; }
    values.push(unsupported());
    window.__evalResult = { ok: true, value: values };`,
  activationNavigation: `
    if (new URL(location.href).searchParams.has('done')) {
      window.__evalResult = { ok: true, value: sessionStorage.getItem('localResult') };
    } else {
      const savedEval = eval;
      function navigate(local) {
        if (local) { eval('var location=window.location'); location='local'; return location; }
        location='/dir/page?case=activationNavigation&done=1';
      }
      Object.defineProperty(window, 'eval', { configurable: true, get() { return savedEval; } });
      sessionStorage.setItem('localResult', navigate(true));
      Object.defineProperty(window, 'eval', { configurable: true, writable: true, value: savedEval });
      navigate(false);
    }`,
  bindingOperations: `
    function inspect() {
      eval('var location=0');
      const trace=[], values=[];
      values.push(location ||= (trace.push('set'),2));
      values.push(location &&= (trace.push('add'),location+3));
      values.push(location ??= (trace.push('skip'),9));
      values.push(location++); values.push(++location);
      const fn=(location=function(){}), arrow=(location=()=>{}),
        type=(location=class { static observed=this.name; });
      return { values, trace, names:[fn.name,arrow.name,type.name,type.observed], same:location===type };
    }
    window.__evalResult = { ok: true, value: inspect() };`,
  handlerEval: `
    const button=document.createElement('button'); window.__handlerTrace=[];
    Object.defineProperty(button,'location',{
      get(){window.__handlerTrace.push('get');return 'local';},
      set(value){window.__handlerTrace.push('set:'+value);}
    });
    button.setAttribute('onclick', ${JSON.stringify("const eval=window.eval; eval(\"location='value'\")")});
    document.body.appendChild(button); button.click();
    window.__evalResult={ok:true,value:window.__handlerTrace};`,
  directSyntax: `
    function syntax() {
      let value = 0; const trace = [], __spreadValue = 1;
      window.__spreadValue = 100;
      const empty = eval() === undefined, emptySpread = eval(...[]) === undefined;
      const extra = eval('value += 1', (trace.push(value), 'ignored'));
      let spread, variableSpread;
      try { spread = eval(...['__spreadValue += 2', (trace.push(value), 'ignored')]); }
      catch (error) { spread = error.name; }
      const spaced = eval /* retained comment */ ('value += 4');
      const parenthesized = ((eval))('value += 8');
      const input = ['__spreadValue += 16'];
      try { variableSpread = eval(...input); } catch (error) { variableSpread = error.name; }
      const trailingSpread = eval('value += 16', ...[]);
      return { empty, emptySpread, values: [extra, spread, spaced, parenthesized, variableSpread, trailingSpread],
        value, trace, localSpread: __spreadValue, globalSpread: window.__spreadValue };
    }
    window.__evalResult = { ok: true, value: syntax() };`,
  navigation: `
    const query = new URL(location.href).searchParams, mode = query.get('mode');
    if (query.get('done') === '1') window.__evalResult = { ok: true, value: { done: true, path: location.pathname, mode } };
    else {
      const destination = '/dir/page?case=navigation&done=1&mode=' + mode;
      if (mode === 'direct') eval('location = ' + JSON.stringify(destination));
      else (0, eval)('location.assign(' + JSON.stringify(destination) + ')');
    }`,
  csp: `
    const object = { toString() { throw new Error('must not convert'); } };
    let direct, indirect;
    try { eval('1+2'); } catch (error) { direct = error.name; }
    try { (0, eval)('1+2'); } catch (error) { indirect = error.name; }
    function custom(eval) { return eval('location.pathname'); }
    window.__evalResult = { ok: true, value: { direct, indirect, object: eval(object) === object,
      custom: custom(value => value) } };`,
};

let browser, server, origin;

before(async () => {
  server = http.createServer((req, res) => {
    const requestURL = new URL(req.url, origin);
    if (requestURL.pathname.startsWith('/gate/compat/')) return serveCompat(requestURL.pathname, res);
    const scenario = requestURL.searchParams.get('case'), source = scenarios[scenario];
    const proxied = requestURL.pathname === prefix + 'dir/page';
    if (!source || (!proxied && requestURL.pathname !== '/dir/page')) { res.writeHead(404); return res.end(); }
    // A try block catches errors without adding a var scope.
    let html = '<!doctype html><html><head><title>eval</title></head><body><script nonce="eval-test">try {\n' + source +
      '\n} catch (error) { window.__evalResult = { ok: false, name: error.name, message: error.message }; }</script></body></html>';
    if (scenario === 'csp') res.setHeader('content-security-policy', csp);
    if (proxied) {
      const runtimeModuleURL = origin + '/gate/compat/runtime.mjs';
      const config = JSON.stringify({ scope: origin + prefix, runtimeModuleURL }).replaceAll('"', '&quot;');
      const bootstrap = '<script data-pt-internal src="/gate/compat/compiler.js"></script>' +
        `<script data-pt-internal src="/gate/compat/runtime.js" data-config="${config}"></script>`;
      try {
        html = toolkit.rewriteHTML(html, { url: origin + '/dir/page' + requestURL.search,
          scope: origin + prefix, bootstrap, runtimeModuleURL, contentSecurityPolicy: scenario === 'csp' ? csp : '' });
      } catch (error) { res.writeHead(500, { 'content-type': 'text/plain' }); return res.end(String(error)); }
    }
    res.setHeader('content-type', 'text/html'); res.end(html);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  browser = await browserType.launch({ executablePath: browserName === 'chromium'
    ? process.env.CHROMIUM_EXECUTABLE_PATH || undefined : undefined, headless: true });
});

after(async () => {
  if (browser) await browser.close();
  if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});

async function compare(t, scenario, expected, extraQuery = '') {
  const results = [];
  for (const mount of ['/', prefix]) {
    const page = await browser.newPage(); t.after(() => page.close());
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    const response = await page.goto(origin + mount + 'dir/page?case=' + scenario + extraQuery);
    // Firefox can return null from goto when a script navigates immediately.
    if (response) assert.equal(response.status(), 200, 'failed to serve the app script. Response body ' + (response.status() === 200 ? '' : await response.text()));
    if (scenario === 'csp') assert.equal(response.headers()['content-security-policy'], csp);
    await page.waitForFunction(() => Object.hasOwn(window, '__evalResult'), null, { timeout: 5000 });
    const value = await page.evaluate(() => window.__evalResult);
    if (mount === '/') assert.deepEqual(value, { ok: true, value: typeof expected === 'function' ? expected(value.value) : expected },
      'unexpected direct browser result');
    results.push(value);
    assert.equal(new URL(page.url()).pathname, mount + 'dir/page', 'the browser URL must stay under the mount');
    assert.deepEqual(errors, [], 'uncaught app error');
  }
  assert.deepEqual(results[1], results[0], 'rewriting must preserve eval semantics');
}

test('eval preserves completion values and script-level var declarations', t => compare(t, 'completion', {
  simple: 3, sequence: 2, block: 7, declaration: true, empty: true, introduced: 11,
}));

test('direct eval preserves lexical reads and writes, arguments, this and strict mode', t => compare(t, 'localScope', {
  local: { counter: 3, result: 'local:3' },
  receiver: { argument: 'argument', receiver: true, path: '/dir/page' },
  strict: { value: 2, leaked: false, path: '/dir/page', receiver: true },
}));

test('static references resolve local location and window bindings introduced by eval', t => compare(t, 'introducedBindings', {
  introduced: { path: '/eval-local', marker: 'eval-window', again: '/eval-local' }, existing: '/changed', strictSource: true,
}));

test('eval leaves non-string inputs unchanged and preserves thrown values', t => compare(t, 'valuesAndErrors', {
  object: true, indirectObject: true, boxed: true, symbol: true, number: 42, nullValue: null, undefinedValue: true,
  conversions: 0, thrownIdentity: true, syntax: 'SyntaxError', range: 'RangeError',
}));

test('indirect, member, aliased and optional eval use global scope and app URLs', t => compare(t, 'indirectScope', {
  comma: 'global', member: 'global', alias: 'global', optional: 'global', path: '/dir/page', introduced: 9,
}));

test('custom eval receives the original arguments even when argument evaluation rebinds it', t => compare(t, 'customCallees', {
  shadowed: 'location.pathname', member: 'location.pathname', reads: 1, calls: 1,
  selected: '/dir/page', factoryCalls: 1, rebound: { result: 3, custom: 'custom:location.pathname' },
}));

test('a self-replacing eval getter runs once and its callee gets the original arguments', t => compare(t, 'calleeGetter', {
  returned: 'location.pathname', reads: 1, argumentsRead: 1, native: 3,
}));

test('arrows in eval branches preserve locals in later functions, defaults and nested eval', t => compare(t, 'branchScopes', {
  local: 5, parameter: 7, nested: 9,
}));

test('eval fallback preserves hidden and equal-valued bindings, parameters and closure writes', t => compare(t, 'nativeFallback', [
  'local', 'same-object', 4, 6, 'same', 8,
]));

test('local writes in opaque eval leave navigation intact on the next call', t => compare(t, 'activationNavigation', 'local'));

test('dynamic bindings preserve inferred names, identity, short-circuiting and updates', t => compare(t, 'bindingOperations', {
  values: [2,5,5,5,7], trace: ['set','add'], names: ['location','location','location','location'], same: true,
}));

test('eval in event handlers respects implicit scope without probing accessors', t => compare(t, 'handlerEval', ['set:value']));

test('eval preserves calls with missing, extra or spread arguments, comments and parentheses', t => compare(t, 'directSyntax', native => {
  const direct = native.values[1] === 'TypeError';
  return { empty: true, emptySpread: true, values: direct ? [1, 'TypeError', 5, 13, 'TypeError', 29] : [1, 102, 5, 13, 118, 29],
    value: 29, trace: [0, 1], localSpread: 1, globalSpread: direct ? 100 : 118 };
}));

test('direct and indirect eval navigation stays under the mount', async t => {
  for (const mode of ['direct', 'indirect']) await t.test(mode, t => compare(t, 'navigation', {
    done: true, path: '/dir/page', mode,
  }, '&mode=' + mode));
});

test('CSP blocks string eval while preserving non-string inputs and custom calls', t => compare(t, 'csp', {
  direct: 'EvalError', indirect: 'EvalError', object: true, custom: 'location.pathname',
}));
