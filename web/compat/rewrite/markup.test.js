import test from 'node:test';
import assert from 'node:assert/strict';
import { parse, parseFragment } from 'parse5';
import { rewriteHTML, rewriteHTMLResponse, rewriteCSS, readCSSValue } from './markup.js';
import { resourceText } from './encoding.js';
import { createAddressSpace, readStyleResource } from '../address.ts';
import { resourceCatalogue } from '../runtime/integrity.js';
import { moduleMapInfo, moduleMapPolicy } from '../import-integrity.js';

const options = { scope: 'https://host.test/gate/proxy/3000/', url: 'https://host.test/dir/page',
  runtimeModuleURL: 'https://host.test/gate/compat/runtime.mjs', bootstrap: '<script src="/gate/bootstrap.js"></script>' };
const prefix = 'https://host.test/gate/proxy/3000';
function elements(source, fragment = false) {
  const found = [];
  const walk = node => { if (node.tagName) found.push(node); for (const child of node.childNodes || []) walk(child); };
  walk((fragment ? parseFragment : parse)(source));
  return found;
}
const attr = (node, name) => node.attrs.find(attribute => attribute.name === name)?.value;

test('stream static HTML while preserving split characters and later scripts', async () => {
  const encoder = new TextEncoder();
  let sender;
  const response = new Response(new ReadableStream({ start(c) { sender = c; } }));
  const first = '<!doctype html><title>示例</title><main>首屏</main>';
  const second = '<section>下一段</section>';
  const start = encoder.encode(first + second.slice(0, 10));
  const pending = rewriteHTMLResponse(response, options);
  sender.enqueue(start.slice(0, -1));
  const reader = (await pending).getReader();
  const read = async () => new TextDecoder().decode((await reader.read()).value);
  assert.equal(await read(), first);
  sender.enqueue(start.slice(-1));
  sender.enqueue(encoder.encode(second.slice(10) + '<scr'));
  assert.equal(await read(), second);
  sender.enqueue(encoder.encode('ipt src="/entry.js"></script>'));
  sender.close();
  const tail = await read();
  assert.ok(tail.startsWith(options.bootstrap));
  assert.ok(tail.includes(prefix + '/entry.js'));
  assert.equal((await reader.read()).done, true);
});

test('HTML decoding respects BOM, HTTP and real meta declarations across chunk boundaries', async () => {
  const gbk = Buffer.from('d6d0cec4', 'hex');
  const head = '<!--<meta charset=utf-8>--><meta content="text/html; charset=gbk" http-equiv=Content-Type>';
  const cases = [
    ['text/html', Buffer.concat([Buffer.from(head + '<p>'), gbk, Buffer.from('</p>')]), head + '<p>中文</p>'],
    ['text/html; charset=gbk', Buffer.concat([Buffer.from('<meta charset=utf-8>'), gbk]), '<meta charset=utf-8>中文'],
    ['text/html; charset=gbk', Buffer.from('\ufeff中文'), '中文'],
    ['text/html; charset=utf-8', Buffer.from('\ufeff中文', 'utf16le'), '中文'],
    ['text/html; charset=unknown', Buffer.from('中文'), '中文'],
  ];
  for (const [type, bytes, expected] of cases) {
    for (const streamed of [true, false]) {
      const headers = { 'content-type': type };
      if (!streamed) headers['content-length'] = String(bytes.length);
      const body = streamed ? new ReadableStream({ start(controller) {
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      } }) : bytes;
      const output = await rewriteHTMLResponse(new Response(body, { headers }), options);
      assert.equal(await new Response(output).text(), rewriteHTML(expected, options));
    }
  }
});

test('stylesheet decoding prefers HTTP to @charset and then the document encoding', async () => {
  const css = (type, bytes) => resourceText(new Response(bytes, { headers: { 'content-type': type } }), 'gbk', true);
  const text = '@charset "utf-8";/*中文*/';
  assert.equal(await css('text/css', text), text);
  assert.equal(await css('text/css; charset=gbk', Buffer.from('@charset "utf-8";/*\xd6\xd0\xce\xc4*/', 'latin1')), text);
  assert.equal(await css('text/css', Buffer.from('d6d0cec4', 'hex')), '中文');
});

