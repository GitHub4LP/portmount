import { encodeLayers } from './paths.ts';
import { CONFIG_CACHE, isStrategy, normalizeConfiguration } from './protocol.ts';
import type { Acknowledgement, Command, Configuration, FirstDocument, Strategy } from './protocol.ts';

type Encoding = Pick<Configuration, 'decodeDepth' | 'slashExtraDecoding'>;
interface ProbeOptions {
  useCache?: boolean;
  forceRefresh?: boolean;
  cacheKey?: string;
}

const host = typeof window === 'undefined' ? globalThis : window;
const DEFAULT_ENCODING_CACHE_KEY = 'sw_client_encoding_config';

async function probePath(endpoint: string, segment: string) {
  const response = await fetch(endpoint + '/' + segment);
  if (!response.ok) return null;
  const data: unknown = await response.json();
  if (!data || typeof data !== 'object' || !('path' in data) || typeof data.path !== 'string') return null;
  return data.path;
}

async function detectProxyEncoding(testEndpoint: string, options: ProbeOptions = {}): Promise<Encoding> {
  const { useCache = true, forceRefresh = false, cacheKey = DEFAULT_ENCODING_CACHE_KEY } = options;
  if (useCache && !forceRefresh) {
    const cached = readPreference(cacheKey);
    if (cached && typeof cached === 'object' &&
        'decodeDepth' in cached && typeof cached.decodeDepth === 'number' &&
        'slashExtraDecoding' in cached && typeof cached.slashExtraDecoding === 'boolean') {
      return { decodeDepth: cached.decodeDepth, slashExtraDecoding: cached.slashExtraDecoding };
    }
  }

  let decodeDepth = 0;
  try {
    // Verify the observed decode depth with a second path.
    const base = encodeURIComponent('test path');
    for (let layers = 4; layers <= 8; layers++) {
      const sent = encodeLayers(base, layers);
      let received = await probePath(testEndpoint, sent);
      if (received === null) break;
      let steps = 0;
      while (received !== sent && steps < layers) {
        received = encodeURIComponent(received);
        steps++;
      }
      const depth = received === sent ? steps : 0;
      const verified = await probePath(testEndpoint, encodeLayers(base, depth)).catch(() => null);
      if (verified === base) {
        decodeDepth = depth;
        break;
      }
    }
    // Some gateways decode %2F one extra time.
    const slash = await probePath(testEndpoint, encodeLayers('test/path', decodeDepth + 1)).catch(() => null);
    const result = { decodeDepth, slashExtraDecoding: !!slash && slash.split('/').filter(Boolean).length > 1 };
    if (useCache) {
      try { localStorage.setItem(cacheKey, JSON.stringify(result)); } catch {}
    }
    return result;
  } catch (error) {
    console.warn('[SW Client] Encoding detection failed:', error);
    return { decodeDepth, slashExtraDecoding: false };
  }
}

// Probe the gateway only. Never retry a rejected application handshake.
async function detectWsFallback(base: string, template: string) {
  const key = 'ws_support_' + template;
  try {
    const cached = sessionStorage.getItem(key);
    if (cached !== null) return cached === 'false';
  } catch {}
  const url = new URL(base + '/api/ws-probe', location.origin);
  if (url.origin !== location.origin) return false;
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const supported = await new Promise<boolean>(resolve => {
    let socket: WebSocket;
    try { socket = new WebSocket(url); }
    catch { resolve(false); return; }
    const timer = setTimeout(() => finish(false), 2000);
    function finish(ok: boolean) {
      clearTimeout(timer);
      socket.onopen = socket.onerror = socket.onclose = null;
      socket.close();
      resolve(ok);
    }
    socket.onopen = () => finish(true);
    socket.onerror = socket.onclose = () => finish(false);
  });
  try { sessionStorage.setItem(key, String(supported)); } catch {}
  return !supported;
}

async function detectTransport(base: string, template: string) {
  const [encoding, wsFallback] = await Promise.all([
    detectProxyEncoding(base + '/api/test-encoding', { cacheKey: 'encoding_' + template }),
    detectWsFallback(base, template)
  ]);
  return { ...encoding, wsFallback };
}

function workerScript(base: string, strategy: Strategy) {
  return base + '/unified_service_worker.js' + (strategy === 'root' ? '' : '?basic');
}

