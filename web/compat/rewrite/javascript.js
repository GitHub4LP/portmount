import { parse } from 'acorn';
import { analyze } from 'eslint-scope';
import { createAddressSpace, relativeModuleURL } from '../address.ts';
import { lowerOptionalChains, unfinishedChain } from './chains.js';
import { lowerEvalCalls } from './eval-calls.js';
import { createLexicalContext } from './lexical-addresses.js';
import { lowerCallTargets } from './calls.js';
import { embedSources, hash } from './function-source.js';

function walk(node, visit, parent = null) {
  if (!node || typeof node.type !== 'string') return;
  visit(node, parent);
  for (const [key, value] of Object.entries(node)) {
    if (key === 'parent') continue;
    if (Array.isArray(value)) value.forEach(child => walk(child, visit, node));
    else if (value && typeof value.type === 'string') walk(value, visit, node);
  }
}

const staticImport = node => node.type === 'ImportDeclaration' || node.type === 'ExportAllDeclaration' ||
  (node.type === 'ExportNamedDeclaration' && node.source);

// This helper also runs in workers without the page runtime or compiler closure.
function workerSpecifier(name, base, scope, URL) {
  const relative = /^(?:\.{1,2})?\//.test(name);
  let target;
  try { target = new URL(name, relative ? base : undefined); }
  catch { return name; }
  if (target.origin !== scope.origin || !/^https?:$/.test(target.protocol)) return name;
  // URLs derived from import.meta.url may already include the mount.
  if (!relative && target.href.startsWith(scope.href)) return name;
  target.pathname = scope.pathname + target.pathname.slice(1);
  return target.href;
}

// Resolve worker imports before the browser looks up module instances.
export function rewriteWorkerImports(source, address, base) {
  if (!/import|export/.test(source)) return source;
  let ast;
  try { ast = parse(source, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true }); }
  catch { return source; }
  const scope = new URL(address.scope), physical = base && address.toPhysical(base);
  const edits = sourceEdits(), computed = [], names = new Set();
  walk(ast, node => {
    if (node.type === 'Identifier') names.add(node.name);
    if (!staticImport(node) && node.type !== 'ImportExpression') return;
    const ref = node.source;
    const name = ref.type === 'TemplateLiteral' && !ref.expressions.length ? ref.quasis[0].value.cooked : ref.value;
    if (typeof name !== 'string') { computed.push(ref); return; }
    const mapped = workerSpecifier(name, base, scope, URL);
    if (mapped !== name && (!physical || address.moduleSpecifier(name, physical) !== mapped)) {
      edits.replace(ref, JSON.stringify(mapped));
    }
  });
  if (!computed.length) return renderEdits(source, edits);
  let alias = '__pt_' + hash(source);
  while (names.has(alias)) alias += '_';
  for (const ref of computed) edits.wrap(ref, alias + '((', '))');
  // Defer conversion until after options evaluation so errors reject the import promise.
  const ctor = !names.has('globalThis') ? 'globalThis.URL' : !names.has('self') ? 'self.URL' : 'URL';
  const args = [JSON.stringify(base) ?? 'void 0', 'new ' + ctor + '(' + JSON.stringify(scope.href) + ')', ctor];
  return `${renderEdits(source, edits)}
function ${alias}(input) {
  return { __proto__: null, toString() { return (${workerSpecifier})(\`\${input}\`, ${args.join(',')}); } };
}
`;
}

// Keep data URLs opaque and subject to native CSP and CORS.
export function rewriteDataWorker(url, address) {
  const input = url.href, comma = input.indexOf(',');
  const mime = input.slice(0, comma);
  if (comma < 0 || !/^data:(?:text|application)\/(?:java|ecma)script(?:;charset=utf-8)?(?:;base64)?$/i.test(mime)) return input;
  try {
    const end = input.includes('#') ? input.indexOf('#') : input.length;
    const payload = decodeURIComponent(input.slice(comma + 1, end));
    const source = /;base64$/i.test(mime)
      ? new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(atob(payload), c => c.charCodeAt(0))) : payload;
    const output = rewriteWorkerImports(source, address);
    return output === source ? input : mime.replace(/;base64$/i, '') + ',' + encodeURIComponent(output) + input.slice(end);
  } catch { return input; }
}