test('srcset rewrites only candidate URLs and retains their original spelling', () => {
  const raw = 'data:image/png;base64,AA== 1x,  ../a,b.png 2x,\t/b.png, /c.png bad(1,2), https://other.test/d 400w';
  const mapped = raw.replace('../a,b.png', prefix + '/a,b.png').replace(' /c.png', ' ' + prefix + '/c.png')
    .replace('\t/b.png', '\t' + prefix + '/b.png');
  for (const [tag, name] of [['img', 'srcset'], ['source', 'srcset'], ['link', 'imagesrcset']]) {
    const source = '<' + tag + ' ' + name + '="' + raw + '">';
    const output = rewriteHTML(source, { ...options, fragment: true });
    const [node] = elements(output, true);
    assert.equal(attr(node, name), mapped);
    assert.equal(JSON.parse(attr(node, 'data-pt-urls'))[name], raw);
    assert.equal(rewriteHTML(output, { ...options, fragment: true }), output);
  }
});

test('a leading policy, base URL or executable element requires the full document', async () => {
  for (const head of ['<base href="/lib/">', '<script type="importmap">{"imports":{}}</script>',
    '<div onclick="location.href=\'/\'"></div>', '<style>body {color:red}</style>']) {
    const source = head + '<p>body</p><img src="/image">';
    assert.equal(await rewriteHTMLResponse(new Response(source), options), rewriteHTML(source, options));
  }
});

test('protected resource references survive base changes without matching another query or origin', () => {
  const refs = resourceCatalogue(options.scope, ['lib/app.mjs?q=1', '/fixed.css?', 'https://outside.test/file']);
  for (const path of ['/lib/app.mjs?q=1', '/now/deep/lib/app.mjs?q=1#view', '/fixed.css?']) {
    assert.equal(refs.has('https://host.test' + path), true);
  }
  for (const url of ['https://host.test/lib/app.mjs?q=2', 'https://host.test/other?x=/lib/app.mjs?q=1',
    'https://host.test/fixed.css', 'https://outside.test/lib/app.mjs?q=1']) assert.equal(refs.has(url), false);
});

test('integrity follows normalized keys: last within a map, first across maps', () => {
  const info = integrity => moduleMapInfo(JSON.stringify({ integrity }), options.scope, options.url);
  const policy = moduleMapPolicy();
  const first = info({ '/path/../module.mjs': 'old', '/module.mjs': 'final' });
  const later = info({ '/module.mjs': 'later' });
  assert.deepEqual(policy.observe(first).map(row => [row.logical, row.integrity]),
    [['https://host.test/module.mjs', 'final']]);
  assert.equal(policy.observe(later)[0].integrity, 'final');
});

const mapTag = map => '<script type="importmap">' + JSON.stringify(map) + '</script>';
const mapsOf = html => elements(html).filter(el => attr(el, 'type') === 'importmap').map(el => el.childNodes[0].value);

test('preparation defers exact and scoped prefix matches without reserving unrelated imports', () => {
  const policy = moduleMapPolicy();
  const map = { imports: { '/dir/a.js': '/other.js' }, scopes: { '/lib/': { './pkg/': '/v2/' } } };
  policy.observe(moduleMapInfo(JSON.stringify(map), options.scope, options.url, { prepare: true }));
  assert.equal(policy.mayRemap('https://host.test/dir/a.js'), true);
  assert.equal(policy.mayRemap('https://host.test/dir/a.js?other'), false);
  assert.equal(policy.mayRemap('https://host.test/dir/pkg/b.js'), true);
  assert.equal(policy.mayRemap('https://host.test/dir/pkg-other/c.js'), false);
});

