const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');

const scripts = new Map(['compiler.js', 'runtime.js', 'runtime.mjs'].map(name =>
  [name, readFileSync(join(__dirname, '../build/web/compat', name))]));

const context = { URL, console };
vm.runInNewContext(scripts.get('compiler.js').toString(), context);

function serveCompat(pathname, res) {
  const script = scripts.get(pathname.slice('/gate/compat/'.length));
  if (!script) return res.writeHead(404).end();
  res.writeHead(200, { 'Content-Type': 'application/javascript' }).end(script);
}

module.exports = { toolkit: context.ProxyToolkitCompat, serveCompat };
