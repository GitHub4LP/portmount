import { encodeProxyPath, hasEncodedChars, querySuffix, withoutFragment } from '../paths.ts';
import { CONFIG_CACHE, normalizeConfiguration, type Configuration, type Command, type Acknowledgement, type FirstDocument } from '../protocol.ts';
import { compileScript, type ModuleFetch, type RewriteOptions } from './compiler.ts';

declare const self: ServiceWorkerGlobalScope;
type AddressSpace = ReturnType<typeof ProxyToolkitCompat.createAddressSpace>;
type Integrity = { integrity: string };
type Resource = { canonical?: boolean | Integrity; inspect?: Client | undefined; worker?: boolean; frame?: boolean; encoding?: string | undefined };
type ResourceDecision = boolean | 'blocked' | Integrity;
type Query =
    | { type: 'PT_FRAME_CLIENTS' | 'PT_BLOB_WORKERS' }
    | { type: 'PT_CANONICAL_RESOURCE'; urls: string[]; modulePossible: boolean; integrity: string; destination: RequestDestination }
    | ({ type: 'PT_MODULE_IMPORTS'; urls: string[]; referrer: string } & ModuleFetch);
type Reply = ResourceDecision | { canonical: ResourceDecision; inspect: boolean; encoding?: string } | string[] | null;
interface DocumentOptions extends RewriteOptions {
    styleClient: string;
    runtimeModuleIntegrity?: string;
    onEncoding(encoding: string): void;
    onClassic(url: string, cors: boolean, charset?: string): void;
    onCanonical(ref: string): void;
    onImportMaps(maps: unknown[], policy: unknown): void;
    bootstrap(): string;
}

const scriptUrl = new URL(self.location.href);
const scope = new URL(self.registration.scope).pathname;
const compatBase = new URL('./compat/', scriptUrl);
// Match exact bootstrap URLs to avoid collisions with application files.
const bootstrapURL = (name: string) => new URL(name + '?__pt_bootstrap', compatBase).href;
const bootstrapURLs = ['compiler.js', 'runtime.js', 'runtime.mjs'].map(bootstrapURL);
const corsScript = (request: Request) => request.destination === 'script' && request.mode === 'cors';
const workerType = (type?: string) => type === 'worker' || type === 'sharedworker';
const inlineFrame = (client?: Client) => client?.type === 'window' && client.frameType === 'nested' &&
    (client.url === 'about:srcdoc' || client.url === 'about:blank');
// Classic workers must import scripts during installation.
let compatLoadError: unknown;
if (scriptUrl.search !== '?basic') {
    try { importScripts(new URL('compiler.js', compatBase).href); }
    catch (error) { compatLoadError = error; }
    try { importScripts(new URL('rewriter.js', compatBase).href); }
    catch (error) { console.warn('[WASM]', error); }
}
const canonicalCachePrefix = 'proxy-toolkit-canonical:' + encodeURIComponent(self.registration.scope) + ':';

// Persist redirect targets across restarts without caching bodies or digests.
async function rememberCanonicalResource(event: FetchEvent, url: URL) {
    if (!event.clientId) return;
    const name = canonicalCachePrefix + event.clientId;
    if (!await caches.has(name)) {
        for (const key of await caches.keys()) {
            if (key.startsWith(canonicalCachePrefix) && !await self.clients.get(key.slice(canonicalCachePrefix.length))) {
                await caches.delete(key);
            }
        }
    }
    const cache = await caches.open(name);
    await cache.put(await firstRecord('resource', withoutFragment(url.href)), new Response(null));
}

function askDocument(client: Client | undefined, message: Query) {
    return client && new Promise<Reply>(resolve => {
        const channel = new MessageChannel();
        const end = (value: Reply) => { clearTimeout(timer); channel.port1.close(); resolve(value); };
        const timer = setTimeout(() => end(null), 3000);
        channel.port1.onmessage = e => end(e.data);
        channel.port1.onmessageerror = () => end(null);
        try { client.postMessage(message, [channel.port2]); }
        catch { end(null); }
    });
}

async function canonicalResource(event: FetchEvent): Promise<Resource> {
    const request = event.request, native = !!request.integrity;
    if (workerType(request.destination)) return { canonical: native, worker: true };
    const url = new URL(request.url);
    const client = event.clientId ? await self.clients.get(event.clientId) : undefined;
    // Inline frames have no bootstrap. Leave integrity checks to the browser.
    if (inlineFrame(client)) return { canonical: true, frame: true };
    if (workerType(client?.type) && request.destination === 'script') return { canonical: native, worker: true };
    if (!event.clientId || (client && client.type !== 'window')) return { canonical: native };
    const modulePossible = corsScript(request);
    // FetchEvent may omit integrity metadata held by the HTML loader.
    const reply = await askDocument(client, { type: 'PT_CANONICAL_RESOURCE', urls: [request.url],
        modulePossible, integrity: request.integrity, destination: request.destination });
    const wrapped = !!reply && typeof reply === 'object' && 'canonical' in reply;
    const decision = wrapped ? reply.canonical : reply;
    const inspect = wrapped && reply.inspect ? client : undefined;
    if (modulePossible && !native && url.origin === self.location.origin &&
        decision && typeof decision === 'object' && 'integrity' in decision && typeof decision.integrity === 'string' && decision.integrity.trim()) return { canonical: decision };
    if (decision === 'blocked' || (modulePossible && typeof decision !== 'boolean')) {
        throw new TypeError('Cannot establish import map integrity for this module URL');
    }
    if (!native && decision === false && url.origin === self.location.origin) {
        const name = canonicalCachePrefix + event.clientId;
        if (!await caches.has(name) ||
            !await caches.match(await firstRecord('resource', withoutFragment(url.href)), { cacheName: name })) {
            return { canonical: false, inspect, encoding: wrapped ? reply.encoding : undefined };
        }
    }
    return { canonical: true, inspect };
}