function staticRequests(ast, base) {
  const urls = new Set();
  for (const node of ast.body) {
    if (!staticImport(node) || node.attributes?.length) continue;
    const key = node.source.value;
    try { urls.add(new URL(key, relativeModuleURL(key) ? base : undefined).href); }
    catch {}
  }
  return [...urls];
}

// Verify the strongest digest before requesting dependencies.
// Leave the original response intact for browser verification.
export async function protectedImports(response, integrity, base) {
  const pins = integrity.trim().split(/[\t\n\f\r ]+/);
  if (!pins.every(pin => /^sha(?:256|384|512)-[A-Za-z0-9+/]+={0,2}$/.test(pin))) return [];
  const bits = Math.max(...pins.map(pin => Number(pin.slice(3, 6))));
  const bytes = await response.clone().arrayBuffer();
  const hash = await crypto.subtle.digest('SHA-' + bits, bytes);
  if (!pins.includes('sha' + bits + '-' + btoa(String.fromCharCode(...new Uint8Array(hash))))) return [];
  const ast = parse(new TextDecoder().decode(bytes), { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true });
  return staticRequests(ast, base);
}

// Mark original spans before lowering can move or duplicate expressions.
function markFunctions(source, ast, synthetic) {
  let prefix = '/*@pt ';
  while (source.includes(prefix)) prefix += ':';
  const marks = sourceEdits();
  walk(ast, (node, parent) => {
    if (synthetic && parent?.type === 'Program') return;
    if (!['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression',
      'ClassDeclaration', 'ClassExpression'].includes(node.type)) return;
    const method = parent.value === node && (parent.type === 'MethodDefinition' ||
      (parent.type === 'Property' && (parent.method || parent.kind !== 'init')));
    const start = method ? parent.start : node.start;
    const at = node.body.start;
    const flag = method && parent.static ? 's' : '';
    marks.insert(at, { kind: 'declaration', value: prefix + start + ':' + at + ':' + node.end + flag + '*/' });
  });
  return { prefix, marked: renderEdits(source, marks) };
}

