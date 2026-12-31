import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { createHash } from 'node:crypto';
import { parse } from 'acorn';
import { analyze } from 'eslint-scope';
import { protectedImports, rewriteJavaScript, rewriteWorkerImports, rewriteDataWorker } from './javascript.js';
import { createAddressSpace, withRootContext } from '../address.ts';
import { lowerOptionalChains } from './chains.js';
import { embedSources, originalSource } from './function-source.js';

const options = { url: 'https://app.test/dir/main.js', scope: 'https://app.test/gate/proxy/3000/',
  runtimeModuleURL: 'https://app.test/gate/compat/runtime.mjs' };

test('Worker imports use the mounted root without changing native references or unrelated text', () => {
  const space = createAddressSpace(options.scope);
  const unchanged = `import './local.js'; import 'bare'; import('https://outside.test/x'); import('https://');
    const text = "import('/fake')";`;
  const input = `export * from '/leaf.js'; await import('../../leaf.js'); ` + unchanged;
  const leaf = JSON.stringify(options.scope + 'leaf.js');
  assert.equal(rewriteWorkerImports(input, space, options.url), `export * from ${leaf}; await import(${leaf}); ` + unchanged);
  for (const raw of ['data:text/javascript,postMessage(1?2:3)', 'data:text/javascript,%ff',
    'data:text/plain,import("https://app.test/leaf.js")', 'data:text/javascript,import("./leaf.js")']) {
    assert.equal(rewriteDataWorker(new URL(raw), space), raw);
  }
});

test('signed and compiled modules expose only static JS dependencies, without consuming the response', async () => {
  const source = `import './dep.mjs'; export * from '../next.mjs?x=%2f#one';
    import '/dir/dep.mjs'; import 'pkg'; import './config.json' with { type: 'json' }; import('./unused.mjs');`;
  const response = new Response(source);
  const pin = (name, text) => name + '-' + createHash(name).update(text).digest('base64');
  const read = pins => protectedImports(response, pins, options.url);
  const weak = pin('sha256', source), strong = pin('sha512', source);
  assert.deepEqual(await read(weak + ' ' + pin('sha512', source + ' ')), []);
  assert.deepEqual(await read(strong + ' unknown'), []);
  const expected = ['https://app.test/dir/dep.mjs', 'https://app.test/next.mjs?x=%2f#one'];
  assert.deepEqual(await read(weak + ' ' + strong), expected);
  assert.equal(await response.text(), source);
  let requests;
  rewriteJavaScript(source, { ...options, sourceType: 'auto', onImports: urls => { requests = urls; } });
  assert.deepEqual(requests, expected);
});

