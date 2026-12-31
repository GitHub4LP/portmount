import { unfinishedChain } from './chains.js';

// Wrap the callee at the call site to preserve direct eval identity.
export function lowerCallTargets(source, ast, scopes, alias, baseExpression, handler = false) {
  const targets = new Set();
  const bindings = new Map(scopes.scopes.flatMap(scope => scope.references)
    .map(reference => [reference.identifier, reference.resolved]));
  function visit(node) {
    if (!node || typeof node.type !== 'string') return;
    if (node.type === 'CallExpression' || node.type === 'TaggedTemplateExpression') {
      const callee = node.callee || node.tag;
      const directEval = node.type === 'CallExpression' && !node.optional && callee.type === 'Identifier' && callee.name === 'eval';
      const internal = callee.type === 'MemberExpression' && callee.object.type === 'Identifier' && callee.object.name === alias;
      if (!directEval && !internal && !unfinishedChain(node) && !['Super', 'FunctionExpression', 'ArrowFunctionExpression'].includes(callee.type) &&
          !(handler && callee.type === 'Identifier' && !bindings.get(callee))) targets.add(callee);
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === 'parent') continue;
      if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value.type === 'string') visit(value);
    }
  }
  visit(ast);
  const ordered = [...targets].sort((a, b) => a.start - b.start || b.end - a.end);
  const rendered = new Map();
  function range(start, end, excluded) {
    let result = '', cursor = start;
    for (const target of ordered) {
      if (target === excluded || target.start < cursor || target.end > end) continue;
      // Separate the inserted identifier from adjacent keywords.
      result += source.slice(cursor, target.start) + ' ' + render(target);
      cursor = target.end;
    }
    return result + source.slice(cursor, end);
  }
  function render(node) {
    if (rendered.has(node)) return rendered.get(node);
    let result;
    if (node.type === 'MemberExpression') {
      if (node.object.type === 'Super') result = `${alias}.bindCall((${range(node.start, node.end, node)}),this,${baseExpression})`;
      else {
        const object = range(node.object.start, node.object.end);
        if (node.property.type === 'PrivateIdentifier') {
          const receiver = alias + '_receiver';
          result = `${alias}.privateMethod((${object}),${receiver}=>${receiver}.#${node.property.name},${baseExpression})`;
        } else {
          const key = node.computed ? '(' + range(node.property.start, node.property.end) + ')' : JSON.stringify(node.property.name);
          result = `${alias}.method((${object}),${key},${baseExpression})`;
        }
      }
    } else result = `${alias}.callable((${range(node.start, node.end, node)}),${baseExpression})`;
    rendered.set(node, result);
    return result;
  }
  return range(0, source.length);
}
