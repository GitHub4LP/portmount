import { encodeProxyPath, querySuffix } from '../paths.ts';

interface Transport {
  depth: number;
  slash: boolean;
  navigate: boolean;
  method?: string;
  first?: string;
  relay?: boolean;
}

interface RootContext extends Transport {
  v: 1 | 2;
  entry: string;
  scope: string;
  uri: string;
}

type Address = URL | string;
type Reference = { clean: string; length: number };

const NativeURL = URL;
const contextParameter = '__pt_root';
export const relativeModuleURL = (key: string) => key.startsWith('/') || key.startsWith('./') || key.startsWith('../');

// Fragments mark parser requests without reaching the server.
export function readRelativeImport(input: string, clientId: string): Reference | null {
  if (!clientId || typeof input !== 'string') return null;
  const hash = input.indexOf('#');
  if (hash < 0) return null;
  const prefix = '~pt-import.' + encodeURIComponent(clientId) + '.';
  const at = input.lastIndexOf(prefix);
  if (at <= hash) return null;
  const match = /^(\d+)\.(h|n)$/.exec(input.slice(at + prefix.length));
  if (!match || (match[2] === 'n' && at !== hash + 1)) return null;
  const length = Number(match[1]);
  if (!Number.isSafeInteger(length) || length < 1) return null;
  return { clean: input.slice(0, match[2] === 'h' ? at : hash), length };
}

// Keep SVG fragments and the original query encoding intact.
export const resourceParameter = '__pt_css=';
export function readStyleResource(input: string, clientId: string): Reference | null {
  if (!clientId || !input.includes(resourceParameter)) return null;
  const hash = input.indexOf('#'), end = hash < 0 ? input.length : hash;
  const query = input.indexOf('?'), key = resourceParameter + encodeURIComponent(clientId) + '.';
  const at = input.lastIndexOf(key, end);
  if (query < 0 || at <= query || (at !== query + 1 && input[at - 1] !== '&')) return null;
  const digits = input.slice(at + key.length, end);
  const length = Number(digits);
  if (!/^[1-9]\d*$/.test(digits) || !Number.isSafeInteger(length)) return null;
  return { clean: input.slice(0, at - 1) + input.slice(end), length };
}

function isRootContext(value: unknown): value is RootContext {
  if (!value || typeof value !== 'object') return false;
  const data: Record<string, unknown> = { ...value };
  if (!['v', 'scope', 'entry', 'uri', 'depth', 'slash', 'navigate'].every(key => Object.hasOwn(data, key))) return false;
  const { v, scope, entry, uri, depth, slash, navigate, first, method, relay } = data;
  return (v === 1 || v === 2) && typeof scope === 'string' &&
    typeof entry === 'string' && /^\/(?!\/)/.test(entry) && !/[?#\\]/.test(entry) &&
    typeof uri === 'string' && uri.startsWith('/') && !uri.includes('#') &&
    typeof depth === 'number' && Number.isInteger(depth) && depth >= 0 && depth <= 8 &&
    typeof slash === 'boolean' && typeof navigate === 'boolean' &&
    (method === undefined || typeof method === 'string') &&
    (relay === undefined || relay === true && !navigate) &&
    (first === undefined || v === 2 && navigate && !method && typeof first === 'string' && /^[\w-]{21}[AQgw]$/.test(first)) &&
    Object.keys(data).every(key => ['v', 'scope', 'entry', 'uri', 'depth', 'slash', 'navigate', 'first', 'method', 'relay'].includes(key));
}

export function withRootContext(input: Address, context: RootContext | Omit<RootContext, 'v'>) {
  const url = new NativeURL(input);
  url.search = '';
  url.searchParams.set(contextParameter, btoa(JSON.stringify({ v: 1, ...context }))
    .replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, ''));
  return url;
}