// The last valid response policy overrides the referring script's policy.
function moduleFetchOptions(request: Request, response: Response) {
    const options: ModuleFetch = {};
    if (corsScript(request) && request.credentials === 'include') options.credentials = 'include';
    let policy = request.referrerPolicy;
    const header = response.headers.get('referrer-policy');
    if (header) for (const part of header.toLowerCase().split(',')) {
        const value = part.trim();
        if (!value) continue;
        try { policy = new Request(request.url, { referrerPolicy: value as ReferrerPolicy }).referrerPolicy; }
        catch {}
    }
    if (policy) options.referrerPolicy = policy;
    return options;
}

function prepareImports(client: Client, request: Request, options: ModuleFetch, urls?: string[]) {
    if (!urls?.length) return;
    return askDocument(client, { type: 'PT_MODULE_IMPORTS', referrer: request.url, urls, ...options });
}

let strategy: Configuration['strategy'] = 'none';
let decodeDepth = 0;
let slashExtraDecoding = false;
let urlTemplate = '';
let wsFallback = false;

const FIRST_CACHE = 'proxy-toolkit-first-navigation-v1';
const documentHeader = 'X-Proxy-Toolkit-Document';
const documentKey = self.registration.scope + '?__pt_document=';
const applicationClients = new Set<string>();
let nextDocumentSweep = 0;

function standardEntry() {
    const port = extractPortFromScope(scope, urlTemplate);
    return port && new URL(`./proxy/${port}/`, scriptUrl).pathname === scope;
}

function bridgeEndpoint(policy = '') {
    // Keep native CSP checks when HTTP and WebSocket policies may differ.
    if (!wsFallback || /(?:^|[;,])\s*(?:connect-src|default-src)(?=[\s;,]|$)/i.test(policy)) return null;
    const port = extractPortFromScope(scope, urlTemplate);
    return port ? new URL(`./proxy/${port}`, scriptUrl).href : null;
}

// A navigation may commit before its client becomes visible.
async function sweepDocuments(cache: Cache, now: number) {
    const expired = (await cache.keys()).filter(key => key.url.startsWith(documentKey) &&
        Number(key.headers.get('X-Proxy-Check-After')) < now);
    for (const key of expired) {
        const id = decodeURIComponent(key.url.slice(documentKey.length));
        if (!await self.clients.get(id)) {
            applicationClients.delete(id);
            await cache.delete(key);
        }
    }
}

// Only marked application responses opt in. The gateway still controls access.
async function applicationDocument(event: FetchEvent, response: Response) {
    if (!standardEntry()) return true;
    if (response.headers.get(documentHeader) !== 'application') return false;
    const id = event.resultingClientId;
    if (id && response.body !== null && !nullBody(event.request, response) &&
        !/^\s*attachment(?:\s*;|\s*$)/i.test(response.headers.get('content-disposition') || '')) {
        await rememberApplicationClient(event, id);
    }
    return true;
}

async function rememberApplicationClient(event: FetchEvent, id: string) {
    const cache = await caches.open(FIRST_CACHE);
    const now = Date.now();
    const key = new Request(documentKey + encodeURIComponent(id), {
        headers: { 'X-Proxy-Check-After': String(now + 60000) }
    });
    await cache.put(key, new Response(null));
    applicationClients.add(id);
    if (now >= nextDocumentSweep) {
        nextDocumentSweep = now + 60000;
        event.waitUntil(sweepDocuments(cache, now));
    }
}

async function isApplicationClient(event: FetchEvent) {
    const id = event.clientId;
    if (!id || event.request.mode === 'navigate' || !standardEntry() || applicationClients.has(id)) return true;
    const cache = await caches.open(FIRST_CACHE);
    if (await cache.match(documentKey + encodeURIComponent(id))) {
        applicationClients.add(id);
        return true;
    }
    // Confirm inline frames and blob workers with their creating page.
    if (strategy !== 'root') return false;
    const client = await self.clients.get(id);
    const frame = inlineFrame(client);
    if (!client || !frame && !(workerType(client.type) && client.url.startsWith('blob:'))) return false;
    const windows = await self.clients.matchAll({ type: 'window' });
    const owners = await Promise.all(windows.map(async page => {
        if (inlineFrame(page)) return false;
        if (!applicationClients.has(page.id) && !await cache.match(documentKey + encodeURIComponent(page.id))) return false;
        const entries = await askDocument(page, { type: frame ? 'PT_FRAME_CLIENTS' : 'PT_BLOB_WORKERS' });
        return Array.isArray(entries) && entries.includes(frame ? id : client.url);
    }));
    if (!owners.includes(true)) return false;
    await rememberApplicationClient(event, id);
    return true;
}

