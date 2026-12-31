interface BridgeOptions {
  endpoint: string;
  base: () => string;
  request: typeof fetch;
  native?: typeof WebSocket;
  scope?: string | null;
  mount?: string;
}

type BridgeFrame =
  | { type: 'open'; protocol?: string }
  | { type: 'message'; msgType: 1 | 2; data: string }
  | { type: 'close'; code: number; reason?: string };

type Payload = Parameters<WebSocket['send']>[0];

function isBridgeFrame(frame: unknown): frame is BridgeFrame {
  if (!frame || typeof frame !== 'object' || !('type' in frame)) return false;
  switch (frame.type) {
    case 'open':
      return !('protocol' in frame) || typeof frame.protocol === 'string';
    case 'message':
      return 'msgType' in frame && (frame.msgType === 1 || frame.msgType === 2) &&
        'data' in frame && typeof frame.data === 'string';
    case 'close':
      return 'code' in frame && typeof frame.code === 'number' &&
        (!('reason' in frame) || typeof frame.reason === 'string');
    default:
      return false;
  }
}

export function bridgeWebSocket(options: BridgeOptions): typeof WebSocket {
  const { endpoint, base, request, native = WebSocket, scope, mount } = options;
  const headers = { 'X-Proxy-Toolkit-Bridge': scope || '1' };
  const text = new TextEncoder();
  async function fetchBridge(url: URL, signal: AbortSignal, body?: BodyInit, type?: string) {
    const response = await request(url.href, {
      method: body === undefined ? 'GET' : 'POST', body: body ?? null, signal,
      credentials: 'same-origin', redirect: 'error', cache: 'no-store',
      headers: type ? { ...headers, 'Content-Type': type } : headers
    });
    if (!response.ok) throw new Error('WebSocket bridge failed');
    return response;
  }

  class Socket extends EventTarget implements WebSocket {
    // Constants come from the native prototype. Event handlers are installed below.
    declare readonly CONNECTING: 0;
    declare readonly OPEN: 1;
    declare readonly CLOSING: 2;
    declare readonly CLOSED: 3;
    declare onopen: WebSocket['onopen'];
    declare onmessage: WebSocket['onmessage'];
    declare onerror: WebSocket['onerror'];
    declare onclose: WebSocket['onclose'];

    #url: URL;
    #protocol = '';
    #state: WebSocket['readyState'] = native.CONNECTING;
    #binaryType: BinaryType = 'blob';
    #pending = 0;
    #post = new URL(endpoint);
    #queue = Promise.resolve();
    #abort = new AbortController();
    #timer?: ReturnType<typeof setTimeout>;

    constructor(url: URL, protocols: string[]) {
      super();
      this.#url = url;
      this.#post.searchParams.set('ws', '1');
      this.#post.searchParams.set('sid', crypto.randomUUID());
      const open = new URL(this.#post);
      open.searchParams.set('u', url.href.slice(url.origin.length));
      if (protocols.length) open.searchParams.set('subprotocols', JSON.stringify(protocols));
      this.#read(open).catch(() => this.#finish());
    }

    get url() { return this.#url.href; }
    get protocol() { return this.#protocol; }
    get extensions() { return ''; }
    get readyState() { return this.#state; }
    get bufferedAmount() { return this.#pending; }
    get binaryType() { return this.#binaryType; }
    set binaryType(value: BinaryType) {
      if (value === 'blob' || value === 'arraybuffer') this.#binaryType = value;
    }

    async #read(url: URL) {
      // Use fetch to prevent EventSource from reopening the upstream socket.
      const response = await fetchBridge(url, this.#abort.signal);
      if (!response.body || !response.headers.get('content-type')?.startsWith('text/event-stream')) return this.#finish();
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = '';
      while (this.#state !== native.CLOSED) {
        const { done, value } = await reader.read();
        if (done) return this.#finish();
        buffer += value;
        let end;
        while ((end = buffer.indexOf('\n\n')) >= 0) {
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          if (!line.startsWith('data: ')) continue;
          const frame: unknown = JSON.parse(line.slice(6));
          if (!isBridgeFrame(frame)) return this.#finish();
          if (frame.type === 'open' && this.#state === native.CONNECTING) {
            this.#protocol = frame.protocol || '';
            this.#state = native.OPEN;
            this.dispatchEvent(new Event('open'));
          } else if (frame.type === 'message' && this.#state === native.OPEN) {
            const bytes = Uint8Array.fromBase64 ? Uint8Array.fromBase64(frame.data) :
              Uint8Array.from(atob(frame.data), c => c.charCodeAt(0));
            const data = frame.msgType === 1 ? new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes)
              : this.#binaryType === 'blob' ? new Blob([bytes]) : bytes.buffer;
            this.dispatchEvent(new MessageEvent('message', { data, origin: this.#url.origin }));
          } else if (frame.type === 'close') {
            return this.#finish(frame.code, frame.reason);
          }
        }
      }
    }

    #finish(code = 1006, reason = '') {
      if (this.#state === native.CLOSED) return;
      this.#state = native.CLOSED;
      clearTimeout(this.#timer);
      this.#abort.abort();
      if (code === 1006) this.dispatchEvent(new Event('error'));
      this.dispatchEvent(new CloseEvent('close', { code, reason, wasClean: code !== 1006 }));
    }

    send(input: Payload) {
      if (!arguments.length) throw new TypeError('Expected a message');
      if (this.#state === native.CONNECTING) throw new DOMException('Connecting', 'InvalidStateError');
      const binary = input instanceof Blob || input instanceof ArrayBuffer || ArrayBuffer.isView(input);
      // Snapshot only the bytes visible through the view.
      const data = binary ? new Blob([input]) : text.encode(String(input));
      const size = data instanceof Blob ? data.size : data.length;
      this.#pending += size;
      if (this.#state !== native.OPEN) return;
      this.#queue = this.#queue.then(async () => {
        await fetchBridge(this.#post, this.#abort.signal, data, binary ? 'application/octet-stream' : 'text/plain');
        this.#pending -= size;
      }).catch(() => this.#finish());
    }

    close(code?: number, reason = '') {
      if (code !== undefined) {
        code = Number(code) & 65535;
        if (code !== 1000 && (code < 3000 || code > 4999)) throw new DOMException('Invalid close code', 'InvalidAccessError');
      }
      reason = String(reason);
      if (text.encode(reason).length > 123) throw new DOMException('Close reason too long', 'SyntaxError');
      if (this.#state >= native.CLOSING) return;
      const connecting = this.#state === native.CONNECTING;
      this.#state = native.CLOSING;
      if (connecting) {
        this.#abort.abort();
        queueMicrotask(() => this.#finish());
        return;
      }
      const url = new URL(this.#post);
      url.searchParams.set('action', 'close');
      this.#queue.then(async () => {
        this.#timer = setTimeout(() => this.#finish(), 10000);
        await fetchBridge(url, this.#abort.signal, JSON.stringify({ code, reason }), 'application/json');
      }).catch(() => this.#finish());
    }
  }

  // Keep event properties independent of addEventListener.
  for (const type of ['open', 'message', 'error', 'close'] as const) {
    const handlers = new WeakMap<Socket, (this: Socket, event: Event) => void>();
    Object.defineProperty(Socket.prototype, 'on' + type, {
      configurable: true, enumerable: true,
      get(this: Socket) { return handlers.get(this) || null; },
      set(this: Socket, fn: EventListener | null) {
        if (handlers.has(this)) this.removeEventListener(type, dispatch);
        handlers.delete(this);
        if (typeof fn === 'function') {
          handlers.set(this, fn);
          this.addEventListener(type, dispatch);
        }
      }
    });
    function dispatch(this: Socket, event: Event) { handlers.get(this)?.call(this, event); }
  }

  const view = new Proxy(native, {
    construct(target, args: [url?: string | URL, protocols?: string | string[]], newTarget): WebSocket {
      if (!args.length) return Reflect.construct(target, args, newTarget);
      const raw = String(args[0]);
      const url = new URL(raw, base());
      if (url.protocol === 'http:') url.protocol = 'ws:';
      if (url.protocol === 'https:') url.protocol = 'wss:';
      const same = url.host === location.host && url.protocol === (location.protocol === 'https:' ? 'wss:' : 'ws:');
      if (!same || url.username || url.password || url.href.includes('#') ||
          document.querySelector('meta[http-equiv="Content-Security-Policy" i]')) {
        args[0] = raw;
        return Reflect.construct(target, args, newTarget);
      }
      if (mount && url.pathname.startsWith(mount)) url.pathname = '/' + url.pathname.slice(mount.length);
      const input = args[1];
      const protocols = input === undefined ? [] : typeof input === 'string' ? [input] : Array.from(input, String);
      if (new Set(protocols).size !== protocols.length || protocols.some(p => !/^[!#$%&'*+.^_|\x60~0-9A-Za-z-]+$/.test(p))) {
        throw new DOMException('Invalid WebSocket protocol', 'SyntaxError');
      }
      return new Socket(url, protocols);
    }
  });
  Object.setPrototypeOf(Socket.prototype, native.prototype);
  Object.defineProperty(Socket.prototype, 'constructor', { value: view });
  return view;
}
