// Compare direct and rewritten scripts using results collected in the browser.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { chromium } = require('playwright');

const { toolkit, serveCompat } = require('./compat.cjs');
const prefix = '/gate/proxy/3000/';
const csp = "script-src 'self' 'nonce-execution-test'; object-src 'none'";
const scenarios = {
  staticHandlers: {
    html: `<a id="outside" href="/should-not-navigate" onclick="window.handlerValues.outside = {path: location.pathname, receiver: this.id, event: event.type}; return false;">outside</a>
      <form><input name="location" value="form-shadow"><button id="inside" onclick="window.handlerValues.shadow = {same: location === this.form.elements.namedItem('location'), value: location.value}; return false;">inside</button></form>`,
    body: `
      window.handlerValues = { prevented: [] };
      document.addEventListener('click', event => handlerValues.prevented.push(event.defaultPrevented));
      document.getElementById('outside').click();
      document.getElementById('inside').click();
      return handlerValues;`,
  },
  dynamicHandlers: {
    body: `
      window.handlerValues = { prevented: [] };
      document.addEventListener('click', event => handlerValues.prevented.push(event.defaultPrevented));
      const link = document.createElement('a'); link.id = 'attribute'; link.href = '/should-not-navigate';
      link.setAttribute('onclick', 'window.handlerValues.attribute={path:location.pathname,receiver:this.id,event:event.type};return false;');
      document.body.appendChild(link); link.click();
      const holder = document.createElement('div');
      holder.innerHTML = '<a id="fragment" href="/should-not-navigate" onclick="window.handlerValues.fragment={path:location.pathname,receiver:this.id,event:event.type};return false;">fragment</a>';
      document.body.appendChild(holder); holder.firstChild.click();
      return handlerValues;`,
  },
  capturedHandlers: {
    html: `<form id="form-a"><input name="location" value="A"><button id="moving" onclick="return {value:location.value,receiver:this.id,event:event.type,path:window.location.pathname};">move</button>
      <button id="writing" onclick="location='shadow-write';return {value:location,path:window.location.pathname};">write</button></form>
      <form id="form-b"><input name="location" value="B"></form><button id="other">other</button>`,
    body: `
      const first = document.getElementById('form-a'), second = document.getElementById('form-b');
      const moving = document.getElementById('moving'), extracted = moving.onclick;
      second.appendChild(moving);
      const read = extracted.call(document.getElementById('other'), new Event('click'));
      const writing = document.getElementById('writing'); writing.location = 'initial';
      const write = writing.onclick(new Event('click'));
      return { read, write, shadow: writing.location, input: first.elements.namedItem('location').value };`,
  },
  handlerNavigation: {
    html: `<button id="navigate" onclick="location='/dir/page?case=handlerNavigation&done=1';">navigate</button>`,
    body: `
      if (new URL(location.href).searchParams.get('done') === '1') return { done: true, path: location.pathname };
      document.getElementById('navigate').click();
      await new Promise(() => {});`,
  },
  bodyErrorHandler: {
    bodyAttributes: `onerror="window.errorValues={message:event,source:source,line:lineno,column:colno,same:error===window.errorMarker,receiver:this===window,args:arguments.length};return true;"`,
    body: `
      window.errorMarker = {};
      const event = new ErrorEvent('error', { message: 'failure', filename: '/source.js', lineno: 7, colno: 9,
        error: errorMarker, cancelable: true });
      const dispatched = window.dispatchEvent(event);
      return { ...errorValues, dispatched, prevented: event.defaultPrevented };`,
  },
  handlerReactions: {
    body: `
      window.reactionValues = [];
      window.svgExecutions = 0;
      let reactions = 0, conversions = 0;
      const onceReactions = [];
      customElements.define('execution-probe', class extends HTMLElement {
        static get observedAttributes() { return ['onclick', 'once']; }
        attributeChangedCallback(name, oldValue, newValue) {
          if (name === 'once') onceReactions.push(newValue);
          else { reactions++; this.click(); }
        }
      });
      const element = document.createElement('execution-probe'); element.id = 'reaction'; document.body.appendChild(element);
      element.setAttribute('onclick', { toString() {
        conversions++; return 'window.reactionValues.push({path:location.pathname,receiver:this.id});';
      } });
      const raw = 'location.pathname';
      const ordinary = document.createElement('div'); ordinary.setAttribute('once', raw);
      element.setAttribute('once', raw);
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      const svgSource = 'window.svgExecutions++;'; svg.setAttribute('onClick', svgSource);
      svg.dispatchEvent(new Event('click'));
      return { reactions, conversions, values: reactionValues,
        ordinary: ordinary.getAttribute('once'), onceReactions,
        svg: { original: svg.getAttribute('onClick') === svgSource, noLowercase: svg.getAttribute('onclick') === null,
          executions: svgExecutions } };`,
  },
  classicScripts: {
    body: `
      window.scriptLog = [{ label: 'before' }];
      const source = label => 'window.scriptLog.push({label:' + JSON.stringify(label) + ',path:location.pathname});';
      function insert(label, prepare) {
        const script = document.createElement('script'); prepare(script, source(label));
        document.body.appendChild(script); return script;
      }
      const first = insert('text', (script, code) => { script.text = code; });
      insert('textContent', (script, code) => { script.textContent = code; });
      insert('text-node', (script, code) => script.appendChild(document.createTextNode(code)));
      insert('append-text', (script, code) => script.append(code));
      const firstText = first.firstChild, originalData = firstText.data;
      const observer = new MutationObserver(() => {});
      observer.observe(first, { subtree: true, characterData: true, characterDataOldValue: true });
      first.remove(); document.body.appendChild(first);
      const move = { records: observer.takeRecords().length, sameNode: first.firstChild === firstText,
        unchanged: firstText.data === originalData };
      observer.disconnect();
      first.textContent = source('must-not-run'); first.remove(); document.body.appendChild(first);
      scriptLog.push({ label: 'after' });
      return { log: scriptLog, move };`,
  },
  moduleScript: {
    body: `
      window.moduleExecutions = 0;
      const script = document.createElement('script'); script.type = 'module';
      script.textContent = 'globalThis.moduleExecutions++;globalThis.moduleValue={path:location.pathname,topLevel:this===undefined};export const value=1;globalThis.completeModule();';
      await new Promise((resolve, reject) => {
        window.completeModule = resolve; script.onerror = () => reject(new Error('Module did not execute'));
        document.body.appendChild(script);
      });
      script.remove(); document.body.appendChild(script);
      return { ...moduleValue, executions: moduleExecutions };`,
  },
  inertScripts: {
    body: `
      window.unexpectedExecution = false;
      const json = document.createElement('script'); json.type = 'application/json';
      const data = '{"path":"location.pathname","module":"export default 1"}';
      json.textContent = data; document.body.appendChild(json);
      const plain = document.createElement('script'); plain.type = 'text/plain';
      const code = 'window.unexpectedExecution=true;'; plain.text = code; document.body.appendChild(plain);
      const nodes = {};
      for (const [name, type, parts, external] of [
        ['json', 'application/json', ['{"answer":', '42}']],
        ['plain', 'text/plain', ['plain-', 'data']],
        ['external', '', ['ignored-A', 'ignored-B'], true],
        ['unchanged', '', ['void ', '0;']],
      ]) {
        const script = document.createElement('script'); script.type = type;
        if (external) script.src = '/noop.js';
        const original = parts.map(value => document.createTextNode(value)); script.append(...original);
        const observer = new MutationObserver(() => {});
        observer.observe(script, { subtree: true, characterData: true, characterDataOldValue: true });
        const snapshot = () => ({ parts: original.map(node => node.data),
          identities: script.childNodes.length === original.length && Array.from(script.childNodes).every((node, index) => node === original[index]),
          records: observer.takeRecords().map(record => record.oldValue) });
        document.body.appendChild(script);
        const inserted = snapshot();
        const tail = document.createTextNode(' '); original.push(tail); script.appendChild(tail);
        nodes[name] = { inserted, appended: snapshot() }; observer.disconnect();
      }
      window.restorationCount = 0;
      const prepared = document.createElement('script');
      prepared.append(document.createTextNode('window.restorationCount++;'),
        document.createTextNode('window.restorationPath=location.pathname;'));
      document.body.appendChild(prepared); prepared.remove();
      const changedParts = ['window.restorationCount+=2;', 'window.restorationPath=location.pathname+"?changed";'];
      const changedNodes = changedParts.map(value => document.createTextNode(value));
      prepared.replaceChildren(...changedNodes); document.body.appendChild(prepared);
      const changedSource = prepared.text === changedParts.join('');
      prepared.type = 'text/plain'; prepared.remove(); document.body.appendChild(prepared);
      const restored = { changedSource, parts: changedNodes.map(node => node.data),
        identities: prepared.childNodes.length === changedNodes.length && changedNodes.every((node, index) => prepared.childNodes[index] === node),
        text: prepared.text === changedParts.join(''), count: restorationCount, path: restorationPath };
      window.partialCount = 0;
      const stopper = document.createElement('script'); stopper.text = 'document.getElementById("delayed").remove();';
      const delayed = document.createElement('script'); delayed.id = 'delayed';
      delayed.append(document.createTextNode('window.partialPath=location.pathname;'), document.createTextNode('window.partialCount+=1;'));
      document.body.append(stopper, delayed);
      const before = { count: partialCount, detached: !delayed.isConnected };
      delayed.lastChild.data = 'window.partialCount+=2;'; document.body.append(delayed);
      const partial = { before, count: partialCount, path: partialPath };
      return { json: json.textContent === data, plain: plain.text === code, executed: unexpectedExecution, nodes, restored, partial };`,
  },
  connectedScripts: {
    html: '<script id="slot"></script>',
    body: `
      window.connectedLog = [];
      const source = label => 'window.connectedLog.push({label:' + JSON.stringify(label) + ',path:location.pathname});';
      const operations = {
        text: (node, code) => { node.text = code; },
        textContent: (node, code) => { node.textContent = code; },
        innerText: (node, code) => { node.innerText = code.replace('path:', '\\npath:'); },
        innerHTML: (node, code) => { node.innerHTML = code; },
        append: (node, code) => node.append(code),
        replaceChildren: (node, code) => node.replaceChildren(code),
      };
      const results = {};
      for (const [label, operation] of Object.entries(operations)) results[label] = await capture(() => {
        const node = document.createElement('script'); document.body.appendChild(node);
        operation(node, source(label));
        const executions = connectedLog.filter(item => item.label === label);
        return { count: executions.length, path: executions[0]?.path, nodes: Array.from(node.childNodes, child => child.nodeType) };
      });
      results.initialSlot = await capture(() => {
        const node = document.getElementById('slot'); node.appendChild(document.createTextNode(source('initialSlot')));
        const executions = connectedLog.filter(item => item.label === 'initialSlot');
        return { count: executions.length, path: executions[0]?.path, nodes: Array.from(node.childNodes, child => child.nodeType) };
      });
      return results;`,
  },
  scriptNodeMutations: {
    body: `
      window.mutationLog = [];
      const source = label => 'window.mutationLog.push({label:' + JSON.stringify(label) + ',path:location.pathname});';
      return {
        repeated: await capture(() => {
          const script = document.createElement('script'); document.body.appendChild(script);
          const node = document.createTextNode(source('repeated')); script.replaceChildren(node, node);
          return { executions: mutationLog.filter(item => item.label === 'repeated'), nodes: script.childNodes.length,
            identity: script.firstChild === node };
        }),
        moved: await capture(() => {
          const script = document.createElement('script'); script.type = 'text/plain';
          const node = document.createTextNode(source('moved')); script.append(node, document.createComment('tail'));
          document.body.appendChild(script); script.type = 'text/javascript'; script.appendChild(node);
          return { executions: mutationLog.filter(item => item.label === 'moved'), nodes: script.childNodes.length,
            identity: script.lastChild === node };
        }),
        invalid: await capture(() => {
          const script = document.createElement('script'); script.text = source('invalid'); document.body.appendChild(script);
          const original = script.text, data = script.firstChild.data;
          const incoming = document.createTextNode('replacement'), reference = document.createTextNode('foreign');
          let error;
          try { script.insertBefore(incoming, reference); } catch (caught) { error = caught.name; }
          return { error, text: script.text === original, data: script.firstChild.data === data,
            incoming: incoming.data, count: mutationLog.filter(item => item.label === 'invalid').length };
        }),
        failedInsertions: await capture(() => {
          const results = {};
          for (const [name, insert] of Object.entries({ append: script => document.body.append(script, Symbol()),
            replace: script => document.body.replaceChild(script, null) })) {
            const script = document.createElement('script'), raw = source(name);
            const node = document.createTextNode(raw); script.appendChild(node);
            let error;
            try { insert(script); } catch (caught) { error = caught.name; }
            results[name] = { error, data: node.data === raw, text: script.text === raw,
              detached: script.parentNode === null, count: mutationLog.filter(item => item.label === name).length };
          }
          return results;
        }),
      };`,
  },
  scriptLifecycle: {
    body: `
      window.lifecycleLog = [];
      const source = label => 'window.lifecycleLog.push({label:' + JSON.stringify(label) + ',path:location.pathname});';
      const finalJSON = document.createElement('script'); finalJSON.type = 'text/javascript';
      const jsonText = source('final-json'); finalJSON.text = jsonText; finalJSON.type = 'application/json';
      document.body.appendChild(finalJSON);
      const remounted = document.createElement('script'); remounted.type = 'application/json'; remounted.text = source('remounted');
      document.body.appendChild(remounted); remounted.type = 'text/javascript';
      const beforeRemount = lifecycleLog.length;
      remounted.remove(); document.body.appendChild(remounted);
      const holder = document.createElement('div');
      holder.innerHTML = '<script>' + source('inert') + '</scr' + 'ipt>';
      document.body.appendChild(holder); document.body.appendChild(holder.firstChild);
      const outer = document.createElement('script');
      outer.text = source('outer-start') + 'const nested=document.createElement("script");nested.text=' +
        JSON.stringify(source('inner')) + ';document.body.appendChild(nested);' + source('outer-end');
      document.body.appendChild(outer);
      return { finalJSON: finalJSON.text === jsonText, beforeRemount, log: lifecycleLog };`,
  },
  functionEntrances: {
    body: `
      const Alias = Function;
      const escaped = (function () {}).constructor;
      return {
        call: await capture(() => Function('return location.pathname')()),
        construct: await capture(() => new Function('return location.pathname')()),
        alias: await capture(() => Alias('return location.pathname')()),
        constructor: await capture(() => escaped('return location.pathname')()),
        arrowConstructor: await capture(() => (() => {}).constructor('return location.pathname')()),
      };`,
  },
  functionSemantics: {
    body: `
      return {
        bindings: await capture(() => ({
          defaults: Function('location = "/default"', 'value = location', 'return [location,value]')(),
          parameter: Function('location', 'return location')('/parameter'),
          local: Function('const location={pathname:"/local"};return location.pathname')(),
          namedEval: Function('const eval=value=>value*2;return eval(3)')(),
          globalDefault: Function('value = location.pathname', 'return value')(),
        })),
        strict: await capture(() => Function('"use strict";return {receiver:this===undefined,path:location.pathname,argument:arguments[0],count:arguments.length,newTarget:new.target===undefined};')('value')),
        newTarget: await capture(() => {
          const Constructor = Function('this.target=new.target;this.path=location.pathname;');
          const value = new Constructor();
          return { target: value.target === Constructor, instance: value instanceof Constructor, path: value.path };
        }),
        conversion: await capture(() => {
          const order = [];
          const callable = Function({ toString() { order.push('parameter'); return 'value'; } },
            { toString() { order.push('body'); return 'return value'; } });
          return { order, value: callable('argument') };
        }),
        strictSyntax: await capture(() => Function('value', 'value', '"use strict";return value')),
        execution: await capture(() => {
          window.constructorExecutions = 0;
          const callable = Function('window.constructorExecutions++;');
          const before = constructorExecutions; callable();
          return { before, after: constructorExecutions };
        }),
      };`,
  },
  functionKinds: {
    body: `
      const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
      const GeneratorFunction = Object.getPrototypeOf(function* () {}).constructor;
      const AsyncGeneratorFunction = Object.getPrototypeOf(async function* () {}).constructor;
      return {
        async: await capture(async () => await new AsyncFunction('return location.pathname')()),
        generator: await capture(() => {
          const iterator = GeneratorFunction('yield location.pathname;return arguments[0]')('end');
          return [iterator.next(), iterator.next()];
        }),
        asyncGenerator: await capture(async () => {
          const iterator = AsyncGeneratorFunction('yield location.pathname;return arguments[0]')('end');
          return [await iterator.next(), await iterator.next()];
        }),
      };`,
  },
  functionReflection: {
    body: `
      const order = [];
      const Target = function () {}, expectedPrototype = Target.prototype;
      const target = new Proxy(Target, { get(object, key, receiver) {
        if (key === 'prototype') order.push('prototype'); return Reflect.get(object, key, receiver);
      } });
      const callable = Reflect.construct(Function, [
        { toString() { order.push('parameter'); return 'value'; } },
        { toString() { order.push('body'); return 'return location.pathname + value;'; } },
      ], target);
      class Derived extends Function {}
      const derived = new Derived('return location.pathname');
      return { order, value: callable('?value'), prototype: Object.getPrototypeOf(callable) === expectedPrototype,
        subclass: derived instanceof Derived, derived: derived(),
        source: Function.prototype.toString.call(callable), derivedSource: derived.toString() };
    `,
  },
  cspOrder: {
    policy: true,
    body: `
      const order = [];
      const target = new Proxy(function () {}, { get(object, key, receiver) {
        if (key === 'prototype') order.push('prototype'); return Reflect.get(object, key, receiver);
      } });
      let error;
      try { Reflect.construct(Function, [
        { toString() { order.push('parameter'); return 'value'; } },
        { toString() { order.push('body'); return 'return value;'; } },
      ], target); } catch (caught) { error = caught.name; }
      return { order, error };`,
  },
  csp: {
    body: `
      const constructors = [Function, (function () {}).constructor,
        Object.getPrototypeOf(async function () {}).constructor,
        Object.getPrototypeOf(function* () {}).constructor,
        Object.getPrototypeOf(async function* () {}).constructor];
      return constructors.map(Constructor => {
        try { Constructor('return 1'); return 'allowed'; } catch (error) { return error.name; }
      });`,
  },
};