async function firstRecord(kind: "offer" | "visit" | "resource", identity: string) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity));
    return self.registration.scope + '?__pt_' + kind + '=' + Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}
let configurationError: unknown;
let configurationQueue: Promise<unknown> = restoreConfiguration().catch(error => {
    configurationError = error;
});

function currentConfiguration(): Configuration {
    return { strategy, decodeDepth, slashExtraDecoding, urlTemplate, wsFallback };
}

function applyConfiguration(config: Configuration) {
    ({ strategy, decodeDepth, slashExtraDecoding, urlTemplate, wsFallback } = config);
}

async function restoreConfiguration() {
    const cache = await caches.open(CONFIG_CACHE);
    const response = await cache.match(self.registration.scope);
    applyConfiguration(normalizeConfiguration(response ? await response.json() : {}));
    configurationError = undefined;
}

async function awaitConfiguration(pending = configurationQueue) {
    await pending;
    if (configurationError) throw configurationError;
}

function extractPortFromScope(scopePath: string, template: string) {
    if (!template) return null;
    let tplPath = template;
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(template)) {
        try { tplPath = new URL(template).pathname; } catch (e) { return null; }
    }
    const escaped = tplPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regexStr = escaped.replace('\\{\\{port\\}\\}', '(\\d+)');
    const match = scopePath.match(new RegExp('^' + regexStr));
    if (match && match[1]) {
        const port = parseInt(match[1]);
        if (port > 0 && port <= 65535) return port;
    }
    return null;
}

function longestCommonPathSegments(path1: string, path2: string) {
    if (path1 === path2) {
        return path1;
    }

    const segments1 = path1.split('/').filter(s => s !== '');
    const segments2 = path2.split('/').filter(s => s !== '');

    let commonSegments = [];
    const minLength = Math.min(segments1.length, segments2.length);

    for (let i = 0; i < minLength; i++) {
        if (segments1[i] === segments2[i]) {
            commonSegments.push(segments1[i]);
        } else {
            break;
        }
    }

    if (commonSegments.length === 0) {
        return '/';
    }

    const result = '/' + commonSegments.join('/');

    if (path1.endsWith('/') && commonSegments.length === segments1.length) {
        return result + '/';
    }

    return result;
}

async function buildFetchInit(event: FetchEvent, { envelope = false } = {}) {
    const { method, cache, keepalive, referrer, referrerPolicy, signal, integrity } = event.request;
    const init: RequestInit & { method: string; headers: Headers } = {
        method, cache, keepalive, referrer, referrerPolicy, signal,
        headers: new Headers(event.request.headers),
        // Only the browser can initiate a navigation request.
        mode: event.request.mode === 'navigate' ? 'same-origin' : event.request.mode,
        credentials: event.request.credentials,
        redirect: event.request.redirect
    };
    // The outer request checks integrity after any redirect envelope.
    if (!envelope) init.integrity = integrity;
    if (event.request.method !== 'GET' && event.request.method !== 'HEAD') {
        // Some browsers expose bytes without a body stream.
        const body = await event.request.arrayBuffer();
        if (body.byteLength || event.request.body) init.body = body;
    }
    return init;
}

function nullBody(request: Request, response: Response) {
    return request.method === 'HEAD' || [204, 205, 304].includes(response.status);
}

function copyReadableResponse(response: Response, request: Request) {
    return new Response(nullBody(request, response) ? null : response.body, {
        status: response.status, statusText: response.statusText, headers: response.headers
    });
}

function tunnelURL(browserURL: URL, method: string) {
    const port = extractPortFromScope(scope, urlTemplate);
    if (!port) throw new Error('Cannot resolve tunnel port from scope');
    let remainder = browserURL.pathname.slice(scope.endsWith('/') ? scope.length - 1 : scope.length);
    if (!remainder.startsWith('/')) remainder = '/' + remainder;
    remainder += querySuffix(browserURL);
    const url = new URL(`./proxy/${port}`, scriptUrl);
    url.searchParams.set('u', remainder);
    if (needsMethodOverride(method)) url.searchParams.set('m', method);
    return url;
}

const needsMethodOverride = (method: string) => !['GET', 'HEAD', 'POST'].includes(method);
const methodRedirectHeader = 'X-Proxy-Toolkit-Redirect';
// A fragment survives the redirect but stays off the wire and out of Response.url.
const methodTag = (event: FetchEvent) => event.clientId ? '#~pt-redirect.' + encodeURIComponent(event.clientId) : '';

function methodContinuation(event: FetchEvent) {
    if (event.request.destination) return null;
    const tag = methodTag(event);
    return tag && event.request.url.endsWith(tag) ? event.request.url.slice(0, -tag.length) : null;
}

