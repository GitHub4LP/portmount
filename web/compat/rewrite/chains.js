// An ordinary call inside a chain would break short-circuiting.
export function unfinishedChain(node) {
  if (node.type === 'ChainExpression') return false;
  if (node.optional) return true;
  if (node.type === 'MemberExpression') return unfinishedChain(node.object);
  if (node.type === 'CallExpression') return unfinishedChain(node.callee);
  return false;
}

// Keep arguments in their original lexical scope.
export function lowerOptionalChains(source, ast, parents, scopes, alias, auto = false) {
  const targets = new Set();
  function visit(node) {
    if (!node || typeof node.type !== 'string') return;
    if (node.type === 'ChainExpression') {
      const parent = parents.get(node);
      targets.add(parent?.type === 'UnaryExpression' && parent.operator === 'delete' ? parent : node);
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === 'parent') continue;
      if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value.type === 'string') visit(value);
    }
  }
  visit(ast);
  if (!targets.size) return source;
  const ordered = [...targets].sort((a, b) => a.start - b.start || b.end - a.end);
  const rendered = new Map();

  function range(start, end) {
    let result = '', cursor = start;
    for (const target of ordered) {
      if (target.start < cursor || target.end > end) continue;
      result += source.slice(cursor, target.start) + replacement(target);
      cursor = target.end;
    }
    return result + source.slice(cursor, end);
  }
  const expression = node => range(node.start, node.end);
  const value = chain => '(' + reference(chain.expression) + '.value)';
  const chainReference = chain => '(' + reference(chain.expression) + ')';
  const property = node => node.computed ? '(' + expression(node.property) + ')' : JSON.stringify(node.property.name);
  const argumentsArray = node => '[' + node.arguments.map(argument => argument.type === 'SpreadElement'
    ? '...(' + expression(argument.argument) + ')' : '(' + expression(argument) + ')').join(',') + ']';

  function reference(node) {
    if (node.type === 'MemberExpression') {
      // Keep this as the receiver for super calls.
      if (node.object.type === 'Super') return alias + '.ref((' + expression(node) + '),this)';
      const base = reference(node.object) + (node.optional ? '.optional?.' : '.');
      return node.property.type === 'PrivateIdentifier'
        ? base + 'read(owner=>owner.#' + node.property.name + ')'
        : base + 'get(' + property(node) + ')';
    }
    if (node.type === 'CallExpression') {
      if (node.callee.type === 'Super') return alias + '.ref((' + expression(node) + '))';
      if (!node.optional && node.callee.type === 'Identifier' && node.callee.name === 'eval') return alias + '.ref((' + expression(node) + '))';
      return reference(node.callee) + (node.optional ? '.optional?.' : '.') + 'call(' + argumentsArray(node) + ')';
    }
    return alias + '.ref((' + expression(node) + '))';
  }

  function strict(node) {
    let enclosing;
    for (const scope of scopes.scopes) {
      const block = scope.block;
      if (block.start <= node.start && block.end >= node.end &&
          (!enclosing || block.end - block.start <= enclosing.block.end - enclosing.block.start)) enclosing = scope;
    }
    if (enclosing?.isStrict) return 'true';
    // An unclassified script may run as a module. Check strictness in place.
    return auto ? '(function(){return this===void 0})()' : 'false';
  }
  function replacement(target) {
    if (rendered.has(target)) return rendered.get(target);
    let result;
    if (target.type === 'UnaryExpression') {
      const chain = target.argument;
      const last = chain.expression;
      if (last.type === 'MemberExpression') {
        // Do not invoke the getter of the property being deleted.
        result = '(' + reference(last.object) + (last.optional ? '.optional?.' : '.') +
          'delete(' + property(last) + ',' + strict(target) + ') ?? true)';
      } else {
        result = '(' + value(chain) + ',true)';
      }
    } else {
      const parent = parents.get(target);
      const called = parent?.type === 'CallExpression' && parent.callee === target;
      const tagged = parent?.type === 'TaggedTemplateExpression' && parent.tag === target;
      result = called || tagged ? alias + '.bindReference(' + chainReference(target) + ')' : value(target);
    }
    rendered.set(target, result);
    return result;
  }
  return range(0, source.length);
}