// Model only the reference operations used by the rewriter.
function ref(raw, receiver) {
  return {
    raw, receiver,
    get optional() { return raw == null ? undefined : this; },
    get value() { return raw; },
    get(key) { return ref(raw[key], raw); },
    read(reader) { return ref(reader(raw), raw); },
    call(args) { return ref(Reflect.apply(raw, receiver, args)); },
    delete(key, strict) {
      if (raw == null) throw new TypeError('null reference');
      const deleted = Reflect.deleteProperty(Object(raw), key);
      if (!deleted && strict) throw new TypeError('non-configurable property');
      return deleted;
    },
  };
}
function bindReference(reference) {
  if (reference == null) return undefined;
  if (typeof reference.raw !== 'function') return reference.raw;
  return (...args) => reference.call(args).value;
}
function callStubs() {
  let tail = [];
  return {
    callable: fn => fn,
    method(receiver, key) { const fn = receiver[key]; return (...args) => Reflect.apply(fn, receiver, args); },
    privateMethod(receiver, getter) { const fn = getter(receiver); return (...args) => Reflect.apply(fn, receiver, args); },
    bindCall: (fn, receiver) => (...args) => Reflect.apply(fn, receiver, args),
    invoke: (fn, receiver, args) => Reflect.apply(fn, receiver, args),
    evalCandidate: reader => reader(),
    canRewriteEval: () => true,
    isGlobalLocation: () => false,
    prepareDirectEval(candidate, args) { tail = args.slice(1); return { head: args[0] }; },
    takeEvalTail() { const result = tail; tail = []; return result; },
  };
}
function installGlobals(values) {
  const descriptors = Object.fromEntries(Object.keys(values).map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const [name, value] of Object.entries(values)) Object.defineProperty(globalThis, name, { value, writable: true, configurable: true });
  return () => {
    for (const [name, descriptor] of Object.entries(descriptors)) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  };
}
function execute(source, extra = {}) {
  const location = { pathname: '/logical' }, window = { location }, document = { URL: 'logical document' };
  const runtime = { ...callStubs(), window, document, location, wrap: value => value, value: value => value, ref, bindReference };
  const context = { result: undefined, window, document, location, self: window, __proxyToolkitRuntime: runtime, ...extra };
  // Writes must remain visible to subsequent native identifier reads.
  Object.defineProperty(runtime, 'location', { get: () => context.location, set: value => { context.location = value; } });
  const rewritten = rewriteJavaScript(source, options);
  vm.runInNewContext(rewritten, context);
  return { context, rewritten, runtime };
}
async function compareChains(source, expected) {
  const ast = parse(source, { ecmaVersion: 'latest', ranges: true });
  const parents = new WeakMap();
  (function walk(node, parent) {
    if (!node || typeof node.type !== 'string') return;
    parents.set(node, parent);
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) child.forEach(value => walk(value, node));
      else if (child && typeof child.type === 'string') walk(child, node);
    }
  })(ast);
  const scopes = analyze(ast, { ecmaVersion: 2024, sourceType: 'script', fallback: 'iteration' });
  const lowered = lowerOptionalChains(source, ast, parents, scopes, '__chainRuntime');
  const values = [];
  for (const code of [source, lowered]) {
    const context = { result: undefined, __chainRuntime: { ref, bindReference } };
    vm.runInNewContext(code, context);
    values.push(structuredClone(await context.result));
  }
  assert.deepEqual(values[0], expected, 'unexpected native result');
  assert.deepEqual(values[1], values[0], 'rewriting a chain must preserve evaluation order');
}

test('lowered callees retain lexical boundaries next to keywords in compact code', () => {
  const { context } = execute(`function select(s){switch(true){case/^ar/.test(s):return'AR'.toLowerCase();default:return/^x/.test(s)}}
    result=[select('ar'),select('x'),select('other')]`);
  assert.deepEqual(Array.from(context.result), ['ar', true, false]);
});

test('chain lowering preserves computed keys, spread, reference receivers and template identity', () => compareChains(`
  const order=[];
  const obj={
    method(...args){order.push('call');return [this===obj,...args]},
    tag(strings){return {owner:this===obj,strings}},
  };
  function owner(){order.push('owner');return obj}
  const key={toString(){order.push('key');return 'method'}};
  const called=owner()?.[key]((order.push('argument'),2),...[3]);
  const absent=null;
  absent?.[order.push('skipped-key')].anything;
  obj.missing?.(order.push('skipped-argument'));
  const grouped=(obj?.method)();
  function tagged(){return (obj?.tag)\`same\`}
  const one=tagged(),two=tagged();
  result={called,grouped,order,identity:(obj?.method)===obj.method,
    tagged:one.owner&&two.owner,template:one.strings===two.strings};
`, {
  called: [true, 2, 3], grouped: [true], order: ['owner', 'key', 'argument', 'call', 'call'],
  identity: true, tagged: true, template: true,
}));