// Let Fetch apply redirect rules for methods, bodies and CORS.
async function fetchWithBrowserRedirects(event: FetchEvent, transportURL: URL, uri: string, port: number,
    continuation: string | null, root: Resource & { address?: AddressSpace; browserURL?: URL } = {}) {
    const { address, canonical, browserURL, worker, frame } = root;
    const resource = address && (worker || canonical || corsScript(event.request));
    const init = await buildFetchInit(event, { envelope: true });
    if (needsMethodOverride(init.method)) init.method = 'POST';
    init.redirect = 'manual';
    // Resource requests negotiate redirects in the URL to preserve no-cors.
    if (!resource) init.headers.set(methodRedirectHeader, 'relay');
    if (worker && event.resultingClientId) init.headers.set('X-Proxy-Toolkit-Navigation', '1');
    const response = await fetch(transportURL, init);
    const restored = /^(301|302|303|307|308)(?: (.*))?$/.exec(response.headers.get(methodRedirectHeader) || '');
    if (response.status !== 202 || !restored) {
        // Clear the transport URL list for resources delivered unchanged.
        return response.status === 0 || (address && !continuation && !canonical && !worker) ? response : copyReadableResponse(response, event.request);
    }
    const headers = new Headers(response.headers);
    headers.delete(methodRedirectHeader);
    const location = headers.get('Location');
    if (location !== null) {
        const upstream = new URL('http://localhost:' + port + uri);
        let protectedTarget: URL | undefined;
        try {
            const target = new URL(location, upstream);
            let next = new URL(location, self.location.origin + uri);
            const same = (url: URL, origin: string) => ['http:', 'https:'].includes(url.protocol) &&
                url.origin === origin && !url.username && !url.password;
            const local = same(target, upstream.origin) ? target : address && same(next, self.location.origin) ? next : null;
            const tag = local && !resource ? methodTag(event) : '';
            if (local) {
                const path = local.href.slice(local.origin.length);
                const logical = worker || frame ? !event.request.url.startsWith(self.registration.scope) : corsScript(event.request);
                if (resource && logical) next = new URL(self.location.origin + path);
                else next = address && tag ? address.appTransport(self.location.origin + path) : new URL(self.registration.scope + path.slice(1));
            }
            if (!next.href.includes('#')) {
                const source = continuation || browserURL?.href || event.request.url, hash = source.indexOf('#');
                if (hash >= 0) next.hash = source.slice(hash);
                else if (!local && continuation) next.hash = '#';
            }
            headers.set('Location', next.href + tag);
            if (local && canonical && !worker && !frame) protectedTarget = next;
        } catch {}
        // A signed request must not pin a later independent import.
        if (protectedTarget && !event.request.integrity) await rememberCanonicalResource(event, protectedTarget);
    }
    return new Response(response.body, { status: Number(restored[1]), statusText: restored[2] || '', headers });
}

const SubpathHandler = {
    handleFetch(event: FetchEvent) {
        const url = new URL(event.request.url);

        let finalPathname = url.pathname;
        let needsProcessing = false;

        if (decodeDepth > 0 && hasEncodedChars(finalPathname)) {
            finalPathname = encodeProxyPath(finalPathname, decodeDepth);
            needsProcessing = true;
        }

        const commonPath = longestCommonPathSegments(scope, finalPathname);
        if (commonPath !== scope) {
            finalPathname = finalPathname.replace(commonPath, scope);
            needsProcessing = true;
        }

        if (!needsProcessing) return;

        url.pathname = finalPathname;
        const correctedUrl = url.href;

        return (async () => {
            const init = await buildFetchInit(event);
            // Relative imports resolve against the final response URL.
            return await fetch(correctedUrl, init);
        })();
    }
};

const TunnelHandler = {
    handleFetch(event: FetchEvent) {
        const continuation = methodContinuation(event);
        const url = new URL(continuation || event.request.url);

        if (!continuation && /\/proxy\/\d+$/.test(url.pathname)) {
            return;
        }

        const pathname = url.pathname;
        const override = needsMethodOverride(event.request.method);
        const commonPath = longestCommonPathSegments(scope, pathname);
        const pathIncomplete = commonPath !== scope;

        if (!pathIncomplete && !hasEncodedChars(pathname) && !override && !continuation) {
            return;
        }

        const port = extractPortFromScope(scope, urlTemplate);
        if (!port) {
            console.error('[Tunnel] Cannot resolve port:', scope, urlTemplate);
            return;
        }

        // Encode only the tunnel envelope. Keep the application query intact.
        url.pathname = pathIncomplete ? pathname.replace(commonPath, scope) : pathname;
        const proxyUrl = tunnelURL(url, event.request.method);

        if (override || continuation) return fetchWithBrowserRedirects(event, proxyUrl, proxyUrl.searchParams.get('u')!, port, continuation);

        return (async () => {
            const init = await buildFetchInit(event);
            const response = await fetch(proxyUrl, init);
            // Opaque and redirected responses must retain their identity.
            if (response.redirected || response.status === 0) return response;

            // A fresh response restores the original request URL as the resource base.
            return copyReadableResponse(response, event.request);
        })();
    }
};

let navigationInterceptorPromise: Promise<string> | undefined;

function loadNavigationInterceptor() {
    if (!navigationInterceptorPromise) {
        const url = new URL('./navigation_interceptor.js', scriptUrl.href).href;
        navigationInterceptorPromise = fetch(url).then(response => {
            if (!response.ok) throw new Error(`HTTP ${response.status}: ${response.statusText}`);
            return response.text();
        }).catch(error => {
            navigationInterceptorPromise = undefined;
            throw error;
        });
    }
    return navigationInterceptorPromise;
}