function isToolkitWorker(base: string, url: string) {
  return url === workerScript(base, 'root') || url === workerScript(base, 'subpath');
}

function ownsRegistration(registration: ServiceWorkerRegistration, base: string) {
  const workers = [registration.active, registration.waiting, registration.installing].filter(worker => worker != null);
  return workers.length > 0 && workers.every(worker => isToolkitWorker(base, worker.scriptURL));
}

async function registrationFor(url: string) {
  const registration = await navigator.serviceWorker.getRegistration(url);
  if (!registration || registration.active || registration.waiting || registration.installing) return registration;
  // A concurrent registration can expose its scope before updatefound identifies the script.
  await new Promise<void>(resolve => {
    const done = () => {
      clearTimeout(timer);
      registration.removeEventListener('updatefound', done);
      resolve();
    };
    const timer = setTimeout(done, 1500);
    registration.addEventListener('updatefound', done);
  });
  return navigator.serviceWorker.getRegistration(url);
}

async function registerServiceWorker(scriptUrl: string, scope: string, existing?: ServiceWorkerRegistration) {
  if (!('serviceWorker' in navigator)) {
    throw new Error('Service Worker not supported');
  }

  const target = new URL(scope, location.href);
  const base = new URL('.', new URL(scriptUrl, location.href)).href.slice(0, -1);
  if (target.pathname === '/') throw new Error('Cannot register at the site root');
  const current = existing || await registrationFor(target.href);
  if (current?.scope === target.href && !ownsRegistration(current, base)) {
    throw new Error('Another service worker owns this scope');
  }
  const registration = await navigator.serviceWorker.register(scriptUrl, { scope });

  const worker = registration.installing || registration.waiting || registration.active;
  if (!worker) throw new Error('No worker after registration');
  if (worker.state !== 'activated') await waitForActivation(worker);

  return registration;
}

function waitForActivation(installingWorker: ServiceWorker) {
  return new Promise<void>((resolve, reject) => {
    const finish = (error?: Error) => {
      clearTimeout(timer);
      installingWorker.removeEventListener('statechange', changed);
      if (error) reject(error); else resolve();
    };
    const changed = () => {
      if (installingWorker.state === 'activated') finish();
      if (installingWorker.state === 'redundant') finish(new Error('Service worker installation failed'));
    };
    const timer = setTimeout(() => finish(new Error('Service worker activation timed out')), 15000);
    installingWorker.addEventListener('statechange', changed);
    changed();
  });
}

type ConfigReply = Configuration | Extract<Acknowledgement, { ok: false }>;

function sendCommand(worker: ServiceWorker, command: Extract<Command, { type: 'GET_CONFIG' }>, timeout: number): Promise<ConfigReply | null>;
function sendCommand(worker: ServiceWorker, command: Exclude<Command, { type: 'GET_CONFIG' }>, timeout: number): Promise<Acknowledgement | null>;
function sendCommand(worker: ServiceWorker, command: Command, timeout: number) {
  type Reply = Configuration | Acknowledgement;
  return new Promise<Reply | null>(resolve => {
    const { port1, port2 } = new MessageChannel();
    const timer = setTimeout(() => finish(null), timeout);
    function finish(reply: Reply | null) {
      clearTimeout(timer);
      port1.close?.();
      resolve(reply);
    }
    port1.onmessage = (event: MessageEvent<Reply>) => finish(event.data);
    port1.onmessageerror = () => finish(null);
    try {
      worker.postMessage(command, [port2]);
    } catch (error) {
      console.warn('[SW Client] ' + command.type, error);
      finish(null);
    }
  });
}

async function configureServiceWorker(worker: ServiceWorker, config: Partial<Configuration>,
  timeout = 5000, initialize: boolean | string = false) {
  const data = normalizeConfiguration(config);
  const reply = await sendCommand(worker, initialize
    ? { type: 'INITIALIZE', data, ...(typeof initialize === 'string' ? { visit: initialize } : {}) }
    : { type: 'CONFIGURE', data }, timeout);
  return reply?.ok === true;
}

function getServiceWorkerConfig(worker: ServiceWorker, timeout = 3000) {
  return sendCommand(worker, { type: 'GET_CONFIG' }, timeout);
}