let browser, server, origin;

before(async () => {
  server = http.createServer((req, res) => {
    const requestURL = new URL(req.url, origin);
    if (['/noop.js', prefix + 'noop.js'].includes(requestURL.pathname)) {
      res.setHeader('content-type', 'application/javascript'); return res.end('void 0;');
    }
    if (requestURL.pathname.startsWith('/gate/compat/')) return serveCompat(requestURL.pathname, res);
    const name = requestURL.searchParams.get('case'), scenario = scenarios[name];
    const proxied = requestURL.pathname === prefix + 'dir/page';
    if (!scenario || (!proxied && requestURL.pathname !== '/dir/page')) { res.writeHead(404); return res.end(); }
    const source = `(async function () {
      async function capture(operation) {
        try { return { ok: true, value: await operation() }; }
        catch (error) { return { ok: false, name: error.name }; }
      }
      ${scenario.body}
    })().then(value => { window.__executionResult = { ok: true, value }; },
      error => { window.__executionResult = { ok: false, name: error.name, message: error.message }; });`;
    let html = '<!doctype html><html><head><title>execution</title></head><body ' + (scenario.bodyAttributes || '') + '>' +
      (scenario.html || '') + '<script nonce="execution-test">' + source + '</script></body></html>';
    const policy = scenario.policy || name === 'csp';
    if (policy) res.setHeader('content-security-policy', csp);
    if (proxied) {
      const runtimeModuleURL = origin + '/gate/compat/runtime.mjs';
      const config = JSON.stringify({ scope: origin + prefix, runtimeModuleURL }).replaceAll('"', '&quot;');
      const bootstrap = '<script data-pt-internal src="/gate/compat/compiler.js"></script>' +
        `<script data-pt-internal src="/gate/compat/runtime.js" data-config="${config}"></script>`;
      try {
        html = toolkit.rewriteHTML(html, { url: origin + '/dir/page' + requestURL.search,
          scope: origin + prefix, bootstrap, runtimeModuleURL, contentSecurityPolicy: policy ? csp : '' });
      } catch (error) {
        res.writeHead(500, { 'content-type': 'text/plain' }); return res.end(String(error));
      }
    }
    res.setHeader('content-type', 'text/html'); res.end(html);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE_PATH || undefined, headless: true });
});

