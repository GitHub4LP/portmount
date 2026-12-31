export { createAddressSpace, withRootContext, readRelativeImport, readStyleResource } from './address.ts';
export { rewriteJavaScript, rewriteFunction, rewriteFunctionSource, rewriteHandler, rewriteEvalSource, protectedImports,
  rewriteWorkerImports, rewriteDataWorker } from './rewrite/javascript.js';
export { installExecution } from './runtime/execution.js';
export { embedSources } from './rewrite/function-source.js';
export { resourceText } from './rewrite/encoding.js';
export { installAppCookies } from './runtime/cookies.js';
export { rewriteHTML, rewriteHTMLResponse, rewriteCSS, readCSSValue, writeCSSValue, styleAttributePrefix,
  urlAttributes, rewriteSrcset, usesLogicalScriptURL } from './rewrite/markup.js';
export { installCSSOM } from './runtime/cssom.js';
export { installResourceCatalogue } from './runtime/integrity.js';