self.addEventListener('install', (event) => {
    event.waitUntil(
        (async () => {
            await loadNavigationInterceptor();
            await self.skipWaiting();
        })()
    );
});

self.addEventListener('activate', (event) => {
    // The previous worker may have changed configuration during installation.
    configurationQueue = configurationQueue.then(restoreConfiguration).catch(error => {
        configurationError = error;
    });
    event.waitUntil(awaitConfiguration().then(() => self.clients.claim()));
});

self.addEventListener('message', (event) => {
    if (event.data?.type === 'PT_FRAME_ID') {
        event.ports[0]?.postMessage(event.source && 'id' in event.source ? event.source.id : undefined);
        return;
    }
    if (!['CONFIGURE', 'INITIALIZE', 'GET_CONFIG'].includes(event.data?.type)) return;
    const replyPort = event.ports?.[0];
    const message: Command = event.data;
    const reply = (value: Configuration | Acknowledgement) => replyPort?.postMessage(value);
    const operation = configurationQueue.then(async () => {
        if (message.type === 'GET_CONFIG') {
            if (configurationError) throw configurationError;
            reply(currentConfiguration());
            return;
        }

        if (!message.data?.strategy) throw new TypeError('Missing proxy strategy');
        const config = normalizeConfiguration(message.data);
        const initialize = message.type === 'INITIALIZE';
        if (initialize && message.visit && /^[\w-]{22}$/.test(message.visit)) {
            if (!event.source || !('type' in event.source) || event.source.type !== 'window' || !event.source.url.startsWith(self.registration.scope)) throw new Error('Invalid startup client');
            const cache = await caches.open(FIRST_CACHE);
            const now = Date.now();
            for (const old of await cache.keys()) {
                const expires = old.headers.get('X-Proxy-Expires');
                if (expires && Number(expires) < now) await cache.delete(old);
            }
            await cache.put(new Request(await firstRecord('offer', message.visit), {
                headers: { 'X-Proxy-Expires': String(now + 86400000) }
            }), new Response(event.source.id));
        }
        if (initialize && !configurationError && strategy !== 'none') {
            reply({ ok: true });
            return;
        }
        if (config.strategy === 'root' && (compatLoadError || typeof ProxyToolkitCompat === 'undefined')) {
            throw new Error('Root compatibility compiler is unavailable');
        }
        const changed = JSON.stringify(config) !== JSON.stringify(currentConfiguration());
        const cache = await caches.open(CONFIG_CACHE);
        if (config.strategy === 'none') {
            await cache.delete(self.registration.scope);
        } else {
            await cache.put(self.registration.scope, new Response(JSON.stringify(config)));
        }
        applyConfiguration(config);
        configurationError = undefined;
        if (config.strategy === 'none') await self.registration.unregister();
        reply({ ok: true });
        return changed && !initialize;
    });
    configurationQueue = operation.catch(error => {
        console.error('[SW] Configuration failed:', error);
        reply({ ok: false, error: String(error) });
    });
    event.waitUntil(configurationQueue.then(async changed => {
        if (!changed) return;
        const clients = await self.clients.matchAll({ type: 'window' }).catch(() => []);
        await Promise.all(clients.map(client => client.navigate(client.url).catch(() => {})));
    }));
});

self.addEventListener('fetch', event => {
    const urlStr = event.request.url;
    if (!(urlStr.startsWith('http://') || urlStr.startsWith('https://'))) {
        return;
    }
    const url = new URL(urlStr);
    if (url.origin !== self.location.origin) {
        // Preserve request mode, credentials and destination for external CSS resources.
        const marked = event.clientId && event.request.method === 'GET' && typeof ProxyToolkitCompat !== 'undefined' &&
            ProxyToolkitCompat.readStyleResource(urlStr, event.clientId);
        if (marked) event.respondWith(Response.redirect(marked.clean, 307));
        else if (event.clientId && corsScript(event.request)) {
            event.respondWith(awaitConfiguration(configurationQueue).then(async () => {
                if (strategy === 'root' && await isApplicationClient(event)) await canonicalResource(event);
                return fetch(event.request);
            }));
        }
        return;
    }
    if (event.request.method === 'POST' && new URL(urlStr).search === '?__pt_start=bind' &&
        event.request.headers.has('X-Proxy-Toolkit-Start')) return;

    // Register respondWith synchronously, even while restoring configuration.
    const pending = configurationQueue;
    const response = awaitConfiguration(pending).then(async () => {
        if (event.request.mode === 'navigate' && event.request.method === 'GET' && event.resultingClientId) {
            return firstNavigation(event);
        }
        if (strategy !== 'none' && !await isApplicationClient(event)) return fetch(event.request);
        // Bridge requests already target the gateway endpoint.
        if (wsFallback && event.request.headers.has('X-Proxy-Toolkit-Bridge') &&
            url.origin + url.pathname === bridgeEndpoint() && url.searchParams.get('ws') === '1' &&
            ['GET', 'POST'].includes(event.request.method)) {
            return fetch(event.request);
        }
        return handleFetch(event);
    });
    event.respondWith(response);
});