test('rooted imports, prefixes and integrity do not need a second map even under script CSP', () => {
  const pin = { integrity: { '/module.mjs': 'sha384-a' } };
  const route = { imports: { '/entry.mjs': '/module.mjs', 'pkg/': '/modules/', outside: 'https://outside.test/module.mjs' } };
  for (const maps of [[{ ...pin, ...route }], [pin, route], [route, pin], [pin, { imports: { '/module.mjs': '/other.mjs' } }]]) {
    const html = rewriteHTML('<script></script>' + maps.map(mapTag).join(''), { ...options, contentSecurityPolicy: "script-src 'self'" });
    assert.deepEqual(mapsOf(html), maps.map(map => JSON.stringify(map)));
  }
});

test('unknown relative routing and pinned modules cannot silently coexist in either order', () => {
  const pin = { integrity: { '/module.mjs': 'sha384-a' } };
  const route = { imports: { pkg: './module.mjs' } };
  for (const maps of [[route, pin], [pin, route]]) {
    const source = maps.map(mapTag).join('');
    assert.throws(() => rewriteHTML('<script></script>' + source, options), /import-map resolution/);
    assert.throws(() => rewriteHTML(source, { ...options, contentSecurityPolicy: "script-src 'self'" }), /import-map resolution/);
    const policy = moduleMapPolicy();
    for (const [index, map] of maps.entries()) {
      policy.observe(moduleMapInfo(JSON.stringify(map), options.scope, options.url));
      assert.equal(policy.mixed, index !== 0);
    }
  }
});

test('relative imports and integrity share one business URL while the original map stays intact', () => {
  const key = 'https://host.test/module.mjs?x=%2f#part';
  for (const value of ['../module.mjs', './%2e%2e/module.mjs', '../../module.mjs']) {
    const relative = value + '?x=%2f#part';
    const source = { imports: { pkg: relative }, integrity: { [relative]: 'sha384-a' } };
    const [companion, author] = mapsOf(rewriteHTML('<base href="/">' + mapTag(source), options));
    assert.deepEqual(JSON.parse(companion), { imports: { pkg: key }, integrity: { [relative]: 'sha384-a', [key]: 'sha384-a' } });
    assert.equal(author, JSON.stringify(source));
  }
});

test('author routes preserve normalized last wins and do not add routing for integrity-only keys', () => {
  const key = 'https://host.test/dir/dep.mjs';
  const integrity = { [key]: 'original', '/other.mjs': 'replacement', [prefix + '/business.mjs']: 'independent' };
  const info = map => moduleMapInfo(JSON.stringify(map), options.scope, options.url, { ...options, prepare: true });
  assert.equal(info({ integrity }).routes, null);
  assert.deepEqual(info({ imports: { './dep.mjs': '/other.mjs', '/dir/./dep.mjs': '/last.mjs' }, integrity }).routes,
    { imports: { [key]: 'https://host.test/last.mjs' } });
  assert.equal(info({ imports: { [options.runtimeModuleURL]: '/other.mjs' } }).unresolved, true);
});

test('scope and prefix rules preserve both referring contexts while conflicting constraints fail closed', () => {
  const rules = { 'pkg/': 'https://host.test/other/' };
  const [companion] = mapsOf(rewriteHTML(mapTag({ scopes: { './': { 'pkg/': '../other/' } } }), options));
  assert.deepEqual(JSON.parse(companion).scopes, { 'https://host.test/dir/': rules, [prefix + '/dir/']: rules });
  const integrity = { [prefix + '/dir/x']: 'strong', './x': 'weak' };
  assert.throws(() => rewriteHTML(mapTag({ integrity }), options), /Conflicting integrity/);
  const independent = { './x': 'weak', [prefix + '/dir/x']: 'strong' };
  assert.deepEqual(JSON.parse(mapsOf(rewriteHTML(mapTag({ integrity: independent }), options))[0]).integrity,
    { ...independent, 'https://host.test/dir/x': 'weak' });
  assert.throws(() => rewriteHTML(mapTag({ scopes: { './': rules, [prefix + '/dir/']: rules }, integrity }), options), /import-map resolution/);
});

