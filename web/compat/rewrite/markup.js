import { parse, parseFragment, Parser } from 'parse5';
import postcss from 'postcss';
import valueParser from 'postcss-value-parser';
import { createAddressSpace, readStyleResource, resourceParameter } from '../address.ts';
import { hasScriptPolicy, hasBasePolicy, restrictsAppBase, moduleMapInfo, moduleMapPolicy, mixedIntegrityError, integrityAliases, companionText } from '../import-integrity.js';
import { rewriteJavaScript, rewriteHandler } from './javascript.js';
import { htmlDecoder } from './encoding.js';

const HTML_NAMESPACE = 'http://www.w3.org/1999/xhtml';
const ORIGINAL_URLS = 'data-pt-urls';
// CSSOM writes discard leading comments, invalidating the original spelling.
export const styleAttributePrefix = '/*pt-style*/';
export const urlAttributes = {
  a: { href: 'href' }, area: { href: 'href' }, base: { href: 'href' },
  form: { action: 'action' }, button: { formaction: 'formAction' },
  input: { src: 'src', formaction: 'formAction' }, img: { src: 'src', srcset: 'srcset' },
  script: { src: 'src' }, link: { href: 'href', imagesrcset: 'imageSrcset' }, iframe: { src: 'src' },
  source: { src: 'src', srcset: 'srcset' }, audio: { src: 'src' }, video: { src: 'src', poster: 'poster' },
  object: { data: 'data' }, embed: { src: 'src' }, track: { src: 'src' },
};

// Only trailing commas separate bare URLs. Leave descriptors and selection to the browser.
export function rewriteSrcset(value, base, address) {
  let i = 0, last = 0, result = '';
  const space = /[\t\n\f\r ]/;
  while (i < value.length) {
    while (i < value.length && (space.test(value[i]) || value[i] === ',')) i++;
    const start = i;
    while (i < value.length && !space.test(value[i])) i++;
    let end = i;
    while (end > start && value[end - 1] === ',') end--;
    if (start === end) break;
    const raw = value.slice(start, end);
    try {
      const url = address.toReference(raw, base);
      if (url !== raw) {
        result += value.slice(last, start) + url;
        last = end;
      }
    } catch {}
    if (end < i) continue;
    let parens = false;
    while (i < value.length) {
      const c = value[i++];
      if (c === '(') parens = true;
      else if (c === ')') parens = false;
      else if (c === ',' && !parens) break;
    }
  }
  return result + value.slice(last);
}

function physicalURL(value, base, address) {
  const logical = new URL(value, base).href;
  const physical = address.toPhysical(value, base);
  return physical === logical ? value : physical;
}

function decodeCSS(value) {
  return value.replace(/\\(?:([\da-fA-F]{1,6})(?:\r\n|[\t\n\r\f ])?|(\r\n|[\n\r\f])|(.))/g,
    (_, hex, newline, character) => {
      if (newline) return '';
      if (!hex) return character;
      const code = parseInt(hex, 16);
      return String.fromCodePoint(!code || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) ? 0xfffd : code);
    });
}

function cssString(value, quote) {
  return value.replace(/[\x00-\x1f\x7f"'\\]/g, char => {
    if (char === '\0') return '\ufffd';
    if (char === quote || char === '\\') return '\\' + char;
    if (char === '"' || char === "'") return char;
    return '\\' + char.charCodeAt(0).toString(16) + ' ';
  });
}