function documentProof(owner: Client, id: string) {
    return new Promise<string>((resolve, reject) => {
        const channel = new MessageChannel();
        const end = (proof: unknown) => {
            clearTimeout(timer);
            channel.port1.close();
            if (typeof proof === 'string' && /^[\w-]{43}$/.test(proof)) resolve(proof);
            else reject(new Error('Initial document is unavailable'));
        };
        const timer = setTimeout(() => end(null), 5000);
        channel.port1.onmessage = e => end(e.data);
        channel.port1.onmessageerror = () => end(null);
        try { owner.postMessage({ type: 'FIRST_DOCUMENT', id } satisfies FirstDocument, [channel.port2]); } catch { end(null); }
    });
}

// Redirects share a client ID. The server validates the visit.
async function firstNavigation(event: FetchEvent) {
    const url = new URL(event.request.url), client = event.resultingClientId;
    const cache = await caches.open(FIRST_CACHE);
    const key = await firstRecord('visit', client);
    const start = /[?&]__pt_visit=([\w-]{22})$/.exec(url.search);
    if (start?.[1]) {
        const id = start[1];
        const offerKey = await firstRecord('offer', id);
        const offer = await cache.match(offerKey);
        if (offer) {
            url.search = url.search.slice(0, start.index);
            const owner = await self.clients.get(await offer.text());
            if (owner && withoutFragment(owner.url) !== withoutFragment(url.href)) return handleFetch(event);
            let receipt = '';
            if (owner) {
                try {
                    const proof = await documentProof(owner, id);
                    const bound = await fetch(self.registration.scope + '?__pt_start=bind', { method: 'POST', cache: 'no-store', redirect: 'error',
                        headers: { 'X-Proxy-Toolkit-Start': proof, 'X-Proxy-Toolkit-Visit-Client': client } });
                    if (bound.ok && await bound.text() === id) receipt = id;
                } catch {}
            }
            await cache.put(new Request(key, { headers: { 'X-Proxy-Expires': String(Date.now() + 86400000) } }), new Response(receipt));
            await cache.delete(offerKey);
            return Response.redirect(url.href, 307);
        }
    }
    const pending = await cache.match(key);
    if (!pending) return handleFetch(event);
    const receipt = await pending.text();
    const result = receipt ? await handleFetch(event, receipt) : new Response('Initial response expired. Reload the page.', {
        status: 410, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }
    });
    event.waitUntil(Promise.resolve(event.handled).then(() => cache.delete(key), () => {}));
    return result;
}

function markFirstRequest(headers: Headers, event: FetchEvent, visit?: string) {
    if (visit) {
        headers.set('X-Proxy-Toolkit-Resume', visit);
        headers.set('X-Proxy-Toolkit-Visit-Client', event.resultingClientId);
    }
}

function handleFetch(event: FetchEvent, visit?: string) {
    if (strategy === 'root') return handleRootFetch(event, visit);
    if (event.request.mode === 'navigate') {
        return (async () => {
            const init = await buildFetchInit(event);
            if (visit || standardEntry()) init.cache = 'no-store';
            init.headers.set('X-Proxy-Toolkit-Navigation', '1');
            markFirstRequest(init.headers, event, visit);
            const response = await fetch(event.request.url, init);
            if (response.status === 0 || !await applicationDocument(event, response)) return response;
            if (strategy === 'none' || !response.ok || !(response.headers.get('content-type') || '').includes('text/html')) return response;
            return injectNavigationInterceptor(response, event.request);
        })();
    }
    if (strategy === 'none') return fetch(event.request);

    if (strategy === 'tunnel') {
        return TunnelHandler.handleFetch(event) || fetch(event.request);
    } else if (strategy === 'subpath') {
        return SubpathHandler.handleFetch(event) || fetch(event.request);
    } else if (strategy === 'hybrid') {
        const url = new URL(event.request.url);
        const pathname = url.pathname;

        if (needsMethodOverride(event.request.method) || methodContinuation(event) || (slashExtraDecoding && /%2F/i.test(pathname))) {
            return TunnelHandler.handleFetch(event) || fetch(event.request);
        } else {
            return SubpathHandler.handleFetch(event) || fetch(event.request);
        }
    }
    return fetch(event.request);
}

