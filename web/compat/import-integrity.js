import { createAddressSpace, relativeModuleURL } from './address.ts';

const NativeURL = URL;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function moduleKey(key, base, physicalBase) {
  const relative = relativeModuleURL(key);
  const logical = new NativeURL(key, relative ? base : undefined).href;
  const native = relative ? new NativeURL(key, physicalBase).href : logical;
  return { key, logical, native };
}
export const hasScriptPolicy = policy => /(?:^|[;,])\s*(?:default-src|script-src(?:-elem)?)(?:\s|[;,]|$)/i.test(policy);
export const hasBasePolicy = policy => /(?:^|[;,])\s*base-uri(?:\s|[;,]|$)/i.test(policy);
// Treat other source lists conservatively. The browser still checks the actual base.
export function restrictsAppBase(policy) {
  return policy.split(/[;,]/).some(part => {
    const [name, ...sources] = part.trim().toLowerCase().split(/\s+/);
    return name === 'base-uri' && !sources.includes("'self'");
  });
}

// Include aliases in the first map for browsers that cannot merge maps.
export function companionText(source, aliases, routes) {
  const original = JSON.parse(source);
  if (routes) Object.assign(original, routes);
  if (aliases.size) original.integrity = { ...original.integrity, ...Object.fromEntries(aliases) };
  return JSON.stringify(original).replaceAll('<', '\\u003c');
}

// Inline modules use the mounted document as their referrer.
function prepareRoutes(map, address, base, physicalBase, runtimeModuleURL, keys) {
  let changed = false;
  function table(rules) {
    const entries = new Map();
    for (const [key, value] of Object.entries(rules)) {
      const name = relativeModuleURL(key) || NativeURL.canParse(key) ? moduleKey(key, base, physicalBase) : null;
      if (name?.logical && name.logical === runtimeModuleURL) throw new SyntaxError('Reserved runtime module');
      if (name) keys.add(name.logical);
      const target = typeof value === 'string' && relativeModuleURL(value) ? moduleKey(value, base, physicalBase) : null;
      changed ||= name?.logical !== name?.native || target?.logical !== target?.native;
      entries.set(name?.logical ?? key, target?.logical ?? value);
    }
    return Object.fromEntries(entries);
  }
  const routes = {};
  if (map.imports) routes.imports = table(map.imports);
  if (map.scopes) {
    const scopes = new Map();
    for (const [key, rules] of Object.entries(map.scopes)) {
      if (!object(rules)) throw new SyntaxError('Invalid import-map scope');
      const logical = new NativeURL(key, base).href;
      const inline = address.toPhysical(logical);
      const mapped = table(rules);
      changed ||= logical !== inline || logical !== new NativeURL(key, physicalBase).href;
      for (const name of [logical, inline]) {
        if (scopes.has(name) && scopes.get(name).logical !== logical) throw new SyntaxError('Conflicting import-map scopes');
        scopes.set(name, { logical, mapped });
      }
    }
    routes.scopes = Object.fromEntries([...scopes].map(([name, rule]) => [name, rule.mapped]));
  }
  return changed ? routes : null;
}

// Integrity keys must resolve as URLs. Bare specifiers do not qualify.
export function moduleMapInfo(source, scope, logicalBase, { prepare, runtimeModuleURL } = {}) {
  const empty = { entries: [], routes: null };
  let map;
  try { map = JSON.parse(source); } catch { return empty; }
  if (!object(map) || ['imports', 'scopes', 'integrity'].some(name => name in map && !object(map[name]))) return empty;
  const address = createAddressSpace(scope), physicalBase = address.toPhysical(logicalBase);
  const rows = [];
  for (const [key, integrity] of Object.entries(map.integrity || {})) {
    if (typeof integrity !== 'string') continue;
    try {
      rows.push({ ...moduleKey(key, logicalBase, physicalBase), integrity });
    } catch {}
  }
  try {
    const keys = new Set();
    const routes = prepareRoutes(map, address, logicalBase, physicalBase, runtimeModuleURL, keys);
    if (!routes || prepare) return { entries: rows, routes, keys: [...keys] };
  } catch {}
  return { entries: rows, routes: null, unresolved: true };
}

const effectiveIntegrity = entries => new Map(entries.map(row => [row.logical, row]));
export const mixedIntegrityError = 'Cannot preserve import-map resolution together with module integrity';

export function moduleMapPolicy() {
  const registered = new Map();
  const exact = new Set(), prefixes = new Set();
  let unresolved = false, pinned = false;
  return {
    get mixed() { return unresolved && pinned; },
    mayRemap(url) {
      if (unresolved || exact.has(url)) return true;
      for (const prefix of prefixes) if (url.startsWith(prefix)) return true;
      return false;
    },
    observe(info) {
      unresolved ||= !!info.unresolved;
      for (const key of info.keys || []) (key.endsWith('/') ? prefixes : exact).add(key);
      const rows = [];
      for (const row of effectiveIntegrity(info.entries).values()) {
        if (!registered.has(row.logical)) {
          registered.set(row.logical, row.integrity);
          pinned ||= !!row.integrity.trim();
        }
        rows.push({ ...row, integrity: registered.get(row.logical) });
      }
      return rows;
    },
  };
}

// Within one map the last normalized key wins. The browser orders separate maps.
// Never merge targets with conflicting integrity requirements.
export function integrityAliases(entries, bindings) {
  const original = new Map(entries.map(row => [row.native, row]));
  const logical = effectiveIntegrity(entries);
  const aliases = new Map();
  function reserve(key, row) {
    const old = bindings.get(key);
    if (old && old.logical !== row.logical && old.integrity !== row.integrity) {
      throw new SyntaxError('Conflicting integrity keys in the proxy address space');
    }
    if (!old) bindings.set(key, row);
  }
  for (const [key, row] of original) reserve(key, row);
  for (const row of logical.values()) {
    reserve(row.logical, row);
    if (!original.has(row.logical)) aliases.set(row.logical, row.integrity);
    else if (original.get(row.logical).integrity !== row.integrity) {
      throw new SyntaxError('Conflicting normalized import-map integrity metadata');
    }
  }
  return aliases;
}