after(async () => {
  if (browser) await browser.close();
  if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});

async function compare(t, scenario, expected) {
  const results = [];
  for (const mount of ['/', prefix]) {
    const page = await browser.newPage(); t.after(() => page.close());
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const response = await page.goto(origin + mount + 'dir/page?case=' + scenario);
    assert.equal(response.status(), 200, 'failed to serve fixture script');
    if (scenario === 'csp' || scenarios[scenario].policy) assert.equal(response.headers()['content-security-policy'], csp);
    await page.waitForFunction(() => Object.hasOwn(window, '__executionResult'), null, { timeout: 5000 });
    results.push({ result: await page.evaluate(() => window.__executionResult), errors });
    assert.equal(new URL(page.url()).pathname, mount + 'dir/page', 'canceling the event must preserve the browser URL');
  }
  assert.deepEqual(results[0].result, { ok: true, value: expected }, 'unexpected direct browser result');
  assert.deepEqual(results[1].result, results[0].result, 'rewritten script differs from direct execution. Page errors ' + results[1].errors.join('; '));
}

const success = value => ({ ok: true, value });

test('inline handlers preserve URLs, this, event, return false and named form bindings', t => compare(t, 'staticHandlers', {
  prevented: [true, true], outside: { path: '/dir/page', receiver: 'outside', event: 'click' },
  shadow: { same: true, value: 'form-shadow' },
}));