async function unregisterServiceWorker(scope: string) {
  if (!('serviceWorker' in navigator)) {
    return false;
  }

  try {
    const registrations = await navigator.serviceWorker.getRegistrations();
    const target = new URL(scope, location.href);
    if (target.pathname === '/') return false;
    const base = new URL('.', location.href).href.slice(0, -1);

    for (const registration of registrations) {
      if (registration.scope === target.href && ownsRegistration(registration, base)) {
        if (registration.active) {
          return await configureServiceWorker(registration.active, { strategy: 'none' });
        }
        const cache = await caches.open(CONFIG_CACHE);
        await cache.delete(registration.scope);
        return await registration.unregister();
      }
    }
    return false;
  } catch (error) {
    console.warn('[SW Client] Unregister failed:', error);
    return false;
  }
}

async function getRegistrations(filter?: (registration: ServiceWorkerRegistration) => boolean) {
  if (!('serviceWorker' in navigator)) {
    return [];
  }

  const registrations = await navigator.serviceWorker.getRegistrations();
  return filter ? registrations.filter(filter) : registrations;
}

function hasSubpath(template: string) {
  if (!template) return false;

  let path;
  if (template.startsWith('http://') || template.startsWith('https://')) {
    try {
      const url = new URL(template.replace('{{port}}', '8080'));
      path = url.pathname;
    } catch {
      return false;
    }
  } else {
    path = template;
  }

  const normalized = path.replace('{{port}}', '').replace(/\/+/g, '/');

  return normalized !== '/' && normalized !== '';
}

function generateProxyUrl(template: string, port: number) {
  if (!template) return '';
  return template.replace('{{port}}', port.toString());
}

function compileTemplateRegex(template: string) {
  if (!template) return null;

  const templatePath = extractTemplatePath(template);
  const escaped = templatePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = escaped.replace('\\{\\{port\\}\\}', '(\\d+)');
  return new RegExp(pattern);
}

function extractTemplatePath(template: string) {
  if (template.startsWith('http://') || template.startsWith('https://')) {
    const protocolEnd = template.indexOf('://') + 3;
    const hostEnd = template.indexOf('/', protocolEnd);
    return hostEnd !== -1 ? template.substring(hostEnd) : '/';
  }
  return template.startsWith('/') ? template : '/' + template;
}

function normalizeUrl(url: string) {
  try {
    if (url.startsWith('http')) {
      return new URL(url).pathname;
    }
    return url.startsWith('/') ? url : '/' + url;
  } catch {
    return url;
  }
}

function directPreference(port: number, scope: string, enabled: boolean) {
  const path = new URL(scope, location.href).pathname;
  if (!/^\d+$/.test(String(port)) || !path.startsWith('/') || path.includes(';')) return false;
  document.cookie = '__pt_direct_' + port + '=' + (enabled ? '1' : '') + '; Path=' + path +
    '; SameSite=Lax' + (location.protocol === 'https:' ? '; Secure' : '') + (enabled ? '' : '; Max-Age=0');
  return true;
}

// The application path may itself contain /proxy/{port}/. Require a unique match.
function startupMount(pathname: string, inner: string) {
  const marker = /^\/proxy\/\d+\//.exec(inner)?.[0];
  if (!marker) return null;
  let decoded = inner;
  try { decoded = decodeURIComponent(inner); } catch {}
  const matches = [];
  for (let at = pathname.indexOf(marker); at >= 0; at = pathname.indexOf(marker, at + 1)) {
    let suffix = pathname.slice(at);
    for (let layer = 0; layer <= 9; layer++) {
      if (suffix === inner || suffix === decoded) {
        matches.push({ base: pathname.slice(0, at), scope: pathname.slice(0, at + marker.length) });
        break;
      }
      let next;
      try { next = decodeURIComponent(suffix); } catch { break; }
      if (next === suffix) break;
      suffix = next;
    }
  }
  return matches.length === 1 ? matches[0] : null;
}

function readPreference(key: string): unknown {
  try { return JSON.parse(localStorage.getItem(key) ?? 'null'); } catch { return null; }
}

function startupMode(port: number): Strategy {
  const modes = readPreference('port_strategies');
  const selected: unknown = modes && typeof modes === 'object' ? Reflect.get(modes, port) : null;
  if (selected != null) return isStrategy(selected) ? selected : 'root';
  const ports = readPreference('forwarded_ports');
  return Array.isArray(ports) && ports.includes(port) ? 'none' : 'root';
}