async function handleRootFetch(event: FetchEvent, visit?: string) {
    const request = event.request;
    if (request.destination === 'script' && bootstrapURLs.includes(request.url)) return fetch(request);
    if (compatLoadError || typeof ProxyToolkitCompat === 'undefined') {
        return new Response('Root mode compiler unavailable.', { status: 503 });
    }

    const address = ProxyToolkitCompat.createAddressSpace(self.registration.scope);
    const markedTarget = event.clientId && (request.destination === 'style' || corsScript(request)
        ? address.resolveRelativeImport(request.url, event.clientId)
        : address.resolveStyleResource(request.url, event.clientId));
    const continuation = methodContinuation(event);
    const browserURL = continuation ? new URL(address.toPhysical(address.fromResponse(continuation))) : markedTarget || new URL(request.url);
    // Workers use the native module graph without the page runtime.
    const resource: Resource = workerType(request.destination) || request.destination === 'script' || request.destination === 'style'
        ? await canonicalResource(event) : {};
    const { canonical, inspect, worker, frame } = resource;
    // Worker imports already resolve against the worker entry.
    if ((corsScript(request) && !worker && !frame && !markedTarget) || !browserURL.pathname.startsWith(scope)) browserURL.pathname = scope + browserURL.pathname.slice(1);
    const tunnel = slashExtraDecoding && /%2F/i.test(browserURL.pathname);
    let transportURL = tunnel ? tunnelURL(browserURL, request.method) : new URL(browserURL);
    if (!tunnel) transportURL.pathname = encodeProxyPath(transportURL.pathname, decodeDepth);
    const port = extractPortFromScope(scope, urlTemplate);
    const entry = port ? new URL(`./proxy/${port}`, scriptUrl).pathname : '';
    const appTransport = entry && entry + '/' === scope;
    const contextual = appTransport || decodeDepth > 0 || slashExtraDecoding;
    // Keep navigation URLs visible to gateways that build login redirects.
    const publicNavigation = appTransport && request.mode === 'navigate' && request.method === 'GET' && !visit && !tunnel &&
        transportURL.href === request.url && !scope.includes(';');
    // Import map scopes depend on the final module URL.
    const relay = typeof canonical !== 'object' && (worker || canonical || corsScript(request));
    const override = contextual && needsMethodOverride(request.method);
    if (appTransport && !publicNavigation) {
        transportURL = address.appTransport(address.fromPhysical(browserURL.href), {
            depth: decodeDepth, slash: slashExtraDecoding, navigate: request.mode === 'navigate', relay,
            ...(visit && { first: visit }), ...(override && { method: request.method })
        });
    } else if (!publicNavigation && (contextual || (relay && port))) {
        if (!port) throw new Error('Cannot resolve root proxy port from scope');
        if (relay) transportURL = new URL(`./proxy/${port}`, scriptUrl);
        transportURL = ProxyToolkitCompat.withRootContext(transportURL, {
            scope, entry,
            uri: '/' + browserURL.pathname.slice(scope.length) + querySuffix(browserURL),
            depth: decodeDepth, slash: slashExtraDecoding, navigate: request.mode === 'navigate',
            ...(override ? { method: request.method } : {}), ...(relay ? { relay: true } : {})
        });
    }
    let response;
    if (canonical && typeof canonical === 'object') {
        // When CSP blocks a base URL, verify the original bytes in one fetch.
        // An internal redirect could skip the target's integrity policy.
        const init = await buildFetchInit(event);
        init.integrity = canonical.integrity;
        init.redirect = 'error';
        return copyReadableResponse(await fetch(transportURL, init), request);
    }
    if (override || continuation || (relay && port)) {
        if (!port) throw new Error('Cannot resolve redirect port from scope');
        response = await fetchWithBrowserRedirects(event, transportURL,
            '/' + browserURL.pathname.slice(scope.length) + querySuffix(browserURL), port, continuation, { address, browserURL, ...resource });
        if (worker && event.resultingClientId && response.ok && !await applicationDocument(event, response)) return response;
        if (inspect && request.integrity && response.ok && response.body &&
            /(?:java|ecma)script/i.test(response.headers.get('content-type') || '')) {
            try {
                const urls = await ProxyToolkitCompat.protectedImports(response, request.integrity, request.url);
                await prepareImports(inspect, request, moduleFetchOptions(request, response), urls);
            } catch {}
        }
        // Relative imports from blob workers already use application URLs.
        if (override || continuation || canonical || !response.ok || (worker && !request.url.startsWith(self.registration.scope))) return response;
    } else if (canonical) {
        return transportURL.href === request.url ? fetch(request) : fetch(transportURL, await buildFetchInit(event));
    } else if (transportURL.href === request.url && request.mode !== 'navigate') {
        response = await fetch(request);
    } else {
        const init = await buildFetchInit(event);
        if (visit || (appTransport && request.mode === 'navigate')) init.cache = 'no-store';
        markFirstRequest(init.headers, event, visit);
        if (publicNavigation) init.headers.set('X-Proxy-Toolkit-Navigation', scope);
        else if (!contextual && request.mode === 'navigate') init.headers.set('X-Proxy-Toolkit-Navigation', '1');
        response = await fetch(transportURL.href, init);
    }
    if (response.status === 0) return response;
    if (request.mode === 'navigate' && !await applicationDocument(event, response)) return response;
    // Unwrap transport metadata only once, even for identically named application parameters.
    const deliverResponse = () => !contextual && !response.redirected && transportURL.href !== request.url
        ? copyReadableResponse(response, request) : response;
    if (nullBody(request, response) || response.body === null ||
        /^\s*attachment(?:\s*;|\s*$)/i.test(response.headers.get('content-disposition') || '')) return deliverResponse();

    const type = (response.headers.get('content-type') || '').toLowerCase();
    const html = request.mode === 'navigate' && type.includes('text/html');
    const script = (worker || request.destination === 'script') && /(?:java|ecma)script/.test(type);
    const style = request.destination === 'style' && type.includes('text/css');
    if (!html && (!response.ok || (!script && !style))) return deliverResponse();

    const options: RewriteOptions = {
        scope: self.registration.scope,
        url: (response.redirected ? address.fromResponse(response.url) : address.fromPhysical(browserURL.href)).href,
        runtimeModuleURL: bootstrapURL('runtime.mjs'),
        contentSecurityPolicy: response.headers.get('content-security-policy') || ''
    };
    try {
        let body: BodyInit;
        if (html) {
            const escape = (value: string) => value.replace(/[&<>"']/g, char => ({
                '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
            })[char] ?? char);
            const canonical = new Set<string>();
            const classic: [string, boolean, string][] = [];
            let encoding: string | undefined;
            let importMaps: unknown[] | undefined, mapPolicy: unknown;
            const documentOptions: DocumentOptions = {
                ...options, styleClient: event.resultingClientId || '',
                onEncoding: label => { if (label !== 'utf-8') encoding = label; },
                onClassic: (url, cors, charset) => classic.push([url, cors, charset || '']),
                onCanonical: ref => canonical.add(ref),
                onImportMaps(maps, policy) { importMaps = maps; mapPolicy = policy; },
                bootstrap
            };
            const integrityPolicy = response.headers.has('Integrity-Policy') || response.headers.has('Integrity-Policy-Report-Only');
            const sri = (name: keyof typeof ptBootstrapSRI) => integrityPolicy ? ` crossorigin="anonymous" integrity="${ptBootstrapSRI[name]}"` : '';
            if (integrityPolicy) documentOptions.runtimeModuleIntegrity = ptBootstrapSRI.module;
            function bootstrap() {
                const config = escape(JSON.stringify({ scope: options.scope, runtimeModuleURL: options.runtimeModuleURL,
                    bridge: bridgeEndpoint(options.contentSecurityPolicy),
                    styleClient: documentOptions.styleClient, appTransport: !!appTransport, canonical: [...canonical],
                    importMaps, mapPolicy, encoding, classic: classic.length ? classic : undefined }));
                return `<script data-pt-internal${sri('compiler')} src="${bootstrapURL('compiler.js')}"></script>` +
                    `<script data-pt-internal${sri('runtime')} src="${bootstrapURL('runtime.js')}" data-config="${config}"></script>`;
            }
            body = await ProxyToolkitCompat.rewriteHTMLResponse(response, documentOptions);
        } else if (worker) {
            body = ProxyToolkitCompat.rewriteWorkerImports(await response.text(), address, options.url);
        } else if (script) {
            // A CORS script can be classic or a module at the same URL.
            const moduleFetch = moduleFetchOptions(request, response);
            const source = corsScript(request) && !resource.encoding ? await response.text() :
                await ProxyToolkitCompat.resourceText(response, resource.encoding);
            const result = await compileScript(source, {
                ...options, sourceType: corsScript(request) ? 'auto' : 'script', moduleFetch
            }, request, response);
            body = result.body;
            if (inspect) await prepareImports(inspect, request, moduleFetch, result.imports);
        } else {
            body = ProxyToolkitCompat.rewriteCSS(await ProxyToolkitCompat.resourceText(response, resource.encoding, true), options);
        }
        const headers = new Headers(response.headers);
        headers.delete(documentHeader);
        for (const name of ['content-length', 'content-encoding', 'etag']) headers.delete(name);
        headers.set('content-type', type.split(';')[0] + '; charset=utf-8');
        return new Response(body, { status: response.status, statusText: response.statusText, headers });
    } catch (error) {
        console.error('[Root compatibility]', options.url, error);
        return new Response('Root mode cannot process this page.', {
            status: 502, headers: { 'content-type': 'text/plain; charset=utf-8' }
        });
    }
}

