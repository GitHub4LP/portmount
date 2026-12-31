import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { rewriteJavaScript, rewriteFunction, rewriteFunctionSource, rewriteHandler } from './javascript.js';

const constructors = {
  normal: Function,
  async: Object.getPrototypeOf(async function () {}).constructor,
  generator: Object.getPrototypeOf(function* () {}).constructor,
  'async-generator': Object.getPrototypeOf(async function* () {}).constructor,
};
const runtimeIdentifier = '__functionCompilerTestRuntime';
const rawLocation = { pathname: '/gate/dir/page' };
const logicalLocation = { pathname: '/dir/page' };
const window = { location: rawLocation };
const document = { URL: 'https://app.test/dir/page', location: rawLocation };
const value = input => input === rawLocation ? logicalLocation : input;
const windowView = new Proxy(window, { get: (target, key) => value(target[key]) });
const documentView = new Proxy(document, { get: (target, key) => value(target[key]) });
let evalTail = [];
const runtime = {
  window, document, location: logicalLocation, value,
  wrap(input) { return input === window ? windowView : input === document ? documentView : value(input); },
  callable: fn => fn,
  method(receiver, key) { const fn = receiver[key]; return (...args) => Reflect.apply(fn, receiver, args); },
  privateMethod(receiver, getter) { const fn = getter(receiver); return (...args) => Reflect.apply(fn, receiver, args); },
  bindCall: (fn, receiver) => (...args) => Reflect.apply(fn, receiver, args),
  invoke: (fn, receiver, args) => Reflect.apply(fn, receiver, args),
  evalCandidate: reader => reader(),
  canRewriteEval: () => true,
  isGlobalLocation: () => false,
  // Pass eval arguments through here. Browser tests cover URL rewriting and CSP.
  prepareDirectEval(candidate, args) { evalTail = args.slice(1); return { head: args[0] }; },
  takeEvalTail() { const tail = evalTail; evalTail = []; return tail; },
};
const globals = { [runtimeIdentifier]: runtime, window, document, location: rawLocation, self: window };
const previousGlobals = Object.fromEntries(Object.keys(globals).map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { value, writable: true, configurable: true });
after(() => {
  for (const [name, descriptor] of Object.entries(previousGlobals)) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else delete globalThis[name];
  }
});
const options = { url: 'https://app.test/dir/page', scope: 'https://app.test/gate/', runtimeIdentifier };
function compile(parameters, body, kind = 'normal') {
  const output = rewriteFunction(parameters, body, { ...options, kind });
  return Reflect.construct(constructors[kind], [...output.parameters, output.body]);
}

test('Function defaults execute with the logical address before body bindings exist', () => {
  const fn = compile(['value=window.location.pathname'], 'var window="body binding"; return [value,window,location.pathname]');
  assert.deepEqual(fn(), ['/dir/page', 'body binding', '/dir/page']);
  const closure = compile(['value=()=>window.location.pathname'], 'var window="body binding"; return value()');
  assert.equal(closure(), '/dir/page');
  const receiver = compile(['value=this.location.pathname'], 'return value');
  assert.equal(receiver.call(window), '/dir/page');
  assert.equal(receiver.call({ location: { pathname: '/custom' } }), '/custom');
});

test('Function parameters can shadow every global alias and the old runtime name', () => {
  const fn = compile(['window', 'document', 'location', 'globalThis', 'self', '__proxyToolkitRuntime'],
    'return [window,document,location,globalThis,self,__proxyToolkitRuntime]');
  const locals = [1, { URL: 'local' }, { pathname: '/local' }, 4, 5, 6];
  assert.deepEqual(fn(...locals), locals);
  const local = compile([], 'const location={pathname:"local"};return [location.pathname,document.URL]');
  assert.deepEqual(local(), ['local', 'https://app.test/dir/page']);
  assert.equal(compile([], 'return typeof anonymous')(), 'undefined');
});

test('Function construction preserves length, mapped arguments, strict this and new.target', () => {
  const parameterParts = ['a,b', 'c=4', '...rest'];
  const body = 'return [a,b,c,rest,arguments.length]';
  const original = Reflect.construct(Function, [...parameterParts, body]);
  const rewritten = compile(parameterParts, body);
  assert.equal(rewritten.length, original.length);
  assert.equal(rewritten.name, original.name);
  assert.deepEqual(rewritten(1, 2, undefined, 5), original(1, 2, undefined, 5));
  assert.deepEqual(compile(['x', 'x'], 'x=7;return [x,arguments[0],arguments[1]]')(1, 2), [7, 1, 7]);
  assert.deepEqual(compile(['x'], '"use strict";x=7;return [this===undefined,arguments[0]]')(1), [true, 1]);
  const constructed = compile(['target=new.target'], 'this.target=target;this.actual=new.target;');
  const instance = new constructed();
  assert.equal(instance.target, constructed);
  assert.equal(instance.actual, constructed);
  assert.equal(Object.getPrototypeOf(instance), constructed.prototype);
  const argumentDefault = compile(['value=arguments.length'], 'return value');
  assert.equal(argumentDefault(), 0);
  assert.equal(argumentDefault(undefined), 1);
});

