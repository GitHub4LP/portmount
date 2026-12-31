import { bridgeWebSocket } from '../../websocket.js';
(function (global) {
  'use strict';
  const document = global.document;
  const { Element, Node, History, Location,
    HTMLAnchorElement, HTMLAreaElement, HTMLFormElement, MutationObserver } = global;
  const bootstrap = document.currentScript;
  const config = JSON.parse(bootstrap.getAttribute('data-config'));
  // Restore bootstrap scripts to the head before application code runs.
  if (bootstrap.parentElement === document.body && bootstrap.hasAttribute('data-pt-internal') &&
      bootstrap.previousElementSibling?.hasAttribute('data-pt-internal')) {
    document.head.append(bootstrap.previousElementSibling, bootstrap);
  }
  const toolkit = global.ProxyToolkitCompat;
  const space = toolkit.createAddressSpace(config.scope);
  const readCSS = text => toolkit.readCSSValue(text, space, config.styleClient);
  const writeCSS = text => toolkit.writeCSSValue(text, space, config.styleClient);
  const NativeURL = global.URL;
  const location = global.location;
  const nativeGet = Element.prototype.getAttribute;
  const nativeSet = Element.prototype.setAttribute;
  const nativeRemove = Element.prototype.removeAttribute;
  const nativeHas = Element.prototype.hasAttribute;
  const nativeQuery = document.querySelectorAll.bind(document);
  const nativeAssign = location.assign;
  const nativeReplace = location.replace;
  const nativeReload = location.reload;
  const nativeHistoryState = Object.getOwnPropertyDescriptor(History.prototype, 'state').get;
  const nativeReflectSet = Reflect.set;
  const canonical = config.canonical && toolkit.installResourceCatalogue(global, config);
  const records = new WeakMap();
  let execution;
  const initializedModuleMeta = new WeakSet();
  let windowView, documentView, locationView, activeBase, refreshing = false;

  function string(value) {
    if (typeof value === 'symbol') throw new TypeError('Cannot convert a Symbol to a string');
    return String(value);
  }
  function logicalLocation() { return space.fromPhysical(location.href).href; }
  // Read the selected URL without resolving it against a newer base.
  const browserURL = url => url.startsWith(config.scope) ? space.fromPhysical(url).href : url;
  const responseURL = url => space.fromResponse(url).href;
  function exposeURL(Type, name, read = browserURL) {
    const descriptor = Object.getOwnPropertyDescriptor(Type.prototype, name);
    Object.defineProperty(Type.prototype, name, { ...descriptor, get() {
      const url = descriptor.get.call(this);
      return url ? read(url) : url;
    } });
    return descriptor.get;
  }
  const nativeBase = exposeURL(Node, 'baseURI');
  exposeURL(global.HTMLImageElement, 'currentSrc');
  exposeURL(global.HTMLMediaElement, 'currentSrc');
  if (config.appTransport) toolkit.installAppCookies(global, config.scope, logicalLocation);
  function logicalBase() {
    syncBases();
    return space.fromPhysical(nativeBase.call(document)).href;
  }
  function wrap(value) {
    if (value === global) return windowView;
    if (value === document) return documentView;
    if (value === location) return locationView;
    return value;
  }
  // Preserve Window and Document identity. Only Location needs a view.
  function value(value) { return value === location ? locationView : value; }
  function unwrap(value) {
    if (value === windowView) return global;
    if (value === documentView) return document;
    if (value === locationView) return location;
    return value;
  }
  function resolve(raw, base) {
    try { return new NativeURL(raw, base).href; }
    catch { return raw; }
  }
  function physicalReference(raw, base) {
    try { return space.toReference(raw, base); }
    catch { return raw; }
  }

  const locationFields = ['href', 'origin', 'protocol', 'host', 'hostname', 'port', 'pathname', 'search', 'hash'];
  locationView = Object.create(Location.prototype);
  for (const field of locationFields) {
    Object.defineProperty(locationView, field, {
      enumerable: true,
      get() { return space.fromPhysical(location.href)[field]; },
      ...(field === 'origin' ? {} : { set(value) {
        if (field === 'href') return nativeAssign.call(location, space.toPhysical(string(value), logicalBase()));
        if (field === 'hash') { location.hash = value; return; }
        const url = space.fromPhysical(location.href);
        url[field] = value;
        nativeAssign.call(location, space.toPhysical(url.href, logicalLocation()));
      } }),
    });
  }
  for (const [name, native] of [['assign', nativeAssign], ['replace', nativeReplace]]) {
    Object.defineProperty(locationView, name, { enumerable: true, value: function (...args) {
      if (this !== locationView && this !== location) throw new TypeError('Illegal invocation');
      if (args.length) args[0] = space.toPhysical(string(args[0]), logicalBase());
      return Reflect.apply(native, location, args);
    } });
  }
  Object.defineProperties(locationView, {
    reload: { value: function (...args) {
      if (this !== locationView && this !== location) throw new TypeError('Illegal invocation');
      return Reflect.apply(nativeReload, location, args);
    } },
    toString: { value() { return logicalLocation(); } },
    valueOf: { value() { return locationView; } },
  });

  function facade(target, special) {
    return new Proxy(target, {
      get(object, key) {
        if (Object.prototype.hasOwnProperty.call(special, key)) return special[key]();
        return value(Reflect.get(object, key, object));
      },
      set(object, key, value, receiver) {
        receiver = unwrap(receiver);
        if (key === 'location' && receiver === object) { locationView.href = value; return true; }
        return nativeReflectSet(object, key, value, receiver);
      },
    });
  }
  documentView = facade(document, {
    location: () => locationView,
  });
  windowView = facade(global, { location: () => locationView });
  for (const name of ['URL', 'documentURI']) {
    const descriptor = Object.getOwnPropertyDescriptor(global.Document.prototype, name);
    Object.defineProperty(global.Document.prototype, name, { ...descriptor, get() {
      const original = descriptor.get.call(this);
      return this === document ? logicalLocation() : original;
    } });
  }
  // Preserve native key conversion, getter order, failure order and receiver.
  Reflect.set = new Proxy(nativeReflectSet, { apply(target, receiver, args) {
    if (args[0] === global || args[0] === document) args[0] = wrap(args[0]);
    return Reflect.apply(target, receiver, args);
  } });
  Object.assign = new Proxy(Object.assign, { apply(target, receiver, args) {
    for (let i = 0; i < args.length; i++) {
      if (args[i] === global || args[i] === document) args[i] = wrap(args[i]);
    }
    return unwrap(Reflect.apply(target, receiver, args));
  } });
  for (const name of ['values', 'entries']) Object[name] = new Proxy(Object[name], { apply(target, receiver, args) {
    if (args[0] === global || args[0] === document) args[0] = wrap(args[0]);
    return Reflect.apply(target, receiver, args);
  } });

  // Keep the receiver across optional chains without wrapping application objects.
  class Reference {
    constructor(raw, receiver) { this.raw = raw; this.receiver = receiver; }
    get optional() { return this.raw === null || this.raw === undefined ? undefined : this; }
    get value() { return value(this.raw); }
    get(key) {
      const receiver = value(this.raw);
      return new Reference(wrap(receiver)[key], receiver);
    }
    read(getter) {
      const receiver = value(this.raw);
      return new Reference(getter(receiver), receiver);
    }
    call(args) { return new Reference(runtime.invoke(this.raw, this.receiver, args)); }
    delete(key, strict) {
      const target = wrap(value(this.raw));
      if (target === null || target === undefined) throw new TypeError('Cannot delete a property of null or undefined');
      const deleted = Reflect.deleteProperty(Object(target), key);
      if (!deleted && strict) throw new TypeError('Cannot delete a non-configurable property');
      return deleted;
    }
  }
  function ref(raw, receiver) { return new Reference(raw, receiver); }
  function bindReference(reference) {
    if (reference === undefined || reference === null) return undefined;
    if (typeof reference.raw !== 'function') return reference.raw;
    return (...args) => reference.call(args).value;
  }

  for (const name of ['pushState', 'replaceState']) {
    const native = History.prototype[name];
    History.prototype[name] = function (...args) {
      nativeHistoryState.call(this); // Check the receiver before converting arguments.
      if (args.length >= 2) args[1] = string(args[1]);
      if (args.length >= 3 && args[2] != null) {
        args[2] = string(args[2]);
        if (args[2] !== '') args[2] = space.toPhysical(args[2], logicalBase());
      }
      const result = Reflect.apply(native, this, args);
      refreshNavigation();
      return result;
    };
  }
  global.addEventListener('popstate', refreshNavigation);
  global.addEventListener('hashchange', refreshNavigation);

  function installRequests(global, base, direct = false) {
    const { Request: NativeRequest, Response, XMLHttpRequest } = global;
    function requestURL(input) {
      const raw = string(input);
      return direct ? space.appTransport(new NativeURL(raw, base())).href : space.toPhysical(raw, base());
    }
    function requestInput(input) {
      if (input && typeof input === 'object') {
        try { nativeRequestURL.call(input); return input; } catch {}
      }
      return requestURL(input);
    }
    const RequestView = new Proxy(NativeRequest, { construct(target, args, newTarget) {
      if (args.length) args[0] = requestInput(args[0]);
      return Reflect.construct(target, args, newTarget);
    } });
    global.Request = RequestView;
    Object.defineProperty(NativeRequest.prototype, 'constructor', { ...Object.getOwnPropertyDescriptor(NativeRequest.prototype, 'constructor'), value: RequestView });
    const nativeRequestURL = exposeURL(NativeRequest, 'url', direct ? responseURL : browserURL);
    exposeURL(Response, 'url', responseURL);
    global.fetch = new Proxy(global.fetch, { apply(target, receiver, args) {
      receiver = unwrap(receiver);
      // Do not resolve another window's request against this document.
      if ((receiver != null && receiver !== global) || !args.length) return Reflect.apply(target, receiver, args);
      try {
        args[0] = requestInput(args[0]);
      } catch (error) { return global.Promise.reject(error); }
      return Reflect.apply(target, receiver, args);
    } });
    const nativeOpen = XMLHttpRequest.prototype.open;
    const nativeResponseURL = exposeURL(XMLHttpRequest, 'responseURL', responseURL);
    XMLHttpRequest.prototype.open = function (...args) {
      nativeResponseURL.call(this);
      if (args.length >= 2) {
        args[0] = string(args[0]);
        args[1] = requestURL(args[1]);
      }
      return Reflect.apply(nativeOpen, this, args);
    };
  }
  const bridgeFetch = global.fetch.bind(global);
  installRequests(global, logicalBase);

  // Only directly owned, unsandboxed inline frames inherit the application base.
  const frameProto = global.HTMLIFrameElement.prototype;
  const frameDocument = Object.getOwnPropertyDescriptor(frameProto, 'contentDocument');
  const frameWindow = Object.getOwnPropertyDescriptor(frameProto, 'contentWindow');
  const preparedFrames = new WeakSet();
  function inlineWindow(element) {
    const doc = frameDocument.get.call(element);
    if (!doc || nativeHas.call(element, 'sandbox') || !['about:blank', 'about:srcdoc'].includes(doc.URL)) return;
    const child = frameWindow.get.call(element);
    if (!child || preparedFrames.has(doc)) return child;
    preparedFrames.add(doc);
    const base = exposeURL(child.Node, 'baseURI');
    for (const Type of [child.HTMLAnchorElement, child.HTMLAreaElement]) {
      exposeURL(Type, 'href');
      exposeLinkFields(Type);
    }
    exposeURL(child.HTMLImageElement, 'currentSrc');
    // Uncontrolled blank frames need the application transport for cookie routing.
    installRequests(child, () => space.fromPhysical(base.call(doc)).href,
      config.appTransport && !child.navigator.serviceWorker?.controller);
    return child;
  }
  for (const [key, descriptor] of [['contentDocument', frameDocument], ['contentWindow', frameWindow]]) {
    Object.defineProperty(frameProto, key, { ...descriptor, get() {
      const value = descriptor.get.call(this);
      if (value) inlineWindow(this);
      return value;
    } });
  }
  document.addEventListener('load', e => {
    if (e.target instanceof global.HTMLIFrameElement) inlineWindow(e.target);
  }, true);
  const serviceWorkers = global.navigator.serviceWorker;
  serviceWorkers?.addEventListener('message', e => {
    if (e.source !== serviceWorkers.controller || e.data?.type !== 'PT_FRAME_CLIENTS' || !e.ports[0]) return;
    // Send from the child so the client ID matches its resource requests.
    const ids = [];
    for (const element of nativeQuery('iframe')) {
      const controller = inlineWindow(element)?.navigator.serviceWorker?.controller;
      if (!controller) continue;
      ids.push(new Promise(resolve => {
        const channel = new MessageChannel();
        channel.port1.onmessage = event => { channel.port1.close(); resolve(event.data); };
        controller.postMessage({ type: 'PT_FRAME_ID' }, [channel.port2]);
      }));
    }
    Promise.all(ids).then(values => e.ports[0].postMessage(values));
  });

  const openWindow = global.open;
  global.open = new Proxy(openWindow, { apply(target, receiver, args) {
    receiver = unwrap(receiver);
    if (receiver != null && receiver !== global) return Reflect.apply(target, receiver, args);
    if (args.length && args[0] != null && args[0] !== '') args[0] = space.toPhysical(string(args[0]), logicalBase());
    return Reflect.apply(target, receiver, args);
  } });

  if (global.Worker || global.SharedWorker) {
    // Blob workers skip the SW. Record ownership even if the blob URL is revoked.
    const blobs = new Set();
    const released = new FinalizationRegistry(entry => blobs.delete(entry));
    serviceWorkers?.addEventListener('message', e => {
      if (e.source === serviceWorkers.controller && e.data?.type === 'PT_BLOB_WORKERS') {
        e.ports[0]?.postMessage(Array.from(blobs, entry => entry.url));
      }
    });
    function construct(target, args, newTarget) {
      if (!args.length || global.trustedTypes?.isScriptURL(args[0])) return Reflect.construct(target, args, newTarget);
      const input = string(args[0]);
      let url;
      try { url = new NativeURL(input, logicalBase()); }
      catch { args[0] = input; return Reflect.construct(target, args, newTarget); }
      args[0] = url.protocol === 'data:' ? toolkit.rewriteDataWorker(url, space) :
        url.protocol === 'http:' || url.protocol === 'https:' ? space.toPhysical(url.href) : input;
      const worker = Reflect.construct(target, args, newTarget);
      if (url.protocol === 'blob:') {
        const entry = { url: url.href.split('#', 1)[0] };
        blobs.add(entry);
        released.register(worker, entry);
      }
      return worker;
    }
    for (const key of ['Worker', 'SharedWorker']) {
      if (!global[key]) continue;
      const view = global[key] = new Proxy(global[key], { construct });
      Object.defineProperty(view.prototype, 'constructor', { ...Object.getOwnPropertyDescriptor(view.prototype, 'constructor'), value: view });
    }
  }

  if (global.WebSocket) {
    const NativeWebSocket = global.WebSocket;
    const socketURL = Object.getOwnPropertyDescriptor(NativeWebSocket.prototype, 'url');
    function mapSocket(value, outgoing) {
      const url = new NativeURL(value, logicalBase());
      if (!['ws:', 'wss:', 'http:', 'https:'].includes(url.protocol)) return url.href;
      const secure = url.protocol === 'wss:' || url.protocol === 'https:';
      url.protocol = secure ? 'https:' : 'http:';
      const mapped = outgoing ? (config.appTransport ? space.appTransport(url) : new NativeURL(space.toPhysical(url.href, logicalBase())))
        : space.fromResponse(url.href);
      mapped.protocol = secure ? 'wss:' : 'ws:';
      return mapped.href;
    }
    const WebSocketView = new Proxy(NativeWebSocket, { construct(target, args, newTarget) {
      if (args.length) args[0] = mapSocket(string(args[0]), true);
      return Reflect.construct(target, args, newTarget);
    } });
    global.WebSocket = config.bridge ? bridgeWebSocket({
      endpoint: config.bridge, base: logicalBase, request: bridgeFetch, native: WebSocketView,
      scope: config.appTransport ? new NativeURL(config.scope).pathname : null
    }) : WebSocketView;
    Object.defineProperty(NativeWebSocket.prototype, 'constructor', { ...Object.getOwnPropertyDescriptor(NativeWebSocket.prototype, 'constructor'), value: global.WebSocket });
    Object.defineProperty(NativeWebSocket.prototype, 'url', { ...socketURL, get() { return mapSocket(socketURL.get.call(this), false); } });
  }

  // Keep author text separate from browser-facing attributes.
  const rules = {
    a: { href: 'href' }, area: { href: 'href' }, base: { href: 'href' },
    form: { action: 'action' }, button: { formaction: 'formAction' },
    input: { src: 'src', formaction: 'formAction' }, img: { src: 'src' },
    script: { src: 'src' }, link: { href: 'href' }, iframe: { src: 'src' },
    source: { src: 'src' }, audio: { src: 'src' }, video: { src: 'src', poster: 'poster' },
    object: { data: 'data' }, embed: { src: 'src' }, track: { src: 'src' },
  };
  const navigationTags = new Set(['a', 'area', 'form', 'button', 'input']);
  const selector = Object.keys(rules).join(',');
  function subject(element, attribute) {
    return element instanceof Element && !nativeHas.call(element, 'data-pt-internal') && element.namespaceURI === 'http://www.w3.org/1999/xhtml' &&
      rules[element.localName]?.[attribute];
  }
  function styleAttribute(element, name) {
    if (!config.styleClient || name.toLowerCase() !== 'style') return false;
    const ns = element.namespaceURI;
    return ns === 'http://www.w3.org/1999/xhtml' ? name === 'style' || element.ownerDocument.contentType === 'text/html'
      : name === 'style' && (ns === 'http://www.w3.org/2000/svg' || ns === 'http://www.w3.org/1998/Math/MathML');
  }
  function attributeBase(element, attribute, raw, base) {
    return element.localName === 'base' || (['action', 'formaction'].includes(attribute) && raw === '') ? logicalLocation() : base;
  }
  function attributePhysical(element, attribute, raw, base) {
    if (['src', 'poster', 'data'].includes(attribute) && raw.trim() === '') return raw;
    if (toolkit.usesLogicalScriptURL(element.localName, name => nativeGet.call(element, name))) return resolve(raw, base);
    return physicalReference(raw, attributeBase(element, attribute, raw, base));
  }
  function record(element, attribute) {
    let attributes = records.get(element);
    if (!attributes) {
      attributes = new Map(); records.set(element, attributes);
      const metadata = nativeGet.call(element, 'data-pt-urls');
      if (metadata !== null) {
        let values;
        try { values = JSON.parse(metadata); } catch { values = {}; }
        for (const [name, raw] of Object.entries(values)) {
          attributes.set(name, { raw, physical: nativeGet.call(element, name), ready: true });
        }
        nativeRemove.call(element, 'data-pt-urls');
      }
    }
    const actual = nativeGet.call(element, attribute);
    let value = attributes.get(attribute);
    if (!value || value.physical !== actual) {
      value = { raw: actual, physical: actual, ready: false };
      attributes.set(attribute, value);
    }
    return value;
  }
  function write(element, attribute, value, url) {
    value.physical = url;
    if (nativeGet.call(element, attribute) !== url) {
      if (url === null) nativeRemove.call(element, attribute);
      else nativeSet.call(element, attribute, url);
    }
    value.ready = true;
  }
  function prepare(element, attribute, base, loading = true) {
    const value = record(element, attribute);
    if (value.raw !== null) {
      const url = attributePhysical(element, attribute, value.raw, base);
      if (loading && (element.localName === 'script' || element.localName === 'link')) canonical?.prepareModule(url, element);
      write(element, attribute, value, url);
    }
    return value;
  }
  function syncBases() {
    const first = nativeQuery('base[href]')[0] || null;
    if (first) {
      const value = record(first, 'href');
      if (!value.ready || first !== activeBase) prepare(first, 'href', logicalLocation());
    }
    activeBase = first;
  }
  function refreshNavigation() {
    if (refreshing) return;
    refreshing = true;
    try {
      const base = logicalBase();
      for (const element of nativeQuery(selector)) {
        if (!navigationTags.has(element.localName)) continue;
        for (const attribute of Object.keys(rules[element.localName])) {
          if (attribute !== 'src' && subject(element, attribute)) prepare(element, attribute, base);
        }
      }
    } finally { refreshing = false; }
  }
  function setRaw(element, attribute, raw) {
    canonical?.note(element);
    const value = record(element, attribute);
    value.raw = raw;
    const base = element.localName === 'base' ? logicalLocation() : logicalBase();
    if (raw === null) write(element, attribute, value, null);
    else prepare(element, attribute, base, element.isConnected && (element.localName === 'link' || value.physical === null));
    canonical?.note(element);
    if (element.localName === 'base') refreshNavigation();
  }

  for (const [tag, attributes] of Object.entries(rules)) {
    const prototype = Object.getPrototypeOf(document.createElement(tag));
    for (const [attribute, property] of Object.entries(attributes)) {
      let owner = prototype;
      while (owner && !Object.getOwnPropertyDescriptor(owner, property)) owner = Object.getPrototypeOf(owner);
      const descriptor = owner && Object.getOwnPropertyDescriptor(owner, property);
      if (!descriptor?.get || !descriptor.set) continue;
      Object.defineProperty(prototype, property, { ...descriptor,
        get() {
          const native = descriptor.get.call(this);
          if (!subject(this, attribute)) return native;
          const value = record(this, attribute);
          if (value.raw === null) return native ? space.fromPhysical(native).href : native;
          return resolve(value.raw, attributeBase(this, attribute, value.raw, logicalBase()));
        },
        set(value) {
          descriptor.get.call(this); // Native receiver check.
          if (!subject(this, attribute)) return descriptor.set.call(this, value);
          setRaw(this, attribute, string(value));
        },
      });
    }
  }
  Element.prototype.getAttribute = function (...args) {
    if (!args.length) return Reflect.apply(nativeGet, this, args);
    nativeHas.call(this, '');
    const name = string(args[0]);
    if (styleAttribute(this, name)) {
      const actual = nativeGet.call(this, name);
      if (actual == null) return null;
      if (actual.startsWith(toolkit.styleAttributePrefix)) {
        const value = record(this, 'style');
        if (value.ready) return value.raw;
      }
      return readCSS(actual); // CSSOM serialization invalidates original spacing and quotes.
    }
    if (subject(this, name.toLowerCase()) || execution?.isHandler(this, name)) return record(this, name.toLowerCase()).raw;
    return nativeGet.call(this, name);
  };
  Element.prototype.setAttribute = function (...args) {
    if (args.length < 2) return Reflect.apply(nativeSet, this, args);
    nativeHas.call(this, '');
    const name = string(args[0]);
    if (canonical && name.toLowerCase() === 'integrity') {
      canonical.note(this);
      nativeSet.call(this, name, args[1]);
      canonical.note(this); return;
    }
    if (styleAttribute(this, name)) {
      const raw = string(args[1]), css = writeCSS(raw);
      if (css === raw && !raw.startsWith(toolkit.styleAttributePrefix)) return nativeSet.call(this, name, raw);
      const value = record(this, 'style');
      value.raw = raw; value.physical = css === raw ? raw : toolkit.styleAttributePrefix + css; value.ready = true;
      return nativeSet.call(this, name, value.physical);
    }
    if (execution?.isHandler(this, name)) return execution.setHandler(this, name.toLowerCase(), args[1]);
    if (subject(this, name.toLowerCase())) return setRaw(this, name.toLowerCase(), string(args[1]));
    return nativeSet.call(this, name, args[1]);
  };
  Element.prototype.removeAttribute = function (...args) {
    if (!args.length) return Reflect.apply(nativeRemove, this, args);
    const name = string(args[0]);
    if (name.toLowerCase() === 'integrity') canonical?.note(this);
    if (subject(this, name.toLowerCase())) return setRaw(this, name.toLowerCase(), null);
    return nativeRemove.call(this, name);
  };

  function exposeLinkFields(Type) {
    const { get: href, set: setHref } = Object.getOwnPropertyDescriptor(Type.prototype, 'href');
    for (const field of locationFields.filter(field => field !== 'href')) {
      const descriptor = Object.getOwnPropertyDescriptor(Type.prototype, field);
      if (!descriptor?.get) continue;
      Object.defineProperty(Type.prototype, field, { ...descriptor,
        get() { const native = descriptor.get.call(this); try { return new NativeURL(href.call(this))[field]; } catch { return native; } },
        ...(descriptor.set ? { set(value) { descriptor.get.call(this); const url = new NativeURL(href.call(this)); url[field] = value; setHref.call(this, url.href); } } : {}),
      });
    }
    const native = Type.prototype.toString;
    if (native) Type.prototype.toString = function () { native.call(this); return href.call(this); };
  }
  for (const Type of [HTMLAnchorElement, HTMLAreaElement]) exposeLinkFields(Type);
  if (config.styleClient) toolkit.installCSSOM(global, readCSS, writeCSS);
  if (config.styleClient && global.CSSImportRule && global.StyleSheet) {
    const proto = global.CSSImportRule.prototype;
    const href = Object.getOwnPropertyDescriptor(proto, 'href');
    const cssText = Object.getOwnPropertyDescriptor(proto, 'cssText') || Object.getOwnPropertyDescriptor(global.CSSRule.prototype, 'cssText');
    Object.defineProperty(proto, 'href', { ...href, get() {
      const raw = href.get.call(this);
      return toolkit.readRelativeImport(raw, config.styleClient)?.clean ?? raw;
    } });
    Object.defineProperty(proto, 'cssText', { ...cssText, get() {
      const text = cssText.get.call(this), raw = href.get.call(this);
      const reference = toolkit.readRelativeImport(raw, config.styleClient);
      return reference ? text.replace(raw.slice(reference.clean.length), '') : text;
    } });
    const sheet = Object.getOwnPropertyDescriptor(global.StyleSheet.prototype, 'href');
    Object.defineProperty(global.StyleSheet.prototype, 'href', { ...sheet, get() {
      const raw = sheet.get.call(this);
      return raw ? space.fromPhysical(space.resolveRelativeImport(raw, config.styleClient) || raw).href : raw;
    } });
  }
  // Only skip parsing fragments known to contain no rewrite targets.
  const plainFragment = value => typeof value === 'string' &&
    (!value.includes('<') || !/script|style|src|href|action|poster|data|on[a-z]/i.test(value));
  const innerHTML = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML');
  Object.defineProperty(Element.prototype, 'innerHTML', { ...innerHTML, set(value) {
    if (plainFragment(value)) {
      innerHTML.set.call(this, value);
      if (activeBase && !activeBase.isConnected) refreshNavigation();
      return;
    }
    innerHTML.get.call(this);
    const html = toolkit.rewriteHTML(string(value), { url: logicalBase(), scope: config.scope,
      runtimeModuleURL: config.runtimeModuleURL, styleClient: config.styleClient, onCanonical: canonical?.add, bootstrap: '', fragment: true });
    innerHTML.set.call(this, html);
    refreshNavigation();
  } });
  const insertHTML = Element.prototype.insertAdjacentHTML;
  Element.prototype.insertAdjacentHTML = function (...args) {
    if (plainFragment(args[1])) return Reflect.apply(insertHTML, this, args);
    if (args.length >= 2) {
      args[0] = string(args[0]);
      args[1] = toolkit.rewriteHTML(string(args[1]), { url: logicalBase(), scope: config.scope,
        runtimeModuleURL: config.runtimeModuleURL, styleClient: config.styleClient, onCanonical: canonical?.add, bootstrap: '', fragment: true });
    }
    const result = Reflect.apply(insertHTML, this, args);
    refreshNavigation(); return result;
  };
  function prepareForm(form, submitter) {
    const base = logicalBase();
    if (form && subject(form, 'action')) prepare(form, 'action', base);
    if (submitter && subject(submitter, 'formaction')) prepare(submitter, 'formaction', base);
  }
  document.addEventListener('submit', event => prepareForm(event.target, event.submitter), true);
  for (const type of ['click', 'auxclick']) document.addEventListener(type, event => {
    const element = event.composedPath().find(node => node instanceof Element &&
      ['a', 'area', 'button', 'input'].includes(node.localName));
    if (!element) return;
    if (subject(element, 'href')) prepare(element, 'href', logicalBase());
    prepareForm(element.form, element);
  }, true);
  const submit = HTMLFormElement.prototype.submit;
  HTMLFormElement.prototype.submit = function (...args) {
    prepareForm(this);
    return Reflect.apply(submit, this, args);
  };
  // Capture the parser base before a stylesheet can delay execution.
  const scriptBases = new WeakMap();
  // Restart only skipped empty scripts, preserving the original base.
  const pendingScripts = new Map();
  function finishScripts() {
    for (const [node, src] of pendingScripts) {
      if (!node.nextSibling && document.readyState === 'loading' && node.isConnected) continue;
      pendingScripts.delete(node);
      if (!node.isConnected || !node.async || nativeHas.call(node, 'async') || nativeGet.call(node, 'src') !== src) continue;
      node.async = false;
      nativeRemove.call(node, 'src');
      nativeSet.call(node, 'src', src);
    }
  }
  document.addEventListener('readystatechange', finishScripts, { once: true });
  const observer = new MutationObserver(mutations => {
    for (const { target, addedNodes } of mutations) {
      for (const node of addedNodes) {
        if (node.localName !== 'script' && node.localName !== 'link') continue;
        const name = nativeGet.call(node, 'data-pt-pending');
        if ((name === 'src' || name === 'href') && subject(node, name)) {
          nativeRemove.call(node, 'data-pt-pending');
          const value = prepare(node, name, logicalBase());
          if (name === 'src' && value.physical && !node.async) pendingScripts.set(node, value.physical);
          canonical?.note(node);
        }
      }
      if (target.localName !== 'script' || !addedNodes.length) continue;
      const pending = nativeGet.call(target, 'data-pt-pending');
      if (pending === 'text' || (config.styleClient && pending === config.styleClient)) {
        nativeRemove.call(target, 'data-pt-pending');
        execution.prepareScript(target, true);
      } else if (nativeHas.call(target, 'data-pt-compiled') && !scriptBases.has(target)) scriptBases.set(target, logicalBase());
    }
    finishScripts();
    if (mutations.some(mutation => mutation.type === 'childList' || mutation.target.localName === 'base')) refreshNavigation();
  });
  observer.observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['href'] });

  const toPrimitive = Symbol.toPrimitive;
  const runtime = { window: global, document, wrap, value, ref, bindReference, logicalBase,
    forScript() { return { __proto__: runtime, base: scriptBases.get(document.currentScript) ?? logicalBase() }; },
    importURL(input, base, fetchOptions) {
      // Convert after options evaluation so errors reject the import promise.
      return { [toPrimitive]() {
        const name = space.moduleSpecifier(string(input), base);
        if (fetchOptions !== null) canonical?.prepareModule(name, null, fetchOptions);
        return name;
      } };
    },
    moduleMeta(meta, url) {
      if (initializedModuleMeta.has(meta)) return meta;
      const base = url ?? space.fromPhysical(meta.url).href;
      const nativeResolve = meta.resolve;
      meta.url = base;
      if (typeof nativeResolve === 'function') {
        meta.resolve = { resolve(specifier) {
          return nativeResolve(space.moduleSpecifier(string(specifier), base));
        } }.resolve;
      }
      initializedModuleMeta.add(meta);
      return meta;
    },
  };
  Object.defineProperty(runtime, 'location', { get: () => locationView, set: value => { locationView.href = value; } });
  runtime.locationInput = input => space.toPhysical(string(input), logicalBase());
  Object.defineProperty(global, '__proxyToolkitRuntime', { value: runtime, configurable: false });
  execution = toolkit.installExecution({ global, runtime, config, logicalBase, record, noteResource(element) {
      if (element instanceof Element && !element.isConnected) {
        const name = element.localName === 'script' ? 'src' : element.localName === 'link' ? 'href' : null;
        if (name && subject(element, name)) prepare(element, name, logicalBase());
      }
      canonical?.note(element);
    },
    nativeGet, nativeSet, nativeHas, nativeBase, nativeInnerHTML: innerHTML });
  refreshNavigation();
})(globalThis);
