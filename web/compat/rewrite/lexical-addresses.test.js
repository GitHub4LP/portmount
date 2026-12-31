import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { parse } from 'acorn';
import { analyze } from 'eslint-scope';
import { createLexicalContext } from './lexical-addresses.js';

function inspect(source, options = {}, sourceType = 'script') {
  const ast = parse(source, { ecmaVersion: 'latest', ranges: true, sourceType });
  const parents = new WeakMap(), calls = [];
  function walk(node, parent) {
    if (!node || typeof node.type !== 'string') return;
    parents.set(node, parent);
    if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'eval') calls.push(node);
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(child => walk(child, node));
      else if (value && typeof value.type === 'string') walk(value, node);
    }
  }
  walk(ast);
  const scopes = analyze(ast, { ecmaVersion: 2024, sourceType, ignoreEval: true });
  const lexical = createLexicalContext(ast, scopes, parents, 'RT', { ...options, source });
  return { output: lexical.lowerWrites(source), metadata: calls.map(call => lexical.metadata(call)) };
}

function execute(source, rewrite = true) {
  const context = vm.createContext({ events: [] });
  let address = 'global';
  Object.defineProperty(context, 'location', { get: () => address, set(value) {
    address = String(value); context.events.push(address);
  } });
  const signal = {}, probe = { [Symbol.toPrimitive]() { throw signal; } };
  context.RT = {
    get location() { return context.location; },
    set location(value) { context.location = value; },
    locationInput(value) { return 'physical:' + value; },
    isGlobalLocation(read, write) {
      try {
        const previous = read();
        try { write(probe); } catch (error) { return error === signal; }
        write(previous);
      } catch {}
      return false;
    },
  };
  vm.runInContext(rewrite ? inspect(source).output : source, context);
  return context;
}

const localEval = 'var location="local"';

test('metadata distinguishes lexical bindings from global properties and parameter environments', () => {
  const { metadata } = inspect('var globalVar;let top;function outer(a=eval("")){var body;let block;return ()=>eval("")}');
  assert.equal(metadata[0].varScopeKind, 'function');
  assert(metadata[0].visibleBindings.includes('a'));
  assert(metadata[0].visibleBindings.includes('top'));
  assert(!metadata[0].visibleBindings.includes('globalVar'));
  assert(!metadata[0].visibleBindings.includes('body'));
  assert(!metadata[0].visibleBindings.includes('block'));
  assert(metadata[1].visibleBindings.includes('body'));
});

test('eval parsing inherits caller bindings and strictness', () => {
  const evalContext = { syntheticName: 'synthetic', varScopeKind: 'function', visibleBindings: ['inherited'], strict: false };
  const result = inspect('function synthetic(){eval("");return ()=>eval("")}', { evalContext }).metadata;
  assert(result.every(meta => meta.varScopeKind === 'function' && meta.visibleBindings.includes('inherited')));
  const strict = inspect('function synthetic(){eval("")}', { evalContext: { ...evalContext, strict: true } }, 'module');
  assert.equal(strict.metadata[0].strict, true);
});

test('static global writes support patterns while lexical writes remain native', () => {
  const { output } = inspect('var location="x";({location="d"}=obj);for(location of list){};function f(location){location++}');
  assert.match(output, /var location=RT\.locationInput\(\("x"\)\)/);
  assert.match(output, /\{location:RT\.location="d"\}/);
  assert.match(output, /for\(RT\.location of list\)/);
  assert.match(output, /function f\(location\)\{location\+\+\}/);
  parse(output, { ecmaVersion: 'latest' });
});

test('eval-created local bindings remain separate across activations and closures', () => {
  const context = execute(`function make(local){if(local)eval(${JSON.stringify(localEval)});return ()=>{location+="!";return location}};var a=make(true),b=make(false);result=[a(),b(),a()];`);
  assert.deepEqual(Array.from(context.result), ['local!', 'global!', 'local!!']);
  assert.deepEqual(context.events, ['global!']);
});

test('RHS eval keeps the engine native binding order', () => {
  const source = `function run(){location=eval(${JSON.stringify(localEval + ';"rhs"')});return location};result=run();`;
  const native = execute(source, false), rewritten = execute(source);
  assert.equal(rewritten.result, native.result);
  assert.equal(rewritten.location, native.location);
  assert.deepEqual(rewritten.events, native.events);
});

test('deleting an eval-created binding restores later global location writes', () => {
  const context = execute(`function run(){eval(${JSON.stringify(localEval)});location+="!";var removed=delete location;location="after";return removed};result=run();`);
  assert.equal(context.result, true);
  assert.equal(context.location, 'after');
  assert.deepEqual(context.events, ['after']);
});

test('default parameter eval can provide a binding seen by the body', () => {
  const context = execute(`function run(a=eval(${JSON.stringify(localEval)})){location+="!";return location};result=run();`);
  assert.equal(context.result, 'local!');
  assert.equal(context.location, 'global');
});

test('dynamic destructuring remains native without a new rejection', () => {
  const { output } = inspect('function f(){eval("");({location}=obj);for(location of list){}}');
  assert.equal(output, 'function f(){eval("");({location}=obj);for(location of list){}}');
});

test('handler writes use the existing owner expression', () => {
  const { output } = inspect('function f(){location="x";({location}=obj)}', { handlerTargetExpression: 'target()' });
  assert.match(output, /\(target\(\)\)\.location="x"/);
  assert.match(output, /\{location:\(target\(\)\)\.location\}/);
});