test('relative references commute with prefix mapping even when the base moves to the root', () => {
  const address = createAddressSpace(options.scope);
  const references = ['', '#part', '?x=1', 'asset.js', './asset.js', 'images/../asset.js',
    'images/%2e%2E/asset.js', './images\\..\\asset.js', '\tasset.js\n', '目录/图片.png'];
  for (const reference of references) {
    assert.equal(address.toReference(reference, options.url), reference);
    for (const base of ['https://host.test/', options.url, 'https://host.test/deep/dir/?x=2', 'https://outside.test/dir/']) {
      assert.equal(new URL(reference, address.toPhysical(base)).href, address.toPhysical(reference, base));
    }
  }
  for (const reference of ['../asset.js', '../../asset.js', 'images/../../asset.js', '%2e%2e/asset.js',
    '.%2E/asset.js', '..\\asset.js', '.\t./asset.js', '/asset.js', '//host.test/asset.js']) {
    assert.equal(address.toReference(reference, options.url), address.toPhysical(reference, options.url));
  }
});

test('every enforced base policy must allow the app base for import maps', () => {
  function restricted(header, meta = '') {
    let policy;
    rewriteHTML(meta && '<meta http-equiv="Content-Security-Policy" content="' + meta + '">',
      { ...options, contentSecurityPolicy: header, onImportMaps(_, value) { policy = value; } });
    return policy.base;
  }
  assert.equal(restricted("default-src 'self'; base-uri 'self'"), false);
  assert.equal(restricted("base-uri 'self', base-uri 'none'"), true);
  assert.equal(restricted("base-uri 'self'", "base-uri 'none'"), true);
  assert.equal(restricted("script-src 'self'; base-uri https://outside.test"), true);
});

test('CSP base-uri is preserved by rejecting ambiguous base transformation', () => {
  const source = '<head><base href="/assets/"></head><img src="photo.png">';
  assert.throws(() => rewriteHTML(source, { ...options, contentSecurityPolicy: "default-src 'self'; base-uri 'none'" }), /CSP base-uri/);
  assert.throws(() => rewriteHTML('<meta http-equiv="Content-Security-Policy" content="base-uri https://allowed.test">' + source, options), /CSP base-uri/);
  assert.doesNotThrow(() => rewriteHTML(source, { ...options, contentSecurityPolicy: "default-src 'self'" }));
});

test('parent references resolve at any directory depth, with the origin root as the lower bound', () => {
  const space = createAddressSpace(options.scope), origin = new URL(options.scope).origin;
  for (const input of ['../leaf.mjs', './nested/../../leaf.mjs?#', '../../%2e%2e/目录.css?x=%2F#part',
    '../proxy/3000/again.css', '../a//b.css#', '.\\..\\leaf.css', '../3000/a.svg?__pt_css=page-A.6#view']) {
    const style = space.styleImportReference(input, options.url, 'page-A');
    const resource = space.styleResourceReference(input, options.url, 'page-A');
    assert.equal(readStyleResource(resource, 'page-A').clean, input);
    for (const base of ['/', '/a/', '/a/b/', '/a/b/c/page', '/gate/proxy/3000/inner/', 'https://other.test/deep/']) {
      const logical = new URL(base, origin).href, physical = space.toPhysical(logical);
      const expected = space.toPhysical(input, logical);
      const request = new URL(style, physical).href;
      assert.equal(space.resolveRelativeImport(request, 'page-A').href, expected);
      assert.equal(space.resolveRelativeImport(request, 'page-B'), null);
      assert.equal(request.split('#')[0], new URL(input, physical).href.split('#')[0]);
      const image = new URL(resource, physical);
      assert.equal(space.resolveStyleResource(image.href, 'page-A').href, expected);
      assert.equal(space.resolveStyleResource(image.href, 'page-B'), null);
      assert.equal(image.hash, new URL(input, logical).hash);
    }
  }
});

test('inline imports never reserve a global or scoped prefix ahead of an author map', () => {
  for (const specifier of ['../leaf.mjs', '../', '../3000/leaf.mjs', '../../compat/runtime.mjs']) {
    const module = '<script type="module">import "' + specifier + '";</script>';
    const html = rewriteHTML('<script></script>' + module, options);
    assert.deepEqual(mapsOf(html), []);
    assert.ok(html.includes('data-pt-pending="text"'));
    const map = { imports: { './leaf.mjs': '/other.mjs' } };
    assert.equal(mapsOf(rewriteHTML(mapTag(map) + module, options)).at(-1), JSON.stringify(map));
  }
});

