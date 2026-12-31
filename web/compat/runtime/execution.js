import { rewriteJavaScript, rewriteFunctionSource, rewriteEvalSource } from '../rewrite/javascript.js';
import { originalSource } from '../rewrite/function-source.js';
import { scriptKind, rewriteEventHandler, handlerScopes, isEventHandler } from '../rewrite/markup.js';
import { hasScriptPolicy, restrictsAppBase, moduleMapInfo, integrityAliases, companionText } from '../import-integrity.js';

// Prepare source only. Execution and policy checks stay with the browser.
export function installExecution({ global, runtime, config, logicalBase, record, noteResource, nativeGet, nativeSet, nativeHas, nativeBase, nativeInnerHTML }) {
  const { document, Element, Node, CharacterData, HTMLScriptElement } = global;
  const nativeString = global.Function.prototype.toString;
  const nativeEval = global.eval;
  const nativeDescriptor = Object.getOwnPropertyDescriptor;
  const nativeApply = Reflect.apply;
  const nativeCallMethod = global.Function.prototype.call;
  const nativeApplyMethod = global.Function.prototype.apply;
  const nativeBindMethod = global.Function.prototype.bind;
  const iteratorSymbol = Symbol.iterator;
  const nativeCreate = document.createElement.bind(document);
  const nativeAppend = Node.prototype.appendChild;
  const nativeInsert = Node.prototype.insertBefore;
  const nativeRemove = Element.prototype.remove;
  const livePolicies = document.querySelectorAll.bind(document);
  const text = Object.getOwnPropertyDescriptor(HTMLScriptElement.prototype, 'text');
  const textContent = Object.getOwnPropertyDescriptor(Node.prototype, 'textContent');
  const innerHTML = nativeInnerHTML;
  const innerText = Object.getOwnPropertyDescriptor(global.HTMLElement.prototype, 'innerText');
  const data = Object.getOwnPropertyDescriptor(CharacterData.prototype, 'data');
  const connected = Object.getOwnPropertyDescriptor(Node.prototype, 'isConnected').get;
  const children = Object.getOwnPropertyDescriptor(Node.prototype, 'childNodes').get;
  const nodeType = Object.getOwnPropertyDescriptor(Node.prototype, 'nodeType').get;
  const contains = Node.prototype.contains;
  const nativeReplace = Element.prototype.replaceChildren;
  const scriptRecords = new WeakMap(), functionSources = new WeakMap();
  const preparedMaps = new WeakSet(), mapBindings = new Map();
  for (const map of config.importMaps || []) integrityAliases(map.entries, mapBindings);
  const options = () => ({ scope: config.scope, url: logicalBase(), runtimeModuleURL: config.runtimeModuleURL });
  let binding;
  let evalTail;
  const bindingSignal = {};
  const bindingProbe = Object.freeze({ [Symbol.toPrimitive]() { throw bindingSignal; } });
  // Location aborts at string conversion. Restore ordinary bindings synchronously.
  runtime.isGlobalLocation = (read, write) => {
    try {
      const previous = read();
      try { write(bindingProbe); }
      catch (error) { return error === bindingSignal; }
      write(previous);
    } catch {} // Leave errors for the original expression.
    return false;
  };

  function functionBinding(source, fresh = false) {
    if (fresh || !binding || source.includes(binding)) {
      do {
        binding = '__pt_runtime_' + Array.from(global.crypto.getRandomValues(new Uint32Array(4)), n => n.toString(16)).join('_');
      } while (binding in global || source.includes(binding));
      Object.defineProperty(global, binding, { value: runtime });
    }
    return binding;
  }
  function rewriteEval(input, metadata) {
    if (typeof input !== 'string') return input;
    try {
      return rewriteEvalSource(input, { ...options(), url: metadata.url || logicalBase(),
        runtimeIdentifier: functionBinding(input), evalContext: metadata });
    } catch {
      // Preserve native CSP and syntax checks when rewriting is unsafe.
      return input;
    }
  }
  runtime.canRewriteEval = () => {
    const descriptor = nativeDescriptor(global, 'eval');
    return !!descriptor && Object.hasOwn(descriptor, 'value');
  };
  runtime.evalCandidate = reader => reader();
  runtime.prepareDirectEval = (candidate, args, metadata) => {
    const head = candidate === nativeEval ? rewriteEval(args[0], metadata) : args[0];
    // All arguments are evaluated before preparing the first one.
    evalTail = args;
    return { head };
  };
  runtime.takeEvalTail = () => {
    const args = evalTail || [];
    evalTail = undefined;
    return { [iteratorSymbol]() {
      let index = 1;
      return { next() { return index < args.length ? { value: args[index++], done: false } : { done: true }; } };
    } };
  };
  function indirectEval(args, url) {
    const metadata = { varScopeKind: 'global', visibleBindings: [], strict: false, url };
    const prepared = args.length ? [rewriteEval(args[0], metadata), ...args.slice(1)] : args;
    return nativeApply(nativeEval, undefined, prepared);
  }
  function callable(fn, url) {
    return fn === nativeEval ? new Proxy(nativeEval, { apply(target, receiver, args) { return indirectEval(args, url); } }) : fn;
  }
  runtime.callable = callable;
  runtime.invoke = (fn, receiver, args, url) => {
    if (fn === nativeEval) return indirectEval(args, url);
    if (receiver === nativeEval && [nativeCallMethod, nativeApplyMethod, nativeBindMethod].includes(fn)) receiver = callable(receiver, url);
    return nativeApply(fn, receiver, args);
  };
  runtime.bindCall = (fn, receiver, url) => typeof fn === 'function'
    ? (...args) => runtime.invoke(fn, receiver, args, url) : fn;
  runtime.method = (receiver, key, url) => {
    receiver = runtime.value(receiver);
    return runtime.bindCall(runtime.wrap(receiver)[key], receiver, url);
  };
  runtime.privateMethod = (receiver, getter, url) => runtime.bindCall(getter(receiver), receiver, url);
  function constructFunction(target, args, newTarget) {
    // Run native checks and conversions without executing the body.
    const original = Reflect.apply(target, undefined, args);
    const source = nativeString.call(original);
    let rewritten;
    for (;;) {
      try {
        rewritten = rewriteFunctionSource(source, { ...options(), runtimeIdentifier: functionBinding(source) });
        break;
      } catch (error) {
        if (error.code !== 'PT_RUNTIME_BINDING_COLLISION') throw error;
        functionBinding(source, true);
      }
    }
    const parameters = [...rewritten.parameters, rewritten.body];
    const result = newTarget ? Reflect.construct(target, parameters, newTarget) : Reflect.apply(target, undefined, parameters);
    functionSources.set(result, source);
    return result;
  }
  const constructors = [global.Function, Object.getPrototypeOf(async function () {}).constructor,
    Object.getPrototypeOf(function* () {}).constructor, Object.getPrototypeOf(async function* () {}).constructor];
  for (const native of constructors) {
    const view = new Proxy(native, {
      apply(target, receiver, args) { return constructFunction(target, args); },
      construct(target, args, newTarget) { return constructFunction(target, args, newTarget); },
    });
    Object.defineProperty(native.prototype, 'constructor', { ...Object.getOwnPropertyDescriptor(native.prototype, 'constructor'), value: view });
    if (native === constructors[0]) global.Function = view;
  }
  Object.defineProperty(constructors[0].prototype, 'toString', {
    ...Object.getOwnPropertyDescriptor(constructors[0].prototype, 'toString'),
    value: new Proxy(nativeString, { apply(target, receiver, args) {
      return functionSources.get(receiver) ?? originalSource(Reflect.apply(target, receiver, args));
    } }),
  });

  for (const [index, prototype] of [Element.prototype, global.HTMLFormElement.prototype, global.Document.prototype].entries()) {
    Object.defineProperty(prototype, handlerScopes[index], { get() { return this; } });
    Object.defineProperty(global, handlerScopes[index], { value: null });
  }
  runtime.handlerTarget = scopes => {
    const visited = new Set();
    for (const owner of scopes) {
      if (!owner || visited.has(owner)) continue;
      visited.add(owner);
      if (!('location' in owner)) continue;
      const unscopables = owner[Symbol.unscopables];
      if (unscopables && (typeof unscopables === 'object' || typeof unscopables === 'function') && unscopables.location) continue;
      return runtime.wrap(owner);
    }
    return runtime.wrap(global);
  };
  function setHandler(element, name, input) {
    // Stage conversion off-DOM so custom elements see a single write.
    nativeHas.call(element, name);
    const staging = nativeCreate('div');
    nativeSet.call(staging, name, input);
    const raw = nativeGet.call(staging, name);
    const state = record(element, name);
    state.raw = raw;
    const compiled = rewriteEventHandler(raw, { ...options(), handlerName: name, tag: element.localName });
    state.physical = compiled; state.ready = true;
    nativeSet.call(element, name, compiled);
  }
  function isHandler(element, name) {
    return element.namespaceURI === 'http://www.w3.org/1999/xhtml' && isEventHandler(name.toLowerCase(), element.localName);
  }

  function isScript(node) { return node instanceof HTMLScriptElement && !nativeHas.call(node, 'data-pt-internal'); }
  function isNode(value) { try { nodeType.call(value); return true; } catch { return false; } }
  function canInsert(parent, nodes) {
    return nodes.every(node => typeof node === 'string' || isNode(node) && [1, 3, 8, 11].includes(node.nodeType) &&
      !contains.call(node, parent) && (node.nodeType !== 11 || canInsert(parent, list(node))));
  }
  function kind(script) {
    return scriptKind({ attrs: ['type', 'language'].filter(name => nativeHas.call(script, name))
      .map(name => ({ name, value: nativeGet.call(script, name) })) });
  }
  function list(node) { return Array.from(children.call(node)); }
  function compilationContext(script) {
    const isMap = nativeGet.call(script, 'type')?.trim().toLowerCase() === 'importmap';
    const sourceType = isMap ? 'importmap' : kind(script);
    return sourceType && !nativeHas.call(script, 'src') ? { sourceType, url: logicalBase(), ...(isMap ? { map: script } : {}) } : null;
  }
  function sameContext(left, right) { return left?.sourceType === right?.sourceType && left?.url === right?.url; }
  const restricted = (name, check) => config.mapPolicy?.[name] || [...livePolicies('meta[http-equiv]')].some(meta =>
    nativeGet.call(meta, 'http-equiv').trim().toLowerCase() === 'content-security-policy' &&
    check(nativeGet.call(meta, 'content') || ''));
  function appendImportMap(source, base) {
    const companion = nativeCreate('script');
    config.noteImportMap?.(null, companion);
    nativeSet.call(companion, 'type', 'importmap');
    nativeSet.call(companion, 'data-pt-internal', '');
    text.set.call(companion, source);
    const head = document.head;
    if (!base) return nativeAppend.call(head, companion);
    // Use the logical base only during synchronous registration.
    const temporary = nativeCreate('base');
    nativeSet.call(temporary, 'href', base);
    try {
      nativeInsert.call(head, temporary, head.firstChild);
      if (nativeBase.call(document) !== base) throw new SyntaxError('Cannot establish import-map base');
      nativeAppend.call(head, companion);
    } finally {
      nativeRemove.call(temporary);
      nativeRemove.call(companion);
    }
  }
  config.mapRedirectedModule = url => {
    if (config.appTransport || !url.startsWith(config.scope) || restricted('script', hasScriptPolicy)) return;
    // Restrict the mapping to the final module so its sibling and root imports share one URL.
    const scopes = { [url]: { [config.scope]: global.location.origin + '/' } };
    nativeRemove.call(appendImportMap(JSON.stringify({ scopes })));
  };
  function compile(source, context, previous) {
    if (!context) return source;
    if (context.map) {
      if (!source || preparedMaps.has(context.map)) return source;
      preparedMaps.add(context.map);
      const scriptCSP = restricted('script', hasScriptPolicy);
      const info = moduleMapInfo(source, config.scope, context.url,
        { prepare: !context.uncertainBase, runtimeModuleURL: config.runtimeModuleURL });
      const { entries, routes } = info;
      const fixedBase = scriptCSP && restricted('base', restrictsAppBase);
      info.fetchIntegrity = fixedBase && !routes && !info.unresolved;
      if (config.noteImportMap?.(info, context.map) === false || (!entries.length && !routes)) return source;
      const ambiguous = context.uncertainBase && entries.some(row => row.logical !== row.native);
      try {
        if (ambiguous) throw new SyntaxError('Import-map base is not determined before this DOM insertion');
        const aliases = integrityAliases(entries, mapBindings);
        if (aliases.size || routes) {
          if (fixedBase && routes) throw new SyntaxError('Cannot adapt import-map routes under script and base CSP');
          if (scriptCSP && routes?.scopes) throw new SyntaxError('Cannot adapt inline module scopes under script CSP');
          if (fixedBase) return source; // Do not insert a base under a restrictive CSP.
          if (scriptCSP) appendImportMap(source, context.url);
          else appendImportMap(companionText(source, aliases, routes));
        }
      } catch (error) {
        // An ambiguous route must not load a different, unpinned resource.
        config.blockIntegrityModules?.(ambiguous || routes ? undefined : entries.flatMap(row => [row.logical, row.native]));
        global.console.error('[Root compatibility]', error.message);
      }
      return source; // Keep the original map bytes for CSP.
    }
    if (previous?.raw === source && sameContext(previous.context, context)) return previous.compiled;
    try { return rewriteJavaScript(source, { scope: config.scope, runtimeModuleURL: config.runtimeModuleURL, inline: true, ...context }); }
    catch (error) {
      if (typeof error.pos === 'number') return source;
      return 'throw new SyntaxError(' + JSON.stringify(error.message) + ');';
    }
  }
  function views(script) {
    return { text: text.get.call(script), textContent: textContent.get.call(script),
      innerHTML: innerHTML.get.call(script), innerText: innerText.get.call(script) };
  }
  function sourceOf(plan) { return plan.filter(entry => entry.raw !== undefined).map(entry => entry.raw).join(''); }
  function originalText(node, originals) {
    const actual = data.get.call(node), previous = originals.get(node);
    return previous && actual === previous.encoded ? previous.raw : actual;
  }
  function planNodes(nodes, previous) {
    const originals = new Map(previous?.plan.map(entry => [entry.node, entry]));
    return nodes.map(node => ({ node, raw: node.nodeType === 3 ? originalText(node, originals) : undefined }));
  }
  function matches(script, state) {
    const actual = list(script);
    if (actual.length !== state.plan.length) return false;
    return state.plan.every((entry, index) => (typeof entry.node === 'string' ? actual[index].nodeType === 3 : entry.node === actual[index]) &&
      (entry.raw === undefined || data.get.call(actual[index]) === entry.encoded));
  }
  function finalize(script, state) {
    if (!state || scriptRecords.get(script) !== state || !matches(script, state)) return;
    const actual = list(script);
    state.plan = state.plan.map((entry, index) => ({ ...entry, node: actual[index] }));
    state.physicalViews = views(script);
    return state;
  }
  function currentState(script) {
    const state = scriptRecords.get(script);
    if (!state || !matches(script, state)) return;
    return state.physicalViews ? state : finalize(script, state);
  }
  function writePlan(plan, raw, compiled, args) {
    let first = true;
    for (const entry of plan) {
      if (entry.raw === undefined) continue;
      // Preserve text node boundaries and avoid redundant mutations.
      entry.encoded = compiled === raw ? entry.raw : first ? compiled : '';
      first = false;
      if (typeof entry.node === 'string') args[entry.index] = entry.encoded;
      else if (data.get.call(entry.node) !== entry.encoded) data.set.call(entry.node, entry.encoded);
    }
  }
  function remember(script, raw, compiled, originalViews, context, plan) {
    if (compiled === raw) { scriptRecords.delete(script); return; }
    const state = { raw, compiled, views: originalViews, context, plan };
    scriptRecords.set(script, state);
    return state;
  }
  function prepareScript(script, stableBase) {
    if (!isScript(script) || nativeHas.call(script, 'data-pt-compiled')) return;
    const known = scriptRecords.get(script);
    const previous = currentState(script), context = compilationContext(script);
    if (context?.map) context.uncertainBase = !stableBase;
    if (!context && !known) return;
    if (previous && sameContext(previous.context, context)) return;
    const plan = planNodes(list(script), known), raw = sourceOf(plan);
    const compiled = compile(raw, context, previous);
    if (compiled === raw && !known) return;
    const originalViews = previous?.views || views(script);
    if (known && !previous) {
      originalViews.text = raw;
      if (plan.every(entry => entry.node.nodeType === 3)) {
        originalViews.textContent = raw;
        originalViews.innerHTML = raw;
      }
      delete originalViews.innerText;
    }
    writePlan(plan, raw, compiled);
    finalize(script, remember(script, raw, compiled, originalViews, context, plan));
  }
  function prepareTree(node, stableBase = true) {
    if (!node || typeof node !== 'object') return;
    noteResource?.(node);
    if (isScript(node)) prepareScript(node, stableBase);
    if (node.nodeType === 1 || node.nodeType === 11) for (const child of list(node)) prepareTree(child, false);
  }
  function prepareMutation(script, incoming, mode, reference, args) {
    if (nativeHas.call(script, 'data-pt-compiled')) return;
    const known = scriptRecords.get(script);
    const previous = currentState(script), context = compilationContext(script);
    if (!context && !known) return;
    const current = list(script);
    if (reference && !current.includes(reference)) return;
    const entries = incoming.flatMap((node, index) => node?.nodeType === 11 ? list(node).map(node => ({ node })) : [{ node, index }]);
    if (entries.some(({ node }) => typeof node !== 'string' &&
        (![1, 3, 8].includes(node?.nodeType) || contains.call(node, script)))) return;
    // Repeated nodes move to their last position. Each string creates a new text node.
    const finalEntries = entries.filter((entry, index) => typeof entry.node === 'string' ||
      !entries.slice(index + 1).some(other => other.node === entry.node));
    let next = mode === 'replaceAll' ? [] : current.filter(node => !finalEntries.some(entry => entry.node === node)).map(node => ({ node }));
    let anchor = reference;
    while (anchor && finalEntries.some(entry => entry.node === anchor)) anchor = current[current.indexOf(anchor) + 1];
    const at = mode === 'prepend' ? 0 : anchor ? next.findIndex(entry => entry.node === anchor) : next.length;
    next.splice(at, mode === 'replace' && next[at]?.node === reference ? 1 : 0, ...finalEntries);
    const originals = new Map(known?.plan.map(entry => [entry.node, entry]));
    for (const entry of next) entry.raw = typeof entry.node === 'string' ? entry.node : entry.node.nodeType === 3
      ? originalText(entry.node, originals) : undefined;
    const raw = sourceOf(next), compiled = compile(raw, context, previous);
    if (compiled === raw && !known) return;
    writePlan(next, raw, compiled, args);
    return remember(script, raw, compiled, { text: raw, textContent: raw, innerText: raw }, context, next);
  }
  for (const [name, mode, referenceIndex] of [['appendChild', 'append'], ['insertBefore', 'append', 1], ['replaceChild', 'replace', 1]]) {
    const native = Node.prototype[name];
    Node.prototype[name] = function (...args) {
      if (args.length < (name === 'appendChild' ? 1 : 2) || !connected.call(this) || this.nodeType !== 1 ||
          !isNode(args[0]) || !canInsert(this, [args[0]]) ||
          (name === 'replaceChild' && !isNode(args[1])) ||
          (args[referenceIndex] != null && (!isNode(args[referenceIndex]) || args[referenceIndex].parentNode !== this))) return Reflect.apply(native, this, args);
      const prepared = isScript(this) && prepareMutation(this, [args[0]], mode, args[referenceIndex], args);
      prepareTree(args[0]);
      const result = Reflect.apply(native, this, args);
      finalize(this, prepared);
      return result;
    };
  }
  for (const Type of [Element, global.Document, global.DocumentFragment]) {
    const prototype = Type.prototype;
    for (const [name, mode] of [['append', 'append'], ['prepend', 'prepend'], ['replaceChildren', 'replaceAll']]) {
      const native = prototype[name];
      if (!native) continue;
      prototype[name] = function (...args) {
        if (!(this instanceof Type) || !connected.call(this) || this.nodeType !== 1) return Reflect.apply(native, this, args);
        if (!args.length && name !== 'replaceChildren') return Reflect.apply(native, this, args);
        args = args.map(value => isNode(value) ? value : toString(value));
        if (!canInsert(this, args)) return Reflect.apply(native, this, args);
        const prepared = isScript(this) && prepareMutation(this, args.slice(), mode, undefined, args);
        for (const node of args) prepareTree(node, args.length === 1);
        const result = Reflect.apply(native, this, args);
        finalize(this, prepared);
        return result;
      };
    }
  }
  function toString(value) {
    if (typeof value === 'symbol') throw new TypeError('Cannot convert a Symbol to a string');
    return String(value);
  }
  // Some browsers redeclare text setters on HTMLScriptElement.
  for (let prototype = HTMLScriptElement.prototype; prototype; prototype = Object.getPrototypeOf(prototype)) {
    for (const name of ['text', 'textContent', 'innerText', 'innerHTML']) {
      const previous = nativeDescriptor(prototype, name);
      if (!previous?.get || !previous.set) continue;
      const descriptor = prototype === Element.prototype && name === 'innerHTML' ? innerHTML : previous;
      Object.defineProperty(prototype, name, { ...previous,
        get() {
          const actual = descriptor.get.call(this);
          const state = scriptRecords.has(this) && currentState(this);
          return state && state.views[name] !== undefined && actual === state.physicalViews[name] ? state.views[name] : actual;
        },
        set(input) {
          if (!isScript(this)) return previous.set.call(this, input);
          if (!connected.call(this)) return descriptor.set.call(this, input);
          const context = compilationContext(this);
          if (!context) { scriptRecords.delete(this); return descriptor.set.call(this, input); }
          const staging = nativeCreate('script');
          descriptor.set.call(staging, input);
          const plan = planNodes(list(staging)), raw = sourceOf(plan), compiled = compile(raw, context);
          const originalViews = views(staging);
          writePlan(plan, raw, compiled);
          const prepared = remember(this, raw, compiled, originalViews, context, plan);
          nativeReplace.apply(this, list(staging));
          finalize(this, prepared);
        },
      });
    }
  }
  return { setHandler, isHandler, prepareScript };
}