test('chain deletion preserves strictness, does not read the last getter and executes call operands once', () => compareChains(`
  const frozen=Object.freeze({x:1});
  let reads=0,calls=0,keys=0;
  const accessor={get x(){reads++;return 1},method(){calls++}};
  function strict(){'use strict';try{delete frozen?.x}catch(error){return error.name}}
  class Strict {remove(){try{delete frozen?.x}catch(error){return error.name}}}
  result=[delete frozen?.x,strict(),new Strict().remove(),
    delete accessor?.x,reads,delete accessor?.method(),calls,
    delete null?.[keys++],keys];
`, [false, 'TypeError', 'TypeError', true, 0, true, 1, true, 0]));

test('module optional deletion retains implicit strict mode', async () => {
  const source = `const frozen=Object.freeze({x:1});
    let result;
    try{delete frozen?.x}catch(error){result=error.name}
    export default result;`;
  const runtimeModuleURL = 'data:text/javascript,export default globalThis.__chainModuleRuntime';
  const output = rewriteJavaScript(source, { ...options, sourceType: 'module', runtimeModuleURL });
  globalThis.__chainModuleRuntime = { ...callStubs(), ref, bindReference, value: value => value, wrap: value => value };
  try {
    const native = await import('data:text/javascript,' + encodeURIComponent(source));
    const rewritten = await import('data:text/javascript,' + encodeURIComponent(output));
    assert.equal(native.default, 'TypeError');
    assert.equal(rewritten.default, native.default);
  } finally { delete globalThis.__chainModuleRuntime; }
});

test('unclassified optional deletion follows the actual classic or module execution context', async () => {
  const source = `try { delete Object.freeze({x:1})?.x; globalThis.result='returned'; }
    catch(error) { globalThis.result=error.name; }`;
  const output = rewriteJavaScript(source, { ...options, sourceType: 'auto' });
  const runtime = { ...callStubs(), ref, bindReference, value: value => value, wrap: value => value };
  const context = { __proxyToolkitRuntime: runtime };
  vm.runInNewContext(output, context);
  assert.equal(context.result, 'returned');
  const restore = installGlobals({ __proxyToolkitRuntime: runtime, result: undefined });
  try {
    await import('data:text/javascript,' + encodeURIComponent(output));
    assert.equal(globalThis.result, 'TypeError');
  } finally { restore(); }
});

test('chain lowering retains lexical private/super access and constructor new.target', () => compareChains(`
  class Base {method(value){return [this.kind,value]} get child(){return {owner:this}}}
  class Child extends Base {
    kind='child'; #number=4;
    #method(){return this.#number}
    run(other){return [other?.#number,other?.#method?.(),super.method?.((0,5)),super.child?.owner===this]}
  }
  const child=new Child();
  function Constructor(value){this.value=value;this.target=new.target===Constructor}
  const holder={Constructor};
  const instance=new (holder?.Constructor)(3);
  class Parent {constructor(){this.value=9}}
  class Derived extends Parent {constructor(){const fromSuper=super()?.value;this.fromSuper=fromSuper}}
  result=[child.run(child),child.run(null),instance.value,instance.target,new Derived().fromSuper];
`, [[4, 4, ['child', 5], true], [undefined, undefined, ['child', 5], true], 3, true, 9]));

test('nested chains keep grouping, parameter defaults, await and yield in their original scope', () => compareChains(`
  const obj={method(value){return value}};
  function parameter(value=({number:3})?.number){return value}
  function* generator(owner){return owner?.method(yield 4)}
  result=(async()=>{
    const live=generator(obj),missing=generator(null);
    let grouped;
    try{(null?.child).method?.()}catch(error){grouped=error.name}
    const nested=({owner:obj})?.owner.method?.(({value:8})?.value);
    const awaited=await obj?.[await Promise.resolve('method')](await Promise.resolve(2));
    return [parameter(),live.next(),live.next(6),missing.next(),grouped,nested,awaited];
  })();
`, [3, { value: 4, done: false }, { value: 6, done: true }, { value: undefined, done: true }, 'TypeError', 8, 2]));