test('Function parameter comments and body directives retain their parsing boundary', () => {
  const params = ['first /* comma, */', 'second // trailing parameter comment'];
  const body = '"use strict";return [first,second,this===undefined]; // trailing body comment';
  assert.deepEqual(compile(params, body)(1, 2), [1, 2, true]);
  for (const [parameters, source] of [
    [['a/*'], '*/return 1'],
    [['a){};function extra('], 'return 1'],
    [[], 'return super.value'],
  ]) {
    assert.throws(() => Reflect.construct(Function, [...parameters, source]), SyntaxError);
    assert.throws(() => rewriteFunction(parameters, source, options), SyntaxError);
  }
});

test('AsyncFunction, GeneratorFunction and AsyncGeneratorFunction preserve native execution', async () => {
  const asyncFn = compile(['value=location.pathname'], 'return await Promise.resolve([value,arguments.length]);', 'async');
  assert.deepEqual(await asyncFn(), ['/dir/page', 0]);
  assert.equal(Object.getPrototypeOf(asyncFn), constructors.async.prototype);
  assert.throws(() => Reflect.construct(asyncFn, []), TypeError);

  const generator = compile(['value=location.pathname'], 'yield value;return arguments[0];', 'generator');
  const iterator = generator();
  assert.deepEqual(iterator.next(), { value: '/dir/page', done: false });
  assert.deepEqual(iterator.next(), { value: undefined, done: true });
  assert.equal(Object.getPrototypeOf(generator), constructors.generator.prototype);

  const asyncGenerator = compile(['value=location.pathname'], 'yield await Promise.resolve(value);return arguments.length;', 'async-generator');
  const asyncIterator = asyncGenerator();
  assert.deepEqual(await asyncIterator.next(), { value: '/dir/page', done: false });
  assert.deepEqual(await asyncIterator.next(), { value: 0, done: true });
  assert.equal(Object.getPrototypeOf(asyncGenerator), constructors['async-generator'].prototype);
});

test('Function compilation retains native eval, reports runtime collisions and avoids input coercion', () => {
  for (const binding of [runtimeIdentifier, '\\u005f' + runtimeIdentifier.slice(1)]) {
    assert.throws(() => rewriteFunction([binding], 'return 1', options), { code: 'PT_RUNTIME_BINDING_COLLISION' });
  }
  const body = 'return eval("location.pathname")';
  assert.equal(compile([], body)(), Function(body)());
  assert.throws(() => rewriteFunction([], 'with({}){return location.pathname}', options), /does not support/);
  let conversions = 0;
  const parameter = { toString() { conversions++; return 'value'; } };
  assert.throws(() => rewriteFunction([parameter], 'return value', options), TypeError);
  assert.equal(conversions, 0);
});

test('A const eval initialized with a function is an ordinary lexical call', () => {
  for (const initializer of ['value=>value*2', 'function multiply(value){return value*2}']) {
    const source = 'const eval=' + initializer + ';result=eval(3);';
    const native = { result: undefined };
    vm.runInNewContext(source, native);
    for (const sourceType of ['script', 'auto']) {
      const context = { result: undefined, window, document, location: rawLocation, self: window, __proxyToolkitRuntime: runtime };
      vm.runInNewContext(rewriteJavaScript(source, { ...options, sourceType }), context);
      assert.equal(context.result, native.result);
    }
    assert.equal(compile([], 'const eval=' + initializer + ';return eval(3)')(), 6);
  }
  const aliases = compile([], 'const eval=value=>{const window={value};return [window.value,location.pathname]};return eval(7)');
  assert.deepEqual(aliases(), [7, '/dir/page']);
  assert.throws(() => rewriteJavaScript('const eval=value=>value;eval(1)', { ...options, sourceType: 'module' }), SyntaxError);
});

test('eval calls preserve parameter environments, lexical shadowing and native failures', () => {
  const inherited = compile([], 'const eval=value=>value*2;function nested(value=eval(3)){const eval=value=>value;return value}return nested()');
  assert.equal(inherited(), 6);
  const bodyShadow = 'function nested(value=eval("1+2")){const eval=value=>value;return value}return nested()';
  assert.equal(compile([], bodyShadow)(), Function(bodyShadow)());
  const beforeDeclaration = compile([], 'try{eval(1)}catch(error){return error.name}const eval=value=>value;');
  assert.equal(beforeDeclaration(), 'ReferenceError');
  const outcome = fn => {
    try { return { value: fn() }; } catch (error) { return { error: error.name }; }
  };
  for (const source of [
    'return eval("1+2")',
    'const eval=globalThis.eval;return eval("1+2")',
    'let eval=value=>value;return eval(1)',
    'var eval=value=>value;return eval(1)',
    'const eval=value=>value;function nested(eval){return eval(1)}return nested(eval)',
    'const eval=value=>value;{const eval=unknown;return eval(1)}',
  ]) assert.deepEqual(outcome(compile([], source)), outcome(Function(source)));
});