test('setAttribute and innerHTML handlers share an execution environment', t => compare(t, 'dynamicHandlers', {
  prevented: [true, true], attribute: { path: '/dir/page', receiver: 'attribute', event: 'click' },
  fragment: { path: '/dir/page', receiver: 'fragment', event: 'click' },
}));

test('moving an element or borrowing its handler preserves the captured form scope', t => compare(t, 'capturedHandlers', {
  read: { value: 'A', receiver: 'other', event: 'click', path: '/dir/page' },
  write: { value: 'shadow-write', path: '/dir/page' }, shadow: 'shadow-write', input: 'A',
}));

test('bare location assignments in handlers stay under the mount', t => compare(t, 'handlerNavigation', {
  done: true, path: '/dir/page',
}));

test('body onerror preserves its five arguments and cancellation by return true', t => compare(t, 'bodyErrorHandler', {
  message: 'failure', source: '/source.js', line: 7, column: 9, same: true,
  receiver: true, args: 5, dispatched: false, prevented: true,
}));

test('handlers are ready before synchronous custom element reactions and attributes convert once', t => compare(t, 'handlerReactions', {
  reactions: 1, conversions: 1, values: [{ path: '/dir/page', receiver: 'reaction' }],
  ordinary: 'location.pathname', onceReactions: ['location.pathname'],
  svg: { original: true, noLowercase: true, executions: 0 },
}));