test('HTML uses logical base and retains author attributes; bootstrap is not rewritten', () => {
  const source = '<!DOCTYPE html><HTML><HEAD><base href="../assets/"><script type="application/json">{"location":1}</script></HEAD><BODY><a HREF="../users?a=1&amp;b=2">Users</a><img src="logo.png"><form action=""></form></BODY></HTML>';
  const output = rewriteHTML(source, options);
  const nodes = elements(output);
  assert.equal(attr(nodes.find(node => node.tagName === 'base'), 'href'), prefix + '/assets/');
  const link = nodes.find(node => node.tagName === 'a');
  assert.equal(attr(link, 'href'), prefix + '/users?a=1&b=2');
  assert.deepEqual(JSON.parse(attr(link, 'data-pt-urls')), { href: '../users?a=1&b=2' });
  assert.equal(attr(nodes.find(node => node.tagName === 'img'), 'src'), 'logo.png');
  assert.equal(attr(nodes.find(node => node.tagName === 'form'), 'action'), '');
  assert.ok(output.includes('<script src="/gate/bootstrap.js"></script>'));
  assert.ok(output.includes('<script type="application/json">{"location":1}</script>'));
});

test('inline classic/module scripts are rewritten while CSP, integrity and importmap stay intact', () => {
  const source = '<head><script nonce="kept">"use strict"; window.answer=location.pathname;</script><script type="module">import x from "../x.mjs"; window.value=x;</script><script src="/external.js" integrity="sha256-kept"></script><script type="importmap">{"imports":{"x":"/x.js"}}</script></head>';
  const output = rewriteHTML(source, options);
  assert.ok(output.includes('nonce="kept"'));
  assert.ok(output.includes('integrity="sha256-kept"'));
  assert.ok(output.includes('data-pt-pending="text">import x from "../x.mjs";'));
  assert.ok(output.includes(prefix + '/external.js'));
  assert.ok(output.includes('<script type="importmap">{"imports":{"x":"/x.js"}}</script>'));
  assert.ok(!output.includes('window.answer=location.pathname'));
});

test('fragments do not inject bootstrap and existing original metadata prevents repeated prefixes', () => {
  const first = rewriteHTML('<a href="../../users#top">Users</a><img src="">', { ...options, fragment: true });
  assert.ok(!first.includes('bootstrap'));
  const again = rewriteHTML(first, { ...options, fragment: true });
  assert.equal(attr(elements(again, true).find(node => node.tagName === 'a'), 'href'), prefix + '/users#top');
  assert.equal(attr(elements(again, true).find(node => node.tagName === 'img'), 'src'), '');
});

test('external and special URLs keep their author spelling', () => {
  const source = '<a href="//outside.test/a">Outside</a><img src="data:image/svg+xml,a"><a href="mailto:a@b">Mail</a>';
  const output = rewriteHTML(source, { ...options, fragment: true });
  const nodes = elements(output, true);
  assert.deepEqual(nodes.map(node => attr(node, node.tagName === 'img' ? 'src' : 'href')),
    ['//outside.test/a', 'data:image/svg+xml,a', 'mailto:a@b']);
});

test('module entries, preload and crossorigin scripts use the same business address', () => {
  const scripts = elements(rewriteHTML('<script src="/a.mjs"></script><script crossorigin src="/a.mjs"></script>' +
    '<script type="module" src="../a.mjs"></script>', options)).filter(el => el.tagName === 'script').slice(1);
  assert.deepEqual(scripts.map(el => attr(el, 'src')), [prefix + '/a.mjs', '/a.mjs', undefined]);
  assert.equal(attr(scripts[2], 'data-pt-pending'), 'src');
  assert.equal(JSON.parse(attr(scripts[2], 'data-pt-urls')).src, '../a.mjs');
  const [link, script] = elements(rewriteHTML('<link rel="modulepreload" href="./a.mjs"><script type="module" src="./a.mjs"></script>', options))
    .filter(node => ['link', 'script'].includes(node.tagName) && !attr(node, 'src')?.includes('bootstrap'));
  assert.equal(attr(link, 'href'), 'https://host.test/dir/a.mjs');
  assert.equal(attr(script, 'src'), attr(link, 'href'));
});