async function openApplication(script: HTMLOrSVGScriptElement) {
  const { ptPort, ptPath, ptFirst: proof, ptVisit: id } = script.dataset;
  script.removeAttribute('data-pt-first');
  if (!ptPort || !ptPath || !proof || !id) throw new Error('Missing startup data');
  const port = Number(ptPort);
  const mount = startupMount(location.pathname, ptPath);
  const strategy = startupMode(port);
  const clean = location.href;
  const bind = async (target: string) => {
    const endpoint = new URL(target); endpoint.hash = ''; endpoint.search = '__pt_start=bind';
    const response = await fetch(endpoint, { method: 'POST', headers: { 'X-Proxy-Toolkit-Start': proof },
      credentials: 'same-origin', cache: 'no-store', redirect: 'error' });
    if (!response.ok) throw new Error('Initial response expired');
    if (await response.text() !== id) throw new Error('Cannot claim the initial response');
  };
  const direct = async () => {
    if (!directPreference(port, mount?.scope || location.pathname, true) ||
        !document.cookie.split(';').some(value => value.trim() === '__pt_direct_' + port + '=1')) {
      throw new Error('Cannot save the direct mode preference');
    }
    history.replaceState(history.state, '', '?__pt_from=' + encodeURIComponent(id));
    try { await bind(clean); }
    catch (error) { history.replaceState(history.state, '', clean); throw error; }
    location.replace(clean);
  };
  if (!mount || !host.isSecureContext || !navigator.serviceWorker || strategy === 'none') return direct();
  const scope = location.origin + mount.scope;
  const serviceBase = location.origin + mount.base;
  const existing = await registrationFor(location.href);
  const previous = existing?.active || existing?.waiting || existing?.installing;
  if (existing?.scope.startsWith(scope) && !ownsRegistration(existing, serviceBase)) return direct();
  const workerURL = existing?.scope === scope && previous?.scriptURL === workerScript(serviceBase, 'root')
    ? previous.scriptURL : workerScript(serviceBase, strategy);
  const registration = await registerServiceWorker(workerURL, scope, existing);
  const active = registration.active;
  if (!active || active.state !== 'activated') throw new Error('Service worker is inactive');
  const template = mount.base + '/proxy/{{port}}/';
  const transport = await detectTransport(mount.base, template);
  navigator.serviceWorker.addEventListener('message', (event: MessageEvent<FirstDocument>) => {
    if (event.source && 'scriptURL' in event.source && event.source.scriptURL === workerURL &&
        event.data?.type === 'FIRST_DOCUMENT' && event.data.id === id) {
      event.ports[0]?.postMessage(proof);
    }
  });
  navigator.serviceWorker.startMessages();
  if (!await configureServiceWorker(active, { ...transport, strategy, urlTemplate: template }, 5000, id)) {
    throw new Error('Service worker did not confirm configuration');
  }
  const end = clean.indexOf('#'), base = end < 0 ? clean : clean.slice(0, end);
  location.replace(base + (base.includes('?') ? '&' : '?') + '__pt_visit=' + id + (end < 0 ? '' : clean.slice(end)));
}

export const SwClient = {
  detectProxyEncoding, detectTransport,

  workerScript,
  isToolkitWorker,
  registerServiceWorker,
  configureServiceWorker,
  getServiceWorkerConfig,
  unregisterServiceWorker,
  getRegistrations,
  directPreference,

  hasSubpath,
  generateProxyUrl,
  compileTemplateRegex,
  extractTemplatePath,
  normalizeUrl
};

declare const module: { exports: unknown } | undefined;
declare const define: { (factory: () => typeof SwClient): void; amd?: unknown } | undefined;

const cjs = typeof module === 'undefined' ? undefined : module;
if (cjs?.exports) cjs.exports = SwClient;
else if (typeof define === 'function' && define.amd) define(() => SwClient);
else Object.assign(host, { SwClient });

const startup = host.document?.currentScript;
if (startup?.dataset.ptPort && startup.dataset.ptPath) {
  openApplication(startup).catch((error: unknown) => {
    const status = document.querySelector('[role="status"]');
    if (status) status.textContent = 'Cannot open application. ' + (error instanceof Error ? error.message : String(error));
  });
}