test('dynamic classic scripts run in order and moving a prepared script preserves its text', t => compare(t, 'classicScripts', {
  log: [{ label: 'before' }, ...['text', 'textContent', 'text-node', 'append-text'].map(label => ({ label, path: '/dir/page' })),
    { label: 'after' }],
  move: { records: 0, sameNode: true, unchanged: true },
}));

test('dynamic modules preserve module semantics and run once', t => compare(t, 'moduleScript', {
  path: '/dir/page', topLevel: true, executions: 1,
}));

test('unmodified scripts retain text nodes, node identity and mutation records', t => compare(t, 'inertScripts', {
  json: true, plain: true, executed: false,
  nodes: Object.fromEntries(Object.entries({ json: ['{"answer":', '42}'], plain: ['plain-', 'data'],
    external: ['ignored-A', 'ignored-B'], unchanged: ['void ', '0;'] }).map(([name, parts]) => [name, {
      inserted: { parts, identities: true, records: [] },
      appended: { parts: [...parts, ' '], identities: true, records: [] },
    }])),
  restored: { changedSource: true, parts: ['window.restorationCount+=2;', 'window.restorationPath=location.pathname+"?changed";'],
    identities: true, text: true, count: 1, path: '/dir/page' },
  partial: { before: { count: 0, detached: true }, count: 2, path: '/dir/page' },
}));