test('inline imports use business URLs and defer uncertain module bases to preparation', () => {
  const direct = "import('./leaf.mjs'); import('pkg');";
  const html = rewriteHTML('<script>' + direct + '</script><base href="/changed/">' +
    '<script type="module">' + direct + '</script><script>import("https://host.test/entry.mjs");</script>',
    options);
  const nodes = elements(html).filter(node => node.tagName === 'script' && !attr(node, 'src'));
  assert.equal(nodes[0].childNodes[0].value, 'import("https://host.test/dir/leaf.mjs"); import(\'pkg\');');
  assert.equal(attr(nodes[1], 'data-pt-pending'), 'text');
  assert.equal(nodes[1].childNodes[0].value, direct);
  assert.equal(nodes[2].childNodes[0].value, 'import("https://host.test/entry.mjs");');
});

test('delayed classic imports share one binding per script without sharing their base', () => {
  const script = '<script>readers.push(name => import(name));</script>';
  const html = rewriteHTML(script + script, options);
  const bindings = [...html.matchAll(/\bvar (__pt_\w+)=/g)].map(match => match[1]);
  assert.equal(bindings.length, 2);
  assert.notEqual(bindings[0], bindings[1]);
  assert.equal(html.match(/\.forScript\(\)/g).length, 1);
});

test('ignored script languages and unusable base schemes retain native fallback', () => {
  const source = '<head><base href="javascript:noop"><script language="vbscript">not javascript @</script></head><a href="next">Next</a>';
  const output = rewriteHTML(source, options);
  assert.ok(output.includes('<script language="vbscript">not javascript @</script>'));
  assert.equal(attr(elements(output).find(node => node.tagName === 'a'), 'href'), 'next');
});

test('CSS url and import use the resource base, including escaped parentheses', () => {
  const source = '@import "../shared/base.css" layer(theme);\n.x{background:url(icons/a\\(b\\).png);mask:URL("../../mask.svg#part")}';
  const output = rewriteCSS(source, { ...options, url: 'https://host.test/styles/deep/main.css' });
  assert.ok(output.includes(prefix + '/styles/shared/base.css'));
  assert.ok(output.includes(prefix + '/styles/deep/icons/a(b).png'));
  assert.ok(output.includes(prefix + '/mask.svg#part'));
  assert.ok(output.includes('layer(theme)'));
});

test('CSS preserves external/data URLs and non-URL values', () => {
  const source = '.x{content:"url(../text)";background:url("data:image/svg+xml,<svg/>");cursor:url(https://outside.test/cursor),auto}';
  assert.equal(rewriteCSS(source, options), source);
});

test('CSS fragment URLs remain document-local, including escaped fragments', () => {
  const source = 'a{filter:url(#mask);clip-path:url("\\23 clip");mask:url(\\#shape)}';
  assert.equal(rewriteCSS(source, { ...options, url: 'https://host.test/styles/main.css' }), source);
});

test('relative custom properties retain URL tokens; CSS escapes cannot close the enclosing style element', () => {
  const css = ":root{--a:url(../icon.svg#view);--b:url('../other.svg?#view')}";
  const config = { ...options, inline: true, styleClient: 'page-A' };
  const prepared = rewriteCSS(css, config);
  assert.equal(readCSSValue(prepared, createAddressSpace(options.scope), config.styleClient), css);
  const html = rewriteHTML('<style>.a{background:url("../x\\3c /style>/a.svg")}.b{color:red}</style>', config);
  const style = elements(html).find(node => node.tagName === 'style');
  assert.match(style.childNodes[0].value, /\.b\{color:red\}/);
});