function rewriteSource(source, options, runtimeIdentifier) {
  const { sourceType = 'script', url, scope, runtimeModuleURL } = options;
  const parserOptions = { ecmaVersion: 'latest', ranges: true, allowHashBang: true,
    ...(options.evalContext ? { allowSuperOutsideMethod: true, checkPrivateFields: false } : {}) };
  let kind = sourceType === 'auto' ? 'script' : sourceType;
  let ast;
  try { ast = parse(source, { ...parserOptions, sourceType: kind }); }
  catch (error) {
    if (sourceType !== 'auto') throw error;
    kind = 'module';
    ast = parse(source, { ...parserOptions, sourceType: kind });
  }
  if (kind === 'module') options.onImports?.(staticRequests(ast, url));
  const original = source;
  const { prefix, marked } = markFunctions(source, ast, runtimeIdentifier);
  if (marked !== source) {
    source = marked;
    ast = parse(source, { ...parserOptions, sourceType: kind });
  }
  let parents = new WeakMap();
  const names = new Set();
  const address = createAddressSpace(scope);
  const inline = options.inline && !runtimeIdentifier;
  const fixedImports = new Map();
  let needsBase = false;
  walk(ast, (node, parent) => {
    parents.set(node, parent);
    if (inline && node.type === 'ImportExpression') {
      const specifier = node.source.value;
      if (typeof specifier === 'string' && !fixedImports.has(specifier)) {
        if (!relativeModuleURL(specifier)) {
          fixedImports.set(specifier, specifier);
        } else if (!options.baseMayChange) fixedImports.set(specifier, address.moduleSpecifier(specifier, url));
      }
      if (!fixedImports.has(specifier)) needsBase = true;
    }
    if (node.type === 'Identifier') names.add(node.name);
    if (node.type === 'WithStatement') throw new SyntaxError('Root compatibility does not support with statements');
  });
  // Use static scope only for writes. Eval may introduce bindings at runtime.
  let scopes = analyze(ast, { ecmaVersion: 2024, sourceType: kind, ignoreEval: true, fallback: 'iteration' });
  if (options.reservedIdentifiers !== undefined && !Array.isArray(options.reservedIdentifiers)) {
    throw new TypeError('Reserved identifiers must be an array');
  }
  const reserved = new Set(options.reservedIdentifiers || []);
  for (const scope of scopes.scopes) for (const variable of scope.variables) {
    if (reserved.has(variable.name) && variable.defs.length) {
      const error = new SyntaxError('Reserved identifier conflicts with a local binding: ' + variable.name);
      error.code = 'PT_RESERVED_BINDING_COLLISION';
      throw error;
    }
  }
  let alias = runtimeIdentifier || '__pt_' + hash(url + '\0' + original);
  if (runtimeIdentifier && names.has(runtimeIdentifier)) {
    const error = new SyntaxError('Runtime identifier conflicts with function source');
    error.code = 'PT_RUNTIME_BINDING_COLLISION';
    throw error;
  }
  const inlineModule = inline && kind === 'module';
  // The base can change while a script waits for stylesheets.
  const classicBase = kind === 'script' && options.scriptOffset != null && options.baseMayChange !== false &&
    (needsBase || names.has('eval'));
  if (classicBase) alias += '_' + options.scriptOffset;
  while (!runtimeIdentifier && (names.has(alias) || (inlineModule && names.has(alias + '_base')))) alias += '_';
  const baseName = alias + '_base';
  const baseExpression = inlineModule ? baseName : classicBase ? alias + '.base' : JSON.stringify(url);
  function update(next) {
    if (next === source) return;
    source = next;
    ast = parse(source, { ...parserOptions, sourceType: kind });
    parents = new WeakMap();
    walk(ast, (node, parent) => parents.set(node, parent));
    scopes = analyze(ast, { ecmaVersion: 2024, sourceType: kind, ignoreEval: true, fallback: 'iteration' });
  }
  let lexical = createLexicalContext(ast, scopes, parents, alias, options);
  const metadata = node => {
    const meta = lexical.metadata(node);
    const strict = meta.strict ? 'true' : sourceType === 'auto' ? `(function ${alias}_strict(){return this===void 0})()` : 'false';
    return '{...' + JSON.stringify({ ...meta, runtimeIdentifier: alias, handler: !!options.handler }) +
      ',url:' + baseExpression + ',strict:' + strict + '}';
  };
  update(lowerEvalCalls(source, ast, parents, scopes, alias, metadata, !!options.handler));
  lexical = createLexicalContext(ast, scopes, parents, alias, options);
  update(lexical.lowerWrites(source));
  update(lowerOptionalChains(source, ast, parents, scopes, alias, sourceType === 'auto'));
  update(lowerCallTargets(source, ast, scopes, alias, baseExpression, !!options.handler));
  // Binding probes must read the original identifier.
  const nativeAccess = new WeakSet();
  walk(ast, node => {
    if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression' &&
        node.callee.object.name === alias && node.callee.property.name === 'isGlobalLocation') {
      node.arguments.forEach(argument => walk(argument, child => nativeAccess.add(child)));
    }
  });
  const edits = sourceEdits();
  const { replacements, inserts, replace, insert, wrap } = edits;

  // Normalize reads without rewriting assignment targets or unbound typeof operands.
  const references = new Map();
  for (const scope of scopes.scopes) for (const reference of scope.references) {
    const node = reference.identifier;
    const previous = references.get(node);
    if (!previous || reference.isWrite()) references.set(node, reference);
  }
  for (const [node, reference] of references) {
    if (nativeAccess.has(node) || !reference.isRead() || reference.isWrite() || replacements.has(node.start) ||
        node.name === alias || (inlineModule && node.name === baseName) ||
        handledByParent(node) || callableReference(node)) continue;
    const parent = parents.get(node);
    if (parent?.type === 'ExportSpecifier') continue; // An export refers to a binding.
    if (parent?.type === 'UnaryExpression' &&
        (parent.operator === 'delete' || parent.operator === 'typeof' && !reference.resolved)) continue;
    const normalized = alias + '.value(' + node.name + ')';
    if (parent?.type === 'Property' && parent.shorthand) replace(node, node.name + ': ' + normalized);
    else wrap(node, '(' + alias + '.value((', ')))');
  }

  function callableReference(node) {
    let parent = parents.get(node);
    while (parent?.type === 'ChainExpression') { node = parent; parent = parents.get(node); }
    return ((parent?.type === 'CallExpression' || parent?.type === 'NewExpression') && parent.callee === node) ||
      (parent?.type === 'TaggedTemplateExpression' && parent.tag === node);
  }
  function handledByParent(node) {
    const parent = parents.get(node);
    return parent?.type === 'MemberExpression' && parent.object === node && !unfinishedChain(node);
  }
  function referenceTarget(node) {
    let parent = parents.get(node);
    while (parent?.type === 'ChainExpression') { node = parent; parent = parents.get(node); }
    return callableReference(node) ||
      (['AssignmentExpression', 'AssignmentPattern', 'ForInStatement', 'ForOfStatement'].includes(parent?.type) && parent.left === node) ||
      (parent?.type === 'UpdateExpression' || parent?.type === 'UnaryExpression' && parent.operator === 'delete') ||
      parent?.type === 'ArrayPattern' || parent?.type === 'RestElement' ||
      (parent?.type === 'Property' && parents.get(parent)?.type === 'ObjectPattern');
  }

  const specifiers = [];
  const moduleReference = (node, reference) => {
    if (reference !== undefined && reference !== node.value) specifiers.push([node, reference]);
  };
  walk(ast, node => {
    if (nativeAccess.has(node)) return;
    if (classicBase && node.type === 'MemberExpression' && node.object.name === alias && node.property.name === 'base') return;
    if (node.type === 'ThisExpression' && !handledByParent(node)) {
      wrap(node, '(' + alias + '.value((', ')))');
    } else if (node.type === 'MemberExpression' && node.object.type !== 'Super' && !unfinishedChain(node.object)) {
      // Preserve the receiver for calls and tagged templates.
      wrap(node.object, '(' + alias + (callableReference(node) ? '.value((' : '.wrap(('), ')))');
    } else if (node.type === 'MetaProperty' && node.meta.name === 'import') {
      replace(node, alias + '.moduleMeta(import.meta,' + baseExpression + ')');
    } else if (staticImport(node)) {
      const specifier = node.source.value;
      moduleReference(node.source, address.moduleSpecifier(specifier, url));
    } else if (node.type === 'ImportExpression') {
      const reference = fixedImports.get(node.source.value);
      moduleReference(node.source, reference);
      if (reference === undefined) {
        // Import attributes can select a non-JavaScript module.
        const fetchOptions = node.options ? ',null' : options.moduleFetch ? ',' + JSON.stringify(options.moduleFetch) : '';
        wrap(node.source, alias + '.importURL((', '),' + baseExpression + fetchOptions + ')', 1);
      }
    }
    if (!handledByParent(node) && ((node.type === 'MemberExpression' && !referenceTarget(node) && !unfinishedChain(node)) ||
        (node.type === 'CallExpression' && node.callee.type !== 'Super' && !unfinishedChain(node)) ||
        (node.type === 'ChainExpression' && !referenceTarget(node)) ||
        node.type === 'NewExpression' || node.type === 'TaggedTemplateExpression')) {
      wrap(node, '(' + alias + '.value((', ')))');
    }
  });

  if (!runtimeIdentifier && (replacements.size || inserts.size)) {
    // Leave directives, declarations, top-level this and the module graph in their original scope.
    let prologue = source.startsWith('#!') ? (source.indexOf('\n') + 1 || source.length) : 0;
    for (const statement of ast.body) {
      if (statement.type !== 'ExpressionStatement' || !statement.directive) break;
      prologue = statement.end;
    }
    let runtime = 'this["__proxyToolkitRuntime"]';
    let localLocation = false;
    if (sourceType === 'auto' && kind === 'script') {
      const bindings = scopes.globalScope.set;
      // Top-level this is undefined in modules. Global aliases may be shadowed.
      runtime = '__proxyToolkitRuntime';
      if (bindings.has(runtime)) {
        const fallback = ['globalThis', 'window', 'self'].find(name => !bindings.has(name));
        if (!fallback) throw new SyntaxError('Cannot safely initialize an unclassified script with all global aliases bound');
        runtime = '(this || ' + fallback + ')["__proxyToolkitRuntime"]';
      }
      localLocation = bindings.get('location')?.defs.some(def => def.parent?.kind === 'var' || def.type === 'FunctionName');
    }
    let declaration = kind === 'module'
      ? `\nimport ${alias} from ${JSON.stringify(runtimeModuleURL)};\n`
      : `\nvar ${alias}=${runtime}${classicBase ? '.forScript()' : ''};\n`;
    // A top-level var is global in classic scripts but local in modules.
    if (localLocation) declaration += `if(this===void 0)${alias}={__proto__:${alias},get location(){return location},set location(v){location=v},locationInput:v=>v};\n`;
    if (kind === 'module' && !runtimeModuleURL) throw new TypeError('runtimeModuleURL is required for modules');
    // Capture the base before application code can mutate import.meta.
    if (inlineModule) declaration += `const ${baseName}=${alias}.moduleMeta(import.meta).url;\n`;
    insert(prologue, { kind: 'declaration', start: prologue, end: prologue, value: declaration });
  }
  // URL-only edits do not need a runtime import.
  for (const [node, reference] of specifiers) replace(node, JSON.stringify(reference));
  const output = renderEdits(source, edits);
  return output === marked ? original : embedSources(original, output, false, prefix);
}

