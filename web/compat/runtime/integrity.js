import { createAddressSpace } from '../address.ts';
import { moduleMapInfo, moduleMapPolicy, mixedIntegrityError } from '../import-integrity.js';

const NativeURL = URL;
const queryOf = url => url.search || (url.href.split('#', 1)[0].endsWith('?') ? '?' : '');

// Track candidates until the browser resolves relative references.
export function resourceCatalogue(scope, initial = []) {
  const root = new NativeURL('/', scope);
  const exact = new Set(), tails = new Map(), queries = new Set();
  let any = false;
  function add(input) {
    const raw = input.replace(/^[\x00-\x20]+|[\x00-\x20]+$/g, '').replace(/[\t\n\r]/g, '');
    if (!raw) return;
    let url;
    try { url = new NativeURL(raw, root); } catch { return; }
    if (url.origin !== root.origin) return;
    const key = url.href.split('#', 1)[0];
    const ref = raw.toLowerCase().startsWith(root.protocol) ? raw.slice(root.protocol.length) : raw;
    const query = queryOf(url);
    if (!ref || ref[0] === '#') any = true;
    else if (ref[0] === '?') queries.add(query);
    else if (/^[\/\\]/.test(ref)) exact.add(key);
    else {
      if (!tails.has(query)) tails.set(query, new Set());
      tails.get(query).add(url.pathname);
    }
  }
  for (const ref of initial) add(ref);
  return { add, has(input) {
    const url = new NativeURL(input);
    if (url.origin !== root.origin) return false;
    const key = url.href.split('#', 1)[0];
    if (any || exact.has(key)) return true;
    const query = queryOf(url);
    if (queries.has(query)) return true;
    for (const tail of tails.get(query) || []) if (url.pathname.endsWith(tail)) return true;
    return false;
  } };
}