test('global references preserve native binding lookup and same-named local variables', () => {
  const { context, rewritten } = execute(`"use strict";
    var top = 3;
    function local(window, location, __proxyToolkitRuntime) { return [window, location, document.URL]; }
    result = [window.location.pathname, location.pathname, local(1, 2, {}), top];`);
  assert.deepEqual(JSON.parse(JSON.stringify(context.result)), ['/logical', '/logical', [1, 2, 'logical document'], 3]);
  assert.equal(context.top, 3);
  assert.match(rewritten, /^"use strict";\nvar __pt_/);
});

test('top-level bindings and classic script declarations remain in their original scope', () => {
  const { context } = execute('var window={x:1}; let location=2; function document(){return 3}; result=[window.x,location,document()];');
  assert.deepEqual(JSON.parse(JSON.stringify(context.result)), [1, 2, 3]);
  assert.equal(context.window.x, 1);
  assert.equal(typeof context.document, 'function');
});

test('shorthand properties and location destructuring writes retain their keys', () => {
  const { context } = execute('first={location,window}; ({location="fallback"}={}); result=location;');
  assert.deepEqual(Object.keys(context.first), ['location', 'window']);
  assert.equal(context.result, 'fallback');
  assert.equal(context.location, 'fallback');
});

test('wrapping preserves receivers, constructor precedence and evaluation count', () => {
  const { context } = execute(`let calls=0;
    function Counter(){this.value=4};
    const holder={Counter, method(){return this}};
    function get(){calls++;return holder};
    const item=new (get().Counter)();
    const another=new holder.Counter();
    result=[item.value,another.value,get().method()===holder,calls,(0,holder).method()===holder];`);
  assert.deepEqual(JSON.parse(JSON.stringify(context.result)), [4, 4, true, 2, true]);
});

test('optional chains keep their short-circuit boundaries', () => {
  const { context } = execute(`const absent=null;
    let threw=false; try{(absent?.x).y}catch{threw=true};
    result=[absent?.x.y,absent?.x().y,({x:null}).x?.y.z,threw];`);
  assert.deepEqual(Array.from(context.result), [undefined, undefined, undefined, true]);
});

test('optional deletion and parenthesized method/tag references retain their native effects', () => {
  const { context } = execute(`
    const target={removed:1,nested:{leaf:2}};
    const owner={method(){return this===owner}};
    let reads=0;
    const getter={get method(){reads++;return owner.method}};
    let keys=0;
    result=[delete target?.removed, 'removed' in target,
      delete target?.nested.leaf, 'leaf' in target.nested,
      delete null?.[keys++],keys,
      (owner?.method)(),(owner?.method)\`tag\`,
      (getter?.method)(),reads];
  `);
  assert.deepEqual(Array.from(context.result), [true, false, true, false, true, 0, true, true, false, 1]);
});

test('module bindings, static imports, dynamic import and import.meta are rewritten together', () => {
  const source = 'import {location} from "./local.mjs"; export {x} from "/x.mjs"; const a={location,window}; const meta=import.meta; import((sideEffect(), "../late.mjs"), {with:{type:"json"}});';
  const output = rewriteJavaScript(source, { ...options, sourceType: 'module' });
  const ast = parse(output, { ecmaVersion: 'latest', sourceType: 'module' });
  assert.deepEqual(ast.body.filter(node => node.type === 'ImportDeclaration').map(node => node.source.value), [
    options.runtimeModuleURL, 'https://app.test/dir/local.mjs',
  ]);
  const imported = ast.body.find(node => node.type === 'ImportDeclaration' && node.specifiers[0]?.local.name === 'location');
  assert.equal(imported.specifiers[0].imported.name, 'location');
  const exported = ast.body.find(node => node.type === 'ExportNamedDeclaration');
  assert.equal(exported.source.value, 'https://app.test/x.mjs');
  const dynamic = ast.body.at(-1).expression;
  assert.equal(dynamic.type, 'ImportExpression');
  assert.deepEqual(dynamic.options.properties.map(property => [property.key.name,
    property.value.properties.map(option => [option.key.name, option.value.value])]), [['with', [['type', 'json']]]]);
  assert.equal(dynamic.source.callee.property.name, 'importURL');
});