test('editing an empty connected script preserves execution timing and multiline structure', t => compare(t, 'connectedScripts',
  Object.fromEntries(['text', 'textContent', 'innerText', 'innerHTML', 'append', 'replaceChildren', 'initialSlot'].map(name =>
    [name, success({ count: 1, path: '/dir/page', nodes: name === 'innerText' ? [3, 1, 3] : [3] })]))));

test('script edits move existing text nodes and failed insertions preserve text', t => compare(t, 'scriptNodeMutations', {
  repeated: success({ executions: [{ label: 'repeated', path: '/dir/page' }], nodes: 1, identity: true }),
  moved: success({ executions: [{ label: 'moved', path: '/dir/page' }], nodes: 2, identity: true }),
  invalid: success({ error: 'NotFoundError', text: true, data: true, incoming: 'replacement', count: 1 }),
  failedInsertions: success(Object.fromEntries(['append', 'replace'].map(name =>
    [name, { error: 'TypeError', data: true, text: true, detached: true, count: 0 }]))),
}));

test('script execution respects final type, lifecycle and synchronous nested insertion order', t => compare(t, 'scriptLifecycle', {
  finalJSON: true, beforeRemount: 0,
  log: ['remounted', 'outer-start', 'inner', 'outer-end'].map(label => ({ label, path: '/dir/page' })),
}));