export function installResourceCatalogue(global, config) {
  const { document, Element, MutationObserver, navigator } = global;
  const catalogue = resourceCatalogue(config.scope, config.canonical);
  const space = createAddressSpace(config.scope);
  const guards = new Map(), relativeGuards = new Map(), prepared = new WeakSet();
  const pending = new Set(), modules = new Map(), redirected = new Set();
  const nativeText = Object.getOwnPropertyDescriptor(global.Node.prototype, 'textContent').get;
  const baseURI = Object.getOwnPropertyDescriptor(global.Node.prototype, 'baseURI').get;
  const localName = Object.getOwnPropertyDescriptor(Element.prototype, 'localName').get;
  const nodeType = Object.getOwnPropertyDescriptor(global.Node.prototype, 'nodeType').get;
  const tokens = s => [...new Set(s.split(/[\t\n\f\r ]+/).filter(Boolean))].sort().join(' ');
  let blocked = false;
  const policy = moduleMapPolicy();
  const blockedURLs = new Set();
  config.blockIntegrityModules = urls => {
    if (!urls?.length) blocked = true;
    else for (const url of urls) blockedURLs.add(url.split('#', 1)[0]);
  };
  function rememberMap(info, el, uncertain = false) {
    if (el && !uncertain) prepared.add(el);
    if (!info) return;
    for (const row of policy.observe(info)) {
      const expected = tokens(row.integrity);
      if (!expected) continue;
      if (row.native === row.logical) continue;
      if (!guards.has(row.logical)) {
        guards.set(row.logical, { integrity: row.integrity, fetchIntegrity: info.fetchIntegrity });
        if (info.fetchIntegrity) pending.add(row.logical);
      }
      if (uncertain && row.key) {
        if (!relativeGuards.has(expected)) relativeGuards.set(expected, resourceCatalogue(config.scope));
        relativeGuards.get(expected).add(row.key);
      }
    }
    if (policy.mixed && !blocked) {
      blocked = true;
      global.console.error('[Root compatibility]', mixedIntegrityError);
    }
    return !blocked;
  }
  config.noteImportMap = rememberMap;
  for (const info of config.importMaps || []) rememberMap(info);
  const get = Element.prototype.getAttribute;
  const set = Element.prototype.setAttribute, append = global.Node.prototype.appendChild;
  const create = document.createElement.bind(document);
  // If CSP prevents aliases, supply integrity at fetch time.
  // A redirect must not transfer a pin to an independent import.
  function prepareModule(url, element, parent) {
    if (!pending.size || blocked || blockedURLs.has(url.split('#', 1)[0])) return;
    if (element) {
      if (element.localName === 'script') {
        if (get.call(element, 'type')?.trim().toLowerCase() !== 'module') return;
      } else if (element.localName !== 'link' || !get.call(element, 'rel')?.toLowerCase().split(/\s+/).includes('modulepreload') ||
          get.call(element, 'media') || !['', 'script'].includes(get.call(element, 'as')?.toLowerCase() || '')) return;
    } else if (!NativeURL.canParse(url) || policy.mayRemap(url)) return;
    // Preloading a parent alone must not start its dependencies.
    if (!modules.has(url)) modules.set(url, {});
    const state = modules.get(url);
    if (element?.localName !== 'link' && !state.requested) {
      state.requested = true;
      if (state.imports) prepareImports(state.imports);
    }
    if (!pending.delete(url) || (element && get.call(element, 'integrity') !== null)) return;
    const link = create('link');
    set.call(link, 'rel', 'modulepreload');
    set.call(link, 'href', url);
    set.call(link, 'integrity', guards.get(url).integrity);
    if (parent?.credentials === 'include') set.call(link, 'crossorigin', 'use-credentials');
    if (parent?.referrerPolicy) set.call(link, 'referrerpolicy', parent.referrerPolicy);
    if (element) for (const name of ['crossorigin', 'referrerpolicy', 'fetchpriority']) {
      const value = get.call(element, name);
      if (value !== null) set.call(link, name, value);
    }
    append.call(document.head, link);
    link.remove();
  }
  function prepareImports(message) {
    for (const url of message.urls) prepareModule(url, null, message);
  }
  const query = Element.prototype.querySelectorAll;
  const selector = 'script[type],script[charset],script[crossorigin],script[integrity][src],link[integrity][href]';
  const classic = new Map(), corsClassic = new Map();
  function noteClassic(url, cors, label) {
    let encoding = config.encoding || 'utf-8';
    if (label) try { encoding = new TextDecoder(label).encoding; } catch {}
    (cors ? corsClassic : classic).set(url.split('#', 1)[0], encoding);
  }
  for (const entry of config.classic || []) noteClassic(...entry);
  const scriptURL = Object.getOwnPropertyDescriptor(global.HTMLScriptElement.prototype, 'src').get;
  function inspectMap(el, wasMap = false, previousText) {
    if (el?.localName !== 'script' || prepared.has(el) || get.call(el, 'src') !== null ||
        (config.styleClient && (get.call(el, 'data-pt-compiled') === config.styleClient ||
          get.call(el, 'data-pt-pending') === config.styleClient)) ||
        !(wasMap || get.call(el, 'type')?.trim().toLowerCase() === 'importmap')) return;
    const text = previousText ?? nativeText.call(el);
    if (text) {
      rememberMap(moduleMapInfo(text, config.scope, space.fromPhysical(baseURI.call(el)).href), null, true);
    }
  }
  function note(el, wasProtected = false, previous) {
    let tag;
    try { tag = localName.call(el); } catch { return; } // Use the native getter for adopted elements.
    const name = tag === 'script' ? 'src' : tag === 'link' ? 'href' : null;
    if (name === 'src' && el.isConnected) {
      inspectMap(el);
      const cors = get.call(el, 'crossorigin') !== null, label = get.call(el, 'charset');
      if ((cors || label) && el instanceof global.HTMLScriptElement && get.call(el, 'src') &&
          get.call(el, 'type')?.trim().toLowerCase() !== 'module') noteClassic(scriptURL.call(el), cors, label);
    }
    if (!name || !(wasProtected || get.call(el, 'integrity'))) return;
    const ref = get.call(el, name);
    if (ref) catalogue.add(ref);
    if (previous) catalogue.add(previous);
  }
  function tree(node) {
    if (!node || nodeType.call(node) !== 1) return;
    const remember = el => { note(el); if (!el.isConnected) inspectMap(el); };
    remember(node);
    if (node.childElementCount) query.call(node, selector).forEach(remember);
  }
  // Keep observed declarations even if the page reverts them in the same task.
  function mutations(records) {
    const hadIntegrity = new Set(records.filter(r => r.attributeName === 'integrity' && r.oldValue).map(r => r.target));
    const wasMap = new Set(records.filter(r => r.attributeName === 'type' && /^\s*importmap\s*$/i.test(r.oldValue || '')).map(r => r.target));
    for (const r of records) {
      const el = r.type === 'characterData' ? r.target.parentElement : r.target;
      if (el?.localName === 'script' && !prepared.has(el) && (wasMap.has(el) || /^\s*importmap\s*$/i.test(get.call(el, 'type') || '')) &&
          (r.type === 'childList' && r.removedNodes.length || r.type === 'characterData' && r.oldValue ||
           r.attributeName === 'src' && r.oldValue === null)) {
        blocked = true; // The current DOM cannot recover a replaced inline map.
      }
      if (r.type === 'attributes') {
        note(r.target, hadIntegrity.has(r.target), ['src', 'href'].includes(r.attributeName) && r.oldValue);
        if (r.attributeName === 'type' && wasMap.has(r.target)) inspectMap(r.target, true);
      } else if (r.type === 'childList') {
        for (const node of r.addedNodes) tree(node);
        for (const node of r.removedNodes) tree(node);
        if (r.target.localName === 'script') {
          inspectMap(r.target);
          if (r.removedNodes.length) inspectMap(r.target, false, [...r.removedNodes].map(n => nativeText.call(n)).join(''));
        }
      } else {
        inspectMap(r.target.parentElement, false, r.oldValue);
        inspectMap(r.target.parentElement);
      }
    }
  }
  const observer = new MutationObserver(mutations);
  const watch = node => observer.observe(node, { subtree: true, childList: true, attributes: true,
    characterData: true, characterDataOldValue: true, attributeOldValue: true, attributeFilter: ['src', 'href', 'integrity', 'type'] });
  watch(document);
  tree(document.documentElement);
  for (const Type of [global.HTMLScriptElement, global.HTMLLinkElement]) {
    const attr = Object.getOwnPropertyDescriptor(Type.prototype, 'integrity');
    if (attr?.set) Object.defineProperty(Type.prototype, 'integrity', { ...attr, set(value) {
      note(this);
      attr.set.call(this, value);
      note(this);
    } });
  }
  const attach = Element.prototype.attachShadow;
  if (attach) Element.prototype.attachShadow = new Proxy(attach, { apply(native, receiver, args) {
    const shadow = Reflect.apply(native, receiver, args);
    watch(shadow); return shadow;
  } });
  const workers = navigator.serviceWorker;
  workers.addEventListener('message', e => {
    if (e.source !== workers.controller || !e.ports[0]) return;
    if (e.data?.type === 'PT_MODULE_REDIRECT') {
      redirected.add(e.data.url);
      try { config.mapRedirectedModule(e.data.url); }
      catch (error) { global.console.warn('[Root compatibility]', error); }
      return e.ports[0].postMessage(null);
    }
    if (e.data?.type === 'PT_MODULE_IMPORTS') {
      mutations(observer.takeRecords());
      const state = modules.get(e.data.referrer);
      if (state?.requested) prepareImports(e.data);
      else if (state) state.imports = e.data;
      return e.ports[0].postMessage(null);
    }
    if (e.data?.type !== 'PT_CANONICAL_RESOURCE') return;
    mutations(observer.takeRecords());
    // CSP can prevent adding an import map. Match only a confirmed redirected parent.
    const mounted = e.data.modulePossible && redirected.has(e.data.referrer) && e.data.urls[0].startsWith(config.scope);
    const urls = mounted ? [space.fromPhysical(e.data.urls[0]).href, ...e.data.urls] : e.data.urls;
    const [requested] = urls, metadata = tokens(e.data.integrity || '');
    // Keep the original request digest across redirects. Reject conflicting pins.
    const missing = e.data.modulePossible && !metadata && guards.get(requested);
    const deny = e.data.modulePossible && (blocked || urls.some(url => blockedURLs.has(url.split('#', 1)[0])) ||
      (missing && !missing.fetchIntegrity) ||
      [...relativeGuards].some(([expected, refs]) => expected !== metadata && urls.some(url => refs.has(url))));
    if (deny) return e.ports[0].postMessage('blocked');
    const canonical = missing ? { integrity: missing.integrity } : urls.some(url => catalogue.has(url));
    const inspect = e.data.modulePossible && pending.size && modules.has(requested);
    const url = requested.split('#', 1)[0];
    const encoding = e.data.destination === 'style' ? config.encoding :
      e.data.modulePossible ? corsClassic.get(url) : classic.get(url) || config.encoding;
    e.ports[0].postMessage(inspect || encoding || mounted ? { canonical, inspect: !!inspect, encoding, mounted } : canonical);
  });
  workers.startMessages?.();
  return { note, add: catalogue.add, prepareModule };
}