test('module exports stay live and imported bindings and dynamic-import evaluation are preserved', async () => {
  const localModule = 'data:text/javascript,export const location = "local binding"';
  const dynamicModule = 'data:text/javascript,export default 7';
  const conversions = [];
  const rawSpecifier = {};
  const window = { dynamicSpecifier: rawSpecifier };
  const runtime = {
    ...callStubs(), value: value => value === rawSpecifier ? dynamicModule : value, wrap: value => value,
    importURL(value, base) { conversions.push([value, base]); return value; },
    moduleMeta(meta, url) { return { ...meta, url }; },
  };
  const source = `import {location} from ${JSON.stringify(localModule)};
    let counter=1;
    export {counter}; export {counter as alias};
    export function increment(){counter++;}
    export const binding={location};
    export const seenWindow=window;
    export const address=import.meta.url;
    export const order=[];
    export const loaded=import((order.push('source'),${JSON.stringify(dynamicModule)}));
    const {dynamicSpecifier:specifier}=window;
    export const fromVariable=import(specifier);`;
  const runtimeModuleURL = 'data:text/javascript,export default globalThis.__proxyToolkitCompilerModuleRuntime';
  const output = rewriteJavaScript(source, { ...options, sourceType: 'module', runtimeModuleURL });
  const restore = installGlobals({ __proxyToolkitCompilerModuleRuntime: runtime, window });
  try {
    const module = await import('data:text/javascript,' + encodeURIComponent(output));
    assert.deepEqual([module.counter, module.alias], [1, 1]);
    module.increment();
    assert.deepEqual([module.counter, module.alias], [2, 2]);
    assert.deepEqual(module.binding, { location: 'local binding' });
    assert.equal(module.seenWindow, window);
    assert.equal(module.address, options.url);
    assert.equal((await module.loaded).default, 7);
    assert.equal((await module.fromVariable).default, 7);
    assert.deepEqual(module.order, ['source']);
    assert.deepEqual(conversions, [[dynamicModule, options.url], [dynamicModule, options.url]]);
  } finally {
    restore();
  }
});

test('direct eval retains native local var introduction; with remains unsupported', () => {
  // Pass eval source through unchanged to isolate call scope.
  const { context } = execute('function f(){eval("var window=1");return window}result=f();');
  assert.equal(context.result, 1);
  assert.throws(() => rewriteJavaScript('with(obj){window.location}', options), /does not support/);
});

test('unclassified source without ESM syntax executes as either classic or module', async () => {
  const source = 'globalThis.result=[location.pathname,this===undefined];';
  const output = rewriteJavaScript(source, { ...options, sourceType: 'auto' });
  assert.doesNotMatch(output, /import __pt_/);
  const location = { pathname: '/logical' };
  const runtime = { ...callStubs(), wrap: value => value, value: value => value };
  const context = { location, __proxyToolkitRuntime: runtime };
  vm.runInNewContext(output, context);
  assert.deepEqual(Array.from(context.result), ['/logical', false]);
  const restore = installGlobals({ __proxyToolkitRuntime: runtime, location, result: undefined });
  try {
    await import('data:text/javascript,' + encodeURIComponent(output));
    assert.deepEqual(Array.from(globalThis.result), ['/logical', true]);
  } finally { restore(); }
});

test('unclassified var location belongs to the module or the classic global at execution', async () => {
  const source = 'var location="start"; function write(){ location += "!" } write(); globalThis.result=location;';
  const output = rewriteJavaScript(source, { ...options, sourceType: 'auto' });
  const context = {};
  const runtime = { ...callStubs(), value: value => value, wrap: value => value, locationInput: value => 'mapped:' + value,
    get location() { return context.location; }, set location(value) { context.location = value; } };
  context.__proxyToolkitRuntime = runtime;
  vm.runInNewContext(output, context);
  assert.equal(context.result, 'mapped:start!');
  const restore = installGlobals({ __proxyToolkitRuntime: runtime, result: undefined });
  try {
    await import('data:text/javascript,' + encodeURIComponent(output));
    assert.equal(globalThis.result, 'start!');
    assert.equal(context.location, 'mapped:start!');
  } finally { restore(); }
});

