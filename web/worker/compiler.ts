export interface RewriteOptions {
    scope: string;
    url: string;
    runtimeModuleURL: string;
    contentSecurityPolicy: string;
}

export type ModuleFetch = Pick<RequestInit, 'credentials' | 'referrerPolicy'>;

interface ScriptOptions extends RewriteOptions {
    sourceType: 'auto' | 'script';
    moduleFetch: ModuleFetch;
}

interface ScriptResult {
    source: string;
    body: string;
    imports: string[] | undefined;
    size: number;
}

let wasmReady: ReturnType<typeof wasm_bindgen> | false | undefined;
async function rewriteExternal(source: string, options: ScriptOptions) {
    if (typeof wasm_bindgen !== 'function') return;
    try {
        wasmReady ??= wasm_bindgen({ module_or_path: fetch(new URL('./compat/rewriter.wasm', self.location.href),
            { integrity: ptBootstrapSRI.wasm }) });
        if (!await wasmReady) return;
        const output = wasm_bindgen.rewrite(source, options.url, options.sourceType === 'auto',
            JSON.stringify(options.moduleFetch), options.runtimeModuleURL);
        if (output !== undefined) return ProxyToolkitCompat.embedSources(source, output, true);
    } catch (error) {
        wasmReady = false;
        console.warn('[WASM]', error);
    }
}

// Reuse compiled text only. Each request still determines access and integrity.
const scriptRewrites = new Map<string, ScriptResult>();
const scriptBudget = 8 * 1024 * 1024; // UTF-16 code units
let scriptSize = 0;
export async function compileScript(source: string, options: ScriptOptions, request: Request, response: Response): Promise<ScriptResult> {
    const cacheable = request.cache !== 'no-store' && !request.integrity &&
        ![request, response].some(item => /\bno-store\b/i.test(item.headers.get('cache-control') || ''));
    const key = JSON.stringify(options);
    const prior = scriptRewrites.get(key);
    if (prior) {
        scriptRewrites.delete(key);
        if (cacheable && prior.source === source) {
            scriptRewrites.set(key, prior);
            return prior;
        }
        scriptSize -= prior.size;
    }
    let imports: string[] | undefined;
    const body: string = await rewriteExternal(source, options) ??
        ProxyToolkitCompat.rewriteJavaScript(source, { ...options, onImports: (urls: string[]) => { imports = urls; } });
    const size = key.length + source.length + body.length + (imports?.reduce((n, url) => n + url.length, 0) || 0);
    const result = { source, body, imports, size };
    if (cacheable && size <= scriptBudget && !scriptRewrites.has(key)) {
        scriptRewrites.set(key, result);
        scriptSize += size;
        while (scriptSize > scriptBudget || scriptRewrites.size > 128) {
            const [oldest, entry] = scriptRewrites.entries().next().value!;
            scriptRewrites.delete(oldest);
            scriptSize -= entry.size;
        }
    }
    return result;
}
