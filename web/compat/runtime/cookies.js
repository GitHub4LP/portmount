// Match the server cookie key format. The browser enforces cookie attributes.
const encode = value => btoa(Array.from(new TextEncoder().encode(value), byte => String.fromCharCode(byte)).join(''))
  .replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');

export function installAppCookies(global, scopeURL, logicalLocation) {
  const proto = global.Document.prototype, document = global.document;
  const native = Object.getOwnPropertyDescriptor(proto, 'cookie');
  if (!native?.get || !native.set) return;
  const scope = new URL(scopeURL).pathname, marker = '.__ptc.' + encode(scope) + '.';
  const physicalPath = scope.slice(0, -1);
  Object.defineProperty(proto, 'cookie', { ...native,
    get() {
      const raw = native.get.call(this);
      if (this !== document) return raw;
      const pathname = new URL(logicalLocation()).pathname, visible = [];
      for (const field of raw.split(';')) {
        const pair = field.trim(), equals = pair.indexOf('=');
        if (equals < 0) continue;
        const name = pair.slice(0, equals), at = name.lastIndexOf(marker);
        if (at < 1) continue;
        const encoded = name.slice(at + marker.length);
        if (!/^[\w-]+$/.test(encoded)) continue;
        let path;
        try {
          path = new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(
            atob(encoded.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0)));
        } catch { continue; }
        if (path.startsWith('/') && (pathname === path || (pathname.startsWith(path) &&
            (path.endsWith('/') || pathname[path.length] === '/')))) {
          visible.push({ pair: name.slice(0, at) + pair.slice(equals), length: path.length });
        }
      }
      return visible.sort((a, b) => b.length - a.length).map(item => item.pair).join('; ');
    },
    set(input) {
      if (this !== document) return native.set.call(this, input);
      const [pair, ...attributes] = `${input}`.split(';'), equals = pair.indexOf('=');
      if (equals < 1) return;
      const name = pair.slice(0, equals).trim(), rest = [], hostPrefix = /^__host-/i.test(name);
      if (!name) return;
      let path = '';
      for (const attribute of attributes) {
        const i = attribute.indexOf('=');
        if ((i < 0 ? attribute : attribute.slice(0, i)).trim().toLowerCase() === 'path') {
          path = i < 0 ? '' : attribute.slice(i + 1).trim();
          if (!hostPrefix) continue;
        }
        rest.push(attribute);
      }
      if (!path.startsWith('/')) {
        const pathname = new URL(logicalLocation()).pathname;
        path = pathname.slice(0, pathname.lastIndexOf('/')) || '/';
      }
      if (!hostPrefix) {
        if (physicalPath.includes(';')) return;
        rest.push(' Path=' + physicalPath);
      }
      return native.set.call(this, [name + marker + encode(path) + pair.slice(equals), ...rest].join(';'));
    },
  });
}