test('unclassified helper avoids top-level shadowing and rejects an unavailable fallback', () => {
  const output = rewriteJavaScript('const __proxyToolkitRuntime=0, globalThis=1, window=2; location.pathname;', { ...options, sourceType: 'auto' });
  assert.match(output, /\(this \|\| self\)/);
  assert.throws(() => rewriteJavaScript('const __proxyToolkitRuntime=0,globalThis=1,window=2,self=3; location.pathname;', {
    ...options, sourceType: 'auto',
  }), /all global aliases bound/);
});

test('URL mapping distinguishes application inputs from known native outputs', () => {
  const address = createAddressSpace(options.scope);
  assert.equal(address.toPhysical('../../asset', options.url), 'https://app.test/gate/proxy/3000/asset');
  assert.equal(address.toPhysical('/gate/proxy/3000/asset', options.url), 'https://app.test/gate/proxy/3000/gate/proxy/3000/asset');
  assert.equal(address.fromPhysical('https://app.test/gate/proxy/3000/gate/proxy/3000/asset').pathname, '/gate/proxy/3000/asset');
  assert.equal(address.toPhysical('https://other.test/asset', options.url), 'https://other.test/asset');
});

test('network context restores only response URLs, preserving business query and scope boundaries', () => {
  const address = createAddressSpace(options.scope);
  const context = { scope: new URL(options.scope).pathname, entry: '/gate/proxy/3000',
    depth: 1, slash: true, navigate: false };
  for (const uri of ['/a%2Fb?x=%2f&x=2', '/data?', '/data?__pt_root=business', '//double/path']) {
    for (const path of ['/gate/proxy/3000', '/gate/proxy/3000/a%252Fb']) {
      const transport = withRootContext('https://app.test' + path, { ...context, uri });
      assert.equal(address.fromResponse(transport).href, 'https://app.test' + uri);
      assert.notEqual(address.fromPhysical(transport).href, 'https://app.test' + uri);
      transport.host = 'other.test';
      assert.equal(address.fromResponse(transport).href, transport.href);
    }
  }
  const query = 'https://app.test/gate/proxy/3000/data?__pt_root=business';
  assert.equal(address.fromResponse(query).href, 'https://app.test/data?__pt_root=business');
  const foreign = withRootContext(query, { ...context, scope: '/other/', uri: '/wrong' });
  assert.equal(address.fromResponse(foreign).href, address.fromPhysical(foreign).href);
  const unknown = withRootContext(query, { ...context, uri: '/wrong', unknown: true });
  assert.equal(address.fromResponse(unknown).href, address.fromPhysical(unknown).href);
  const padded = withRootContext(query, { ...context, uri: '/wrong' }).href + '=';
  assert.equal(address.fromResponse(padded).href, address.fromPhysical(padded).href);
});

async function wasmCompiler() {
  const { readFile } = await import('node:fs/promises');
  const file = name => readFile(new URL('../../../build/web/compat/' + name, import.meta.url));
  const wasm = vm.runInThisContext('(() => { ' + await file('rewriter.js') + ';return wasm_bindgen; })()');
  wasm.initSync({ module: await file('rewriter.wasm') });
  return source => wasm.rewrite(source, options.url, true, '{}', options.runtimeModuleURL);
}