function mapCSSURLs(value, map, importRule = false) {
  const parsed = valueParser(value);
  let changed = false;
  const rewrite = node => {
    if (!['string', 'word'].includes(node.type) || !node.value) return;
    const original = decodeCSS(node.value);
    if (original.startsWith('#')) return; // Fragment-only URLs refer to the current document.
    let mapped;
    try { mapped = map(original); } catch { return; }
    if (mapped === original) return;
    changed = true;
    if (node.type === 'word' && !/[\x00-\x20\x7f<"'()\\]/.test(mapped)) node.value = mapped;
    else { node.type = 'string'; node.quote ||= '"'; node.value = cssString(mapped, node.quote); }
  };
  const rewriteURL = node => {
    if (node.type !== 'function' || decodeCSS(node.value).toLowerCase() !== 'url') return;
    const values = node.nodes.filter(child => child.type !== 'space' && child.type !== 'comment');
    if (values.length === 1) rewrite(values[0]);
    return false;
  };
  if (importRule) {
    const first = parsed.nodes.find(node => node.type !== 'space' && node.type !== 'comment');
    if (first?.type === 'string') rewrite(first);
    else if (first) rewriteURL(first);
  } else parsed.walk(rewriteURL);
  return changed ? parsed.toString() : value;
}

export function readCSSValue(value, address, clientId) {
  if (!value.includes(resourceParameter)) return value;
  return mapCSSURLs(value, input => {
    const marked = readStyleResource(input, clientId);
    if (!marked) return input;
    // Computed URLs are absolute. Declarations retain the original references.
    if (!/^https?:\/\//i.test(input)) return marked.clean;
    const resolved = address.resolveStyleResource(input, clientId);
    return resolved ? address.fromPhysical(resolved).href : marked.clean;
  });
}

export function writeCSSValue(value, address, clientId) {
  if (!/url|\\/i.test(value)) return value;
  return mapCSSURLs(value, input => address.styleResourceReference(input, null, clientId));
}

export function rewriteCSS(source, options) {
  const address = createAddressSpace(options.scope);
  const root = postcss.parse(source, { from: undefined });
  const external = raw => physicalURL(raw, options.url, address);
  root.walkDecls(declaration => {
    declaration.value = mapCSSURLs(declaration.value, options.inline
      ? raw => address.styleResourceReference(raw, options.url, options.styleClient) : external);
  });
  root.walkAtRules(rule => {
    if (decodeCSS(rule.name).toLowerCase() === 'import') {
      rule.params = mapCSSURLs(rule.params, options.inline
        ? raw => address.styleImportReference(raw, options.url, options.styleClient) : external, true);
    }
  });
  return root.toString();
}

function escapeAttribute(value) {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

// Modules and crossorigin classic scripts both arrive as CORS script requests.
export function usesLogicalScriptURL(tag, attr) {
  if (tag === 'script') return attr('type')?.trim().toLowerCase() === 'module' || attr('crossorigin') != null;
  if (tag !== 'link') return false;
  const rel = attr('rel')?.toLowerCase().split(/\s+/);
  return rel?.includes('modulepreload') || (rel?.includes('preload') && attr('as')?.toLowerCase() === 'script' && attr('crossorigin') != null);
}

export function scriptKind(node) {
  const typeAttribute = node.attrs.find(attribute => attribute.name === 'type');
  const language = node.attrs.find(attribute => attribute.name === 'language')?.value.trim();
  const type = (typeAttribute ? typeAttribute.value : language ? `text/${language}` : '').trim().toLowerCase();
  if (type === 'module') return 'module';
  if (!type || /^(?:text|application)\/(?:x-)?(?:java|ecma)script$/.test(type) ||
    /^text\/(?:javascript1\.[0-5]|jscript|livescript)$/.test(type)) return 'script';
  return null;
}

export const handlerScopes = ['__ptHandlerElement', '__ptHandlerForm', '__ptHandlerDocument'];
const globalHandlers = new Set(`abort animationend animationiteration animationstart auxclick beforeinput beforematch beforetoggle
beforexrselect blur cancel canplay canplaythrough change click close command contentvisibilityautostatechange contextlost
contextmenu contextrestored copy cuechange cut dblclick drag dragend dragenter dragleave dragover dragstart drop durationchange
emptied ended error focus formdata gotpointercapture input invalid keydown keypress keyup load loadeddata loadedmetadata loadstart
lostpointercapture mousedown mouseenter mouseleave mousemove mouseout mouseover mouseup mousewheel paste pause play playing
pointercancel pointerdown pointerenter pointerleave pointermove pointerout pointerover pointerrawupdate pointerup progress ratechange
reset resize scroll scrollend scrollsnapchange scrollsnapchanging securitypolicyviolation seeked seeking select selectionchange
selectstart slotchange stalled submit suspend timeupdate toggle touchcancel touchend touchmove touchstart transitioncancel
transitionend transitionrun transitionstart volumechange waiting webkitanimationend webkitanimationiteration webkitanimationstart
webkittransitionend wheel`.split(/\s+/).map(name => 'on' + name));
const windowHandlers = new Set(`afterprint beforeprint beforeunload hashchange languagechange message messageerror offline online
pagehide pageshow popstate rejectionhandled storage unhandledrejection unload`.split(/\s+/).map(name => 'on' + name));
export function isEventHandler(name, tag) {
  return globalHandlers.has(name) || (tag === 'body' || tag === 'frameset') && windowHandlers.has(name);
}
export function rewriteEventHandler(source, options) {
  try {
    return rewriteHandler(source, { ...options, runtimeIdentifier: '__proxyToolkitRuntime',
      reservedIdentifiers: handlerScopes,
      parameters: options.handlerName === 'onerror' && ['body', 'frameset'].includes(options.tag)
        ? ['event', 'source', 'lineno', 'colno', 'error'] : ['event'],
      handlerTargetExpression: '__proxyToolkitRuntime.handlerTarget([' + handlerScopes.join(',') + '])',
    });
  } catch (error) {
    // Let the browser report invalid syntax. Reject valid scripts we cannot adapt safely.
    if (typeof error.pos === 'number') return source;
    return 'throw new SyntaxError(' + JSON.stringify(error.message) + ');';
  }
}

function originals(node) {
  const value = node.attrs.find(attribute => attribute.name === ORIGINAL_URLS)?.value;
  if (!value) return {};
  try {
    const parsed = JSON.parse(value);
    if (parsed && !Array.isArray(parsed) && typeof parsed === 'object') {
      return Object.fromEntries(Object.entries(parsed).filter(([, entry]) => typeof entry === 'string'));
    }
  } catch {}
  return {};
}

// Stream only prefixes independent of import maps, integrity and policy.
const passive = new Set('main article section header footer nav aside div p span h1 h2 h3 h4 h5 h6 ul ol li pre code b i strong em small'.split(' '));
function passiveTag({ tagName, attrs }) {
  if (tagName === 'meta') return attrs.every(a => a.name === 'charset');
  if (tagName === 'link') return attrs.every(a => a.name === 'rel' || a.name === 'href') &&
    attrs.some(a => a.name === 'rel' && a.value.toLowerCase() === 'icon') &&
    attrs.some(a => a.name === 'href' && /^data:/i.test(a.value));
  return (passive.has(tagName) || ['html', 'head', 'title', 'body', 'br', 'hr'].includes(tagName)) &&
    attrs.every(a => /^(?:id|class|role|dir|lang|aria-[\w-]+)$/.test(a.name));
}

class DocumentParser extends Parser {
  ready = 0;
  buffered = false;
  onStartTag(token) {
    if (!this.buffered && !passiveTag(token)) this.buffered = true;
    super.onStartTag(token);
  }
  onEndTag(token) {
    super.onEndTag(token);
    if (!this.buffered && token.location && passive.has(token.tagName) && this.openElements.current?.tagName === 'body') {
      this.ready = token.location.endOffset;
    }
  }
}

export async function rewriteHTMLResponse(response, options) {
  const decode = htmlDecoder(response.headers.get('content-type'), options.onEncoding);
  if (response.headers.has('content-length') || options.contentSecurityPolicy || options.runtimeModuleIntegrity || !response.body) {
    return rewriteHTML(decode(new Uint8Array(await response.arrayBuffer())), options);
  }
  const parser = new DocumentParser({ sourceCodeLocationInfo: true });
  const reader = response.body.getReader();
  const parts = [];
  let sent = 0, pending = '';
  async function next() {
    for (;;) {
      const { done, value: chunk } = await reader.read();
      const value = decode(chunk, done);
      if (!value && !done) continue;
      parser.tokenizer.write(value, done);
      if (value) parts.push(value);
      if (done) return { done, value: rewriteHTML(parts.join(''), options, parser.document, sent) };
      if (parser.buffered) continue;
      pending += value;
      if (parser.ready > sent) {
        const n = parser.ready - sent, prefix = pending.slice(0, n);
        pending = pending.slice(n);
        sent = parser.ready;
        return { done, value: prefix };
      }
    }
  }
  // Before the first chunk, preserve the original error response and status.
  const first = await next();
  if (first.done) return first.value;
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) { controller.enqueue(encoder.encode(first.value)); },
    async pull(controller) {
      const { done, value } = await next();
      if (value) controller.enqueue(encoder.encode(value));
      if (done) controller.close();
    },
    cancel(reason) { return reader.cancel(reason); },
  });
}

export function rewriteHTML(source, options, document, sent = 0) {
  document ??= (options.fragment ? parseFragment : parse)(source, { sourceCodeLocationInfo: true });
  const address = createAddressSpace(options.scope);
  const nodes = [];
  const visit = node => {
    if (node.tagName && node.namespaceURI === HTML_NAMESPACE) nodes.push(node);
    // Template content acquires its base on insertion.
    for (const child of node.childNodes || []) visit(child);
  };
  visit(document);
  const policies = [options.contentSecurityPolicy || '', ...nodes.filter(node => node.tagName === 'meta' &&
    node.attrs.find(attribute => attribute.name === 'http-equiv')?.value.trim().toLowerCase() === 'content-security-policy')
    .map(node => node.attrs.find(attribute => attribute.name === 'content')?.value || '')];
  const ownImportMap = nodes.some(node => node.tagName === 'script' && node.attrs.some(
    attribute => attribute.name === 'type' && attribute.value.toLowerCase() === 'importmap'));
  const scriptPolicy = policies.some(hasScriptPolicy);
  const basePolicy = policies.some(hasBasePolicy);
  if (basePolicy && nodes.some(node => node.tagName === 'base' && node.attrs.some(attribute => attribute.name === 'href'))) {
    throw new SyntaxError('Root compatibility does not support base elements constrained by CSP base-uri');
  }
  // Apply base changes in source order, even if the parser reorders nodes.
  const authored = nodes.filter(n => n.sourceCodeLocation?.startTag)
    .sort((a, b) => a.sourceCodeLocation.startOffset - b.sourceCodeLocation.startOffset);
  let base = options.url, hasBase = false;
  const edits = [];
  const maps = [], bindings = new Map(), policy = moduleMapPolicy();
  let uncertain = false;
  const editAttribute = (node, name, value) => {
    const location = node.sourceCodeLocation.attrs?.[name];
    if (!location) return;
    const spelling = source.slice(location.startOffset, location.endOffset).match(/^[^\s=]+/)[0];
    edits.push({ start: location.startOffset, end: location.endOffset,
      text: `${spelling}="${escapeAttribute(value)}"` });
  };
  for (const node of authored) {
    const location = node.sourceCodeLocation;
    if (location.startTag.endOffset <= sent) continue;
    if (node.attrs.some(attribute => attribute.name === 'data-pt-internal')) continue;
    const stored = originals(node);
    const attr = name => node.attrs.find(a => a.name === name)?.value;
    const kind = node.tagName === 'script' ? scriptKind(node) : null;
    if (!options.fragment && !hasBase && node.tagName === 'base' && attr('href') !== undefined) {
      hasBase = true;
      try {
        const parsed = new URL(stored.href ?? attr('href'), options.url);
        if (!['data:', 'javascript:'].includes(parsed.protocol)) base = parsed.href;
      } catch {}
    }
    if (!options.fragment && node.tagName === 'script' && attr('type')?.trim().toLowerCase() === 'importmap' &&
        attr('src') === undefined && location.endTag) {
      const text = source.slice(location.startTag.endOffset, location.endTag.startOffset);
      // Respect registration order and CSP restrictions on rewriting inline maps.
      if (text && options.styleClient && (uncertain || scriptPolicy)) {
        edits.push({ start: location.startTag.endOffset - 1, end: location.startTag.endOffset - 1,
          text: ' data-pt-pending="' + escapeAttribute(options.styleClient) + '"' });
        continue;
      }
      const { routes, ...info } = moduleMapInfo(text, options.scope, base,
        { prepare: !uncertain && !scriptPolicy, runtimeModuleURL: options.runtimeModuleURL });
      const rows = info.entries;
      policy.observe(info);
      if (policy.mixed) throw new SyntaxError(mixedIntegrityError);
      if (uncertain && rows.some(row => row.logical !== row.native)) throw new SyntaxError('Import-map integrity base may have changed before registration');
      const aliases = integrityAliases(rows, bindings);
      if (rows.length || info.unresolved || info.keys?.length) maps.push(info);
      if (aliases.size || routes) {
        if (scriptPolicy) throw new SyntaxError('Cannot add import-map integrity aliases under script CSP');
        // Do not let the observer register generated aliases as application URLs.
        const marker = options.styleClient ? ` data-pt-compiled="${escapeAttribute(options.styleClient)}"` : '';
        edits.push({ start: location.startTag.startOffset, end: location.startTag.startOffset,
          text: `<script type="importmap" data-pt-internal${marker}>` + companionText(text, aliases, routes) + '</script>' });
        if (marker) edits.push({ start: location.startTag.endOffset - 1, end: location.startTag.endOffset - 1, text: marker });
      }
    }
    const baseMayChange = uncertain;
    const deferred = attr('async') === undefined && (kind === 'module' || attr('src') !== undefined && attr('defer') !== undefined);
    if (kind && !deferred || node.attrs.some(a => isEventHandler(a.name, node.tagName))) uncertain = true;
    const attributes = node.tagName === 'script' && !kind ? null : urlAttributes[node.tagName];
    for (const name of attributes ? Object.keys(attributes) : []) {
      const attribute = node.attrs.find(item => item.name === name);
      if (!attribute) continue;
      const raw = stored[name] ?? attribute.value;
      if (name.endsWith('srcset')) {
        const mapped = rewriteSrcset(raw, base, address);
        if (mapped !== attribute.value) editAttribute(node, name, mapped);
        if (mapped !== raw) stored[name] = raw;
        continue;
      }
      stored[name] = raw;
      if (['src', 'poster', 'data'].includes(name) && !raw.trim()) continue;
      const business = usesLogicalScriptURL(node.tagName, attr);
      // The preload scanner can request a script before its DOM node exists.
      if (kind === 'script' && (business || attr('charset')) && URL.canParse(raw, base)) {
        options.onClassic?.(business ? new URL(raw, base).href : address.toPhysical(raw, base), business, attr('charset'));
      }
      // Wait for the actual base to avoid duplicate preloads.
      const needsIntegrity = scriptPolicy && basePolicy && (ownImportMap || baseMayChange) &&
        (kind === 'module' || node.tagName === 'link' && attr('rel')?.toLowerCase().split(/\s+/).includes('modulepreload'));
      if (!options.fragment && business && (needsIntegrity || baseMayChange && !URL.canParse(raw) && !raw.startsWith('/'))) {
        // Setting src later cannot restore parser blocking.
        const classic = kind === 'script' && address.classicScriptReference(raw, options.styleClient);
        if (classic) {
          editAttribute(node, name, classic);
          if (attr('integrity')) options.onCanonical?.(classic);
          continue;
        }
        const { startOffset: start, endOffset: end } = location.attrs[name];
        edits.push({ start, end, text: 'data-pt-pending="' + name + '"' });
        continue;
      }
      let physical;
      try {
        const currentDocument = node.tagName === 'base' || (['action', 'formaction'].includes(name) && !raw);
        physical = business ? (raw.startsWith('/') ? raw : new URL(raw, base).href) : address.toReference(raw, currentDocument ? options.url : base);
      } catch { continue; }
      if (physical !== attribute.value) editAttribute(node, name, physical);
      if ((node.tagName === 'script' || node.tagName === 'link') && attr('integrity')) {
        options.onCanonical?.(physical);
      }
    }
    const style = node.attrs.find(attribute => attribute.name === 'style');
    if (style) {
      const raw = stored.style ?? style.value;
      const css = rewriteCSS(raw, { ...options, url: base, inline: true });
      const rewritten = css !== raw && options.styleClient ? styleAttributePrefix + css : css;
      if (rewritten !== style.value) editAttribute(node, 'style', rewritten);
      if (rewritten !== raw) stored.style = raw;
    }
    for (const attribute of node.attrs) {
      if (!isEventHandler(attribute.name, node.tagName)) continue;
      const raw = stored[attribute.name] ?? attribute.value;
      const rewritten = rewriteEventHandler(raw, { ...options, url: base, handlerName: attribute.name, tag: node.tagName });
      if (rewritten !== attribute.value) editAttribute(node, attribute.name, rewritten);
      if (rewritten !== raw) stored[attribute.name] = raw;
    }
    if (Object.keys(stored).length) {
      const metadata = JSON.stringify(stored);
      if (location.attrs?.[ORIGINAL_URLS]) editAttribute(node, ORIGINAL_URLS, metadata);
      else {
        const end = location.startTag.endOffset;
        const offset = source.slice(end - 2, end) === '/>' ? end - 2 : end - 1;
        edits.push({ start: offset, end: offset, text: ` ${ORIGINAL_URLS}="${escapeAttribute(metadata)}"` });
      }
    }
    if (!location.endTag) continue;
    const start = location.startTag.endOffset, end = location.endTag.startOffset;
    const contents = source.slice(start, end);
    if (kind && !node.attrs.some(attribute => attribute.name === 'src')) {
      if (!options.fragment && baseMayChange && kind === 'module' && contents) {
        edits.push({ start: location.startTag.endOffset - 1, end: location.startTag.endOffset - 1, text: ' data-pt-pending="text"' });
        continue;
      }
      // Function source sees the HTML parser's normalized line endings.
      const script = node.childNodes[0]?.value ?? contents;
      const text = rewriteJavaScript(script, { ...options, url: base, sourceType: kind, inline: true,
        scriptOffset: options.fragment ? undefined : start, baseMayChange });
      if (text !== script) edits.push({ start, end, text });
      if (contents.length && !node.attrs.some(attribute => attribute.name === 'data-pt-compiled')) {
        edits.push({ start: location.startTag.endOffset - 1, end: location.startTag.endOffset - 1, text: ' data-pt-compiled' });
      }
    } else if (node.tagName === 'style') {
      const type = node.attrs.find(attribute => attribute.name === 'type')?.value.trim().toLowerCase();
      if (!type || type === 'text/css') {
        const text = rewriteCSS(contents, { ...options, url: base, inline: true });
        // Decoded CSS escapes must never create an HTML end tag.
        if (text !== contents) edits.push({ start, end, text: text.replace(/<(?=\/style[\t\n\f\r />])/gi, '\\3c ') });
      }
    }
  }
  if (!options.fragment) options.onImportMaps?.(maps, { script: scriptPolicy, base: basePolicy && policies.some(restrictsAppBase) });
  const runtimeIntegrity = !ownImportMap && !scriptPolicy && options.runtimeModuleIntegrity;
  if (!options.fragment && (options.bootstrap || runtimeIntegrity)) {
    const head = nodes.find(node => node.tagName === 'head')?.sourceCodeLocation?.startTag;
    const doctype = document.childNodes.find(node => node.nodeName === '#documentType')?.sourceCodeLocation;
    const offset = sent || head?.endOffset || doctype?.endOffset || 0;
    const rules = { integrity: { [options.runtimeModuleURL]: runtimeIntegrity } };
    const map = runtimeIntegrity ? '<script type="importmap" data-pt-internal>' +
      JSON.stringify(rules).replaceAll('<', '\\u003c') + '</script>' : '';
    const bootstrap = typeof options.bootstrap === 'function' ? options.bootstrap() : options.bootstrap;
    edits.push({ start: offset, end: offset, text: map + (bootstrap || '') });
  }
  edits.sort((left, right) => right.start - left.start || right.end - left.end);
  for (const edit of edits) source = source.slice(0, edit.start) + edit.text + source.slice(edit.end);
  return source.slice(sent);
}