function sourceEdits() {
  const replacements = new Map(), inserts = new Map();
  let insertionOrder = 0;
  const replace = (node, value) => replacements.set(node.start, { end: node.end, value });
  const insert = (position, entry) => {
    if (!inserts.has(position)) inserts.set(position, []);
    inserts.get(position).push({ ...entry, order: insertionOrder++ });
  };
  const wrap = (node, before, after, priority = 0) => {
    insert(node.start, { kind: 'open', start: node.start, end: node.end, value: before, priority });
    insert(node.end, { kind: 'close', start: node.start, end: node.end, value: after, priority });
  };
  return { replacements, inserts, replace, insert, wrap };
}

function renderEdits(source, { replacements, inserts }) {
  if (!replacements.size && !inserts.size) return source;

  let result = '', cursor = 0;
  const positions = [...new Set([...inserts.keys(), ...replacements.keys(), source.length])].sort((a, b) => a - b);
  for (const position of positions) {
    if (position < cursor) throw new Error('Overlapping JavaScript rewrite');
    result += source.slice(cursor, position);
    const entries = inserts.get(position) || [];
    entries.sort((a, b) => {
      const order = { close: 0, declaration: 1, open: 2 };
      return order[a.kind] - order[b.kind] ||
        (a.kind === 'open' ? b.end - a.end : b.start - a.start) ||
        (a.kind === 'close' ? a.priority - b.priority : b.priority - a.priority) ||
        (a.kind === 'close' ? b.order - a.order : a.order - b.order);
    });
    result += entries.map(entry => entry.value).join('');
    const replacement = replacements.get(position);
    if (replacement) { result += replacement.value; cursor = replacement.end; }
    else cursor = position;
  }
  return result;
}