test('both compilers restore nested functions, arrows and methods verbatim', async () => {
  const wasm = await wasmCompiler();
  const source = `const text = '中文🦀';
    function outer(a = () => location.pathname) {
      /* 🦀 | ~2a; */ return b => a()?.slice(b)
    }
    class C { static /* note */ async * read() { yield location.href }
      static // note\u2028 second() { return location.href } }
    const obj = { get path() { return this.url }, run(x) { return x.value } };
    const plain = () => 42;
    result = [outer, outer(), C, C.read, C.second, obj.run, plain]`.replaceAll('\n', '\r\n');
  function read(code) {
    const context = { __proxyToolkitRuntime: { ...callStubs(), value: v => v, wrap: v => v } };
    vm.runInNewContext(code, context);
    return Array.from(context.result, fn => Function.prototype.toString.call(fn));
  }
  const expected = read(source);
  for (const output of [rewriteJavaScript(source, options), embedSources(source, wasm(source), true)]) {
    const actual = read(output);
    assert.notEqual(actual[0], expected[0]);
    assert.equal(actual.at(-1), expected.at(-1));
    assert.deepEqual(actual.map(originalSource), expected);
  }
});

test('source markers reuse unchanged Unicode text without consuming nested functions or escapes', async () => {
  const wasm = await wasmCompiler();
  const prefix = 'function 示例(参数 = "🦀") {\r\n  /* ' + 'header '.repeat(80) + '*/';
  const source = prefix + '\n  const inner = () => location.href;\n  return 参数 + inner()' +
    '\n  /* ~0~z|*<>\0\r\u2028\u2029\n' + ' '.repeat(40) + '*/\n}';
  for (const output of [rewriteJavaScript(source, options), embedSources(source, wasm(source), true)]) {
    const context = { __proxyToolkitRuntime: {} };
    vm.runInNewContext(output, context);
    const compiled = String(context.示例);
    assert.equal(compiled.split('header ').length, 81);
    assert.equal(originalSource(compiled), source);
  }
});

test('function source metadata leaves application text and unchanged scripts alone', () => {
  const literal = '/*@pt 1:2:3*/ /*@ptf:fake:0:data*/';
  const source = 'function task() { return "' + literal + '" + location.pathname }';
  const { context } = execute(source);
  assert.equal(originalSource(String(context.task)), source);
  assert.equal(context.task(), literal + '/logical');
  const plain = 'function task() { return 42 }';
  assert.equal(rewriteJavaScript(plain, options), plain);
});

test('WASM preserves evaluation order, receivers, short-circuiting and Unicode offsets', async () => {
  const compile = await wasmCompiler();
  const runtime = { ...callStubs(), wrap: v => v, value: v => v, ref, bindReference };
  function run(code) {
    const context = { __proxyToolkitRuntime: runtime, result: null };
    vm.runInNewContext(code, context);
    return structuredClone(context.result);
  }
  for (const source of [
    '"use strict"; const 名 = "需要🦀"; const a={名};result=[a.名, typeof 不存在, (function(){return this===undefined})()]',
    'let i=0;const o={value:7,f(x){return [this.value,x]}};result=[o.f(++i),o["f"]?.(i++),o.absent?.(i++),i]',
    'let n=0;const x={f(){return this===x}};result=[(x?.f)(), null?.[n++], n, (x.f)()]',
    'const o={k:1}; o.k+=2;const a=o.k++;result=[a,o.k,delete o.k, "k" in o]',
    'class A{f(){return this.x}} class B extends A{x=5;f(){return super.f()}} result=new B().f()',
    'const s={f(x){return x+1}};result=({o:s})?.o.f?.(({v:8})?.v)',
    'const o={f(){return this}}; result=[o.f().f()===o, o["f"]()===o, ((o.f))()===o]',
  ]) {
    const output = compile(source);
    assert.equal(typeof output, 'string', source);
    assert.deepEqual(run(output), run(source), source);
  }
  for (const source of ['eval("x")', 'location="/next"', 'import "./app.js"', 'delete x?.field']) {
    assert.equal(compile(source), undefined, source);
  }
  const output = compile('import.meta.hot; import("./next.js")');
  assert.ok(output.includes('.moduleMeta(') && output.includes('.importURL('));
  parse(output, { sourceType: 'module', ecmaVersion: 'latest' });
});