test('Function calls, constructors and aliases share the same app URL', t => compare(t, 'functionEntrances', {
  call: success('/dir/page'), construct: success('/dir/page'), alias: success('/dir/page'),
  constructor: success('/dir/page'), arrowConstructor: success('/dir/page'),
}));

test('Function preserves parameter scope, strict mode, arguments, new.target, coercion and call count', t => compare(t, 'functionSemantics', {
  bindings: success({ defaults: ['/default', '/default'], parameter: '/parameter', local: '/local', namedEval: 6, globalDefault: '/dir/page' }),
  strict: success({ receiver: true, path: '/dir/page', argument: 'value', count: 1, newTarget: true }),
  newTarget: success({ target: true, instance: true, path: '/dir/page' }),
  conversion: success({ order: ['parameter', 'body'], value: 'argument' }),
  strictSyntax: { ok: false, name: 'SyntaxError' }, execution: success({ before: 0, after: 1 }),
}));

test('async and generator constructors preserve iteration and promise behavior', t => compare(t, 'functionKinds', {
  async: success('/dir/page'),
  generator: success([{ value: '/dir/page', done: false }, { value: 'end', done: true }]),
  asyncGenerator: success([{ value: '/dir/page', done: false }, { value: 'end', done: true }]),
}));

test('Function preserves subclasses, newTarget.prototype reads and original source', t => compare(t, 'functionReflection', {
  order: ['parameter', 'body', 'prototype'], value: '/dir/page?value', prototype: true, subclass: true, derived: '/dir/page',
  source: 'function anonymous(value\n) {\nreturn location.pathname + value;\n}',
  derivedSource: 'function anonymous(\n) {\nreturn location.pathname\n}',
}));

test('CSP rejection preserves argument conversion and newTarget access order', t => compare(t, 'cspOrder', {
  order: ['parameter', 'body'], error: 'EvalError',
}));

test('CSP blocks all Function constructors without unsafe-eval', t => compare(t, 'csp', Array(5).fill('EvalError')));