// Strip exactly one prefix from a browser or transport URL.
export function createAddressSpace(scopeURL: Address) {
  const scope = new NativeURL(scopeURL);
  if (!['http:', 'https:'].includes(scope.protocol) || !scope.pathname.endsWith('/')) {
    throw new TypeError('Proxy scope must be an HTTP(S) directory URL');
  }
  function fromPhysical(input: Address) {
    const url = new NativeURL(input);
    if (url.origin === scope.origin && url.pathname.startsWith(scope.pathname)) {
      url.pathname = '/' + url.pathname.slice(scope.pathname.length);
    }
    return url;
  }
  function toPhysical(input: Address, logicalBase?: Address) {
    const url = new NativeURL(input, logicalBase);
    if (url.origin === scope.origin) url.pathname = scope.pathname + url.pathname.slice(1);
    return url.href;
  }
  function toReference(input: string, logicalBase: Address) {
    const logical = new NativeURL(input, logicalBase).href;
    const physical = toPhysical(logical);
    if (physical === logical) return input;
    // A shallower base must still keep the URL inside the mount.
    const root = scope.origin + '/';
    return new NativeURL(input, toPhysical(logicalBase)).href === physical &&
      new NativeURL(input, toPhysical(root)).href === toPhysical(input, root) ? input : physical;
  }
  // Clamp parent references at the logical root.
  function parentReference(input: string, force = false) {
    const raw = input.replace(/^[\x00-\x20]+|[\x00-\x20]+$/g, '');
    const spelling = raw.replace(/[\t\n\r]/g, '');
    if (!spelling || /^[/?#\\]|^[a-z][a-z0-9+.\-]*:/i.test(spelling)) return null;
    const root = scope.origin + '/';
    const target = new NativeURL(input, root);
    const mapped = toPhysical(target.href);
    const shallow = new NativeURL(input, scope).href;
    return (!force && shallow === mapped) || target.origin !== scope.origin ? null :
      { raw, length: target.pathname.length };
  }
  function markRelativeImport(input: string, clientId: string, force = false) {
    const parent = clientId && parentReference(input, force);
    if (!parent) return null;
    const { raw, length } = parent;
    const hasFragment = raw.includes('#');
    return raw + (hasFragment ? '' : '#') + '~pt-import.' + encodeURIComponent(clientId) +
      '.' + length + (hasFragment ? '.h' : '.n');
  }
  function resolveMarked(reference: Reference | null) {
    if (!reference) return null;
    const url = new NativeURL(reference.clean);
    const boundary = url.pathname.length - reference.length;
    if (url.pathname[boundary] !== '/') return null;
    const directory = url.pathname.slice(0, boundary + 1);
    if (url.origin === scope.origin && scope.pathname.startsWith(directory)) {
      url.pathname = scope.pathname + url.pathname.slice(boundary + 1);
    }
    return url;
  }
  return {
    scope: scope.href, toPhysical, toReference,
    appTransport(input: Address, { depth = 0, slash = false, navigate = false, method, first, relay }: Partial<Transport> = {}) {
      const logical = new NativeURL(input);
      if (logical.origin !== scope.origin) return logical;
      const target = new NativeURL(scope.href);
      const fragment = logical.href.indexOf('#');
      if (fragment >= 0) target.hash = logical.href.slice(fragment);
      return withRootContext(target, { v: 2, scope: scope.pathname, entry: scope.pathname.slice(0, -1),
        uri: logical.pathname + querySuffix(logical), depth, slash, navigate, ...(method ? { method } : {}), ...(first ? { first } : {}),
        ...(relay ? { relay: true } : {}) });
    },
    styleImportReference(input: string, base: Address, clientId: string) {
      return markRelativeImport(input, clientId) || toReference(input, base);
    },
    classicScriptReference(input: string, clientId: string) {
      return markRelativeImport(input, clientId, true);
    },
    resolveRelativeImport(input: string, clientId: string) {
      return resolveMarked(readRelativeImport(input, clientId));
    },
    styleResourceReference(input: string, base: Address | null, clientId: string) {
      const parent = clientId && parentReference(input);
      if (!parent) return base ? toReference(input, base) : input;
      const { raw, length } = parent, hash = raw.indexOf('#'), end = hash < 0 ? raw.length : hash;
      const head = raw.slice(0, end);
      return head + (head.includes('?') ? '&' : '?') + resourceParameter + encodeURIComponent(clientId) +
        '.' + length + raw.slice(end);
    },
    resolveStyleResource(input: string, clientId: string) {
      return resolveMarked(readStyleResource(input, clientId));
    },
    moduleSpecifier(specifier: string, base: Address) {
      try {
        return new NativeURL(specifier, relativeModuleURL(specifier) ? base : undefined).href;
      } catch {
        return specifier; // The browser resolves bare specifiers through import maps.
      }
    },
    fromPhysical,
    fromResponse(input: Address) {
      const url = new NativeURL(input);
      if (url.origin === scope.origin && url.searchParams.size === 1) {
        try {
          const encoded = url.searchParams.get(contextParameter);
          if (!encoded || !/^[A-Za-z0-9_-]+$/.test(encoded) || url.search !== '?' + contextParameter + '=' + encoded) {
            return fromPhysical(input);
          }
          const bytes = atob(encoded.replaceAll('-', '+').replaceAll('_', '/'));
          const context: unknown = JSON.parse(new TextDecoder().decode(Uint8Array.from(bytes, char => char.charCodeAt(0))));
          if (!isRootContext(context) || context.scope !== scope.pathname) return fromPhysical(input);
          const matches = context.v === 2
            ? context.entry + '/' === scope.pathname && url.pathname === scope.pathname
            : url.pathname === context.entry || url.pathname.startsWith(encodeProxyPath(scope.pathname, context.depth));
          if (matches) {
            return new NativeURL(scope.origin + context.uri + url.hash);
          }
        } catch {}
      }
      return fromPhysical(input);
    },
  };
}