export function rewriteJavaScript(source, options) {
  return rewriteSource(source, options);
}

// Use a synthetic function for parsing only. Eval still runs in the original scope.
export function rewriteEvalSource(source, options) {
  const context = options.evalContext || {};
  let name = '__pt_eval_' + hash(source);
  while (source.includes(name)) name += '_';
  const header = 'function ' + name + '(){\n';
  const wrapped = header + source + '\n}';
  const parserOptions = { ecmaVersion: 'latest', ranges: true, sourceType: context.strict ? 'module' : 'script',
    allowSuperOutsideMethod: true, checkPrivateFields: false };
  const original = parse(wrapped, parserOptions);
  const fn = original.body[0];
  const strict = !!context.strict || fn.body.body.some(statement => statement.directive === 'use strict');
  const evalContext = { ...context, strict, syntheticName: name };
  const output = rewriteSource(wrapped, { ...options, sourceType: parserOptions.sourceType, evalContext,
    handler: !!context.handler }, options.runtimeIdentifier);
  const rewritten = parse(output, parserOptions).body[0];
  return output.slice(rewritten.body.start + 1, rewritten.body.end - 1);
}

// Analyze parameters and body together, then invoke the native constructor.
export function rewriteFunction(parameters, body, options) {
  if (!Array.isArray(parameters) || parameters.some(parameter => typeof parameter !== 'string') || typeof body !== 'string') {
    throw new TypeError('Function parameters and body must already be strings');
  }
  const { kind = 'normal', runtimeIdentifier } = options;
  const kinds = { normal: 'function', async: 'async function', generator: 'function*', 'async-generator': 'async function*' };
  if (!Object.hasOwn(kinds, kind)) throw new TypeError('Unknown function kind: ' + kind);
  if (typeof runtimeIdentifier !== 'string' || !/^[A-Za-z_$][\w$]*$/.test(runtimeIdentifier)) {
    throw new TypeError('A global runtime identifier is required for function compilation');
  }
  const parserOptions = { ecmaVersion: 'latest', ranges: true, sourceType: 'script' };
  const binding = parse('var ' + runtimeIdentifier + ';', parserOptions).body[0];
  if (binding.declarations[0].id.name !== runtimeIdentifier) throw new TypeError('Invalid runtime identifier');
  const parameterText = parameters.join(',');
  let name = '__pt_function_' + hash(parameterText + '\0' + body);
  const header = () => kinds[kind] + ' ' + name + '(\n' + parameterText + '\n) {\n';
  let source = header() + body + '\n}';
  const parsed = parse(source, parserOptions);
  const fn = parsed.body[0];
  if (parsed.body.length !== 1 || fn.type !== 'FunctionDeclaration' || fn.id.name !== name ||
      fn.body.start !== header().length - 2 || fn.body.end !== source.length) {
    throw new SyntaxError('Invalid function parameter/body boundary');
  }
  const names = new Set();
  walk(parsed, node => { if (node.type === 'Identifier' && node !== fn.id) names.add(node.name); });
  while (names.has(name) || name === runtimeIdentifier) name += '_';
  source = header() + body + '\n}';
  const rewritten = rewriteSource(source, { ...options, sourceType: 'script' }, runtimeIdentifier);
  const output = parse(rewritten, parserOptions).body[0];
  const start = rewritten.indexOf('(', output.id.end) + 1;
  const end = rewritten.lastIndexOf(')', output.body.start);
  const rewrittenParameters = rewritten.slice(start, end);
  return {
    parameters: parameters.length ? [rewrittenParameters] : [],
    body: rewritten.slice(output.body.start + 1, output.body.end - 1),
  };
}

export function rewriteFunctionSource(source, options) {
  if (typeof source !== 'string') throw new TypeError('Function source must already be a string');
  const parsed = parse(source, { ecmaVersion: 'latest', ranges: true, sourceType: 'script' });
  const fn = parsed.body[0];
  if (parsed.body.length !== 1 || fn.type !== 'FunctionDeclaration' || !fn.id) {
    throw new SyntaxError('Expected the complete source of a constructed function');
  }
  const start = source.indexOf('(', fn.id.end) + 1;
  const end = source.lastIndexOf(')', fn.body.start);
  const parameters = source.slice(start, end);
  const kind = fn.async ? (fn.generator ? 'async-generator' : 'async') : (fn.generator ? 'generator' : 'normal');
  return rewriteFunction(parameters.trim() ? [parameters] : [], source.slice(fn.body.start + 1, fn.body.end - 1), {
    ...options, kind,
  });
}

export function rewriteHandler(body, options) {
  return rewriteFunction(options.parameters || ['event'], body, { ...options, kind: 'normal', handler: true }).body;
}