test('Handlers preserve custom eval and native implicit eval calls', () => {
  const source = rewriteHandler('const eval=value=>value*2;return eval(3)', options);
  assert.equal(runHandler(source, {}), 6);
  const direct = 'return eval("1+2")';
  assert.equal(runHandler(rewriteHandler(direct, options), {}), runHandler(direct, {}));
});

test('Native constructed function source reuses already converted strings and retains its kind', async () => {
  for (const kind of Object.keys(constructors)) {
    const conversions = [];
    const text = kind === 'normal' ? 'return value' : kind === 'async' ? 'return await value' :
      kind === 'generator' ? 'yield value' : 'yield await value';
    const parameters = { toString() { conversions.push('parameters'); return 'value=location.pathname'; } };
    const body = { toString() { conversions.push('body'); return text; } };
    const original = Reflect.apply(constructors[kind], undefined, [parameters, body]);
    const output = rewriteFunctionSource(Function.prototype.toString.call(original), options);
    const rewritten = Reflect.construct(constructors[kind], [...output.parameters, output.body]);
    assert.deepEqual(conversions, ['parameters', 'body']);
    assert.equal(rewritten.length, original.length);
    assert.equal(Object.getPrototypeOf(rewritten), Object.getPrototypeOf(original));
    if (kind === 'normal' || kind === 'async') assert.equal(await rewritten(), '/dir/page');
    else assert.deepEqual(await rewritten().next(), { value: '/dir/page', done: false });
  }
});

function runHandler(body, element, form = {}, owner = document, event = {}) {
  const make = Function('element', 'form', 'document',
    'with(document){with(form){with(element){return function(event){' + body + '\n}}}}');
  return make(element, form, owner).call(element, event);
}

test('Handler reads retain native element/form/document scope, this, event and return values', () => {
  const source = 'return [window,location,this,event];';
  const output = rewriteHandler(source, { ...options, handlerTargetExpression: '__handlerSink' });
  const element = { window: 'element window' }, input = { value: 'named location input' }, event = {};
  assert.deepEqual(runHandler(output, element, { location: input }, document, event), ['element window', input, element, event]);
  element.location = 'element location';
  assert.deepEqual(runHandler(output, element, { location: input }, document, event), ['element window', 'element location', element, event]);
  const logical = rewriteHandler('return location.pathname', options);
  assert.equal(runHandler(logical, {}, {}, document), '/dir/page');
  assert.equal(runHandler(rewriteHandler('return false', options), {}), false);
});

test('Handler location writes use the supplied target only when there is no local binding', () => {
  const sink = { location: 'initial' };
  Object.defineProperty(globalThis, '__handlerSink', { value: sink, configurable: true });
  const handlerOptions = { ...options, handlerTargetExpression: '__handlerSink' };
  try {
    const write = rewriteHandler('location="next";return false', handlerOptions);
    assert.equal(runHandler(write, {}), false);
    assert.equal(sink.location, 'next');
    const local = rewriteHandler('let location="local";location+="!";return location', handlerOptions);
    assert.equal(runHandler(local, {}), 'local!');
    assert.equal(sink.location, 'next');
    const destructured = rewriteHandler('({location}={location:"destructured"});return true', handlerOptions);
    assert.equal(runHandler(destructured, {}), true);
    assert.equal(sink.location, 'destructured');
    const namedWindow = { window: 'old' };
    assert.equal(runHandler(rewriteHandler('window="new";return window', handlerOptions), namedWindow), 'new');
    assert.equal(namedWindow.window, 'new');
  } finally { delete globalThis.__handlerSink; }
});

test('Handler custom parameters and compiler private-name conflicts remain explicit', () => {
  const parameters = ['event', 'source', 'lineno', 'colno', 'error'];
  const body = rewriteHandler('return [event,source,lineno,colno,error]', { ...options, parameters });
  const handler = Reflect.construct(Function, [...parameters, body]);
  const error = {};
  assert.deepEqual(handler('message', 'file', 1, 2, error), ['message', 'file', 1, 2, error]);
  assert.throws(() => rewriteHandler('let ' + runtimeIdentifier + '=1;return false', options), {
    code: 'PT_RUNTIME_BINDING_COLLISION',
  });
  const reservedIdentifiers = ['__ptHandlerElement', '__ptHandlerForm', '__ptHandlerDocument'];
  for (const source of [
    'let __ptHandlerElement;return false',
    'function nested(__ptHandlerForm){return 1}return nested()',
    'try{throw 1}catch(__ptHandlerDocument){return false}',
  ]) {
    assert.throws(() => rewriteHandler(source, { ...options, reservedIdentifiers }), { code: 'PT_RESERVED_BINDING_COLLISION' });
  }
  assert.doesNotThrow(() => rewriteHandler('return __ptHandlerElement', { ...options, reservedIdentifiers }));
});