async function injectNavigationInterceptor(response: Response, request: Request) {
    try {
        const interceptor = await loadNavigationInterceptor();
        const htmlText = await response.text();

        const config = { scopeBase: scope, bridge: bridgeEndpoint(response.headers.get('Content-Security-Policy') || '') };

        const scriptTag = `<script>
window._NavigationInterceptorConfig = ${JSON.stringify(config).replaceAll('<', '\\u003c')};
${interceptor}
</script>`;

        let modifiedHTML;

        const headMatch = htmlText.match(/<head(\s[^>]*)?>/);
        const htmlMatch = htmlText.match(/<html(\s[^>]*)?>/);
        if (headMatch) {
            const insertPos = headMatch.index! + headMatch[0].length;
            modifiedHTML = htmlText.slice(0, insertPos) + scriptTag + htmlText.slice(insertPos);
        }
        else if (htmlMatch) {
            const insertPos = htmlMatch.index! + htmlMatch[0].length;
            const headSection = `<head>${scriptTag}</head>`;
            modifiedHTML = htmlText.slice(0, insertPos) + headSection + htmlText.slice(insertPos);
        }
        else {
            const navPath = new URL(request.url).pathname;
            console.warn(`[SW] Cannot inject navigation script into ${navPath}`);
            return response;
        }

        return new Response(modifiedHTML, {
            status: response.status,
            statusText: response.statusText,
            headers: response.headers
        });

    } catch (error) {
        console.error(`[SW] Navigation injection failed:`, error);
        return response;
    }
}
