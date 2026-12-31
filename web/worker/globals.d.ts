// Only root mode loads the compiler via importScripts.
declare const ProxyToolkitCompat: typeof import('../compat/index.js');
declare const ptBootstrapSRI: Readonly<Record<'compiler' | 'runtime' | 'module' | 'wasm', string>>;
