// Preserve bare assignment targets where eval can introduce a binding.
export function createLexicalContext(ast, scopes, parents, alias, options = {}) {
  const inherited = options.evalContext, nodes = [], scopeAt = new WeakMap(), references = new WeakMap();
  const synthetic = scopes.scopes.find(scope => scope.type === 'function' &&
    inherited?.syntheticName && scope.block.id?.name === inherited.syntheticName);
  function walk(node, scope = scopes.globalScope) {
    if (!node || typeof node.type !== 'string') return;
    scope = scopes.acquire(node, true) || scope;
    nodes.push(node); scopeAt.set(node, scope);
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(child => walk(child, scope));
      else if (value && typeof value.type === 'string') walk(value, scope);
    }
  }
  walk(ast);
  for (const scope of scopes.scopes) for (const ref of scope.references) {
    if (!references.has(ref.identifier) || ref.isWrite()) references.set(ref.identifier, ref);
  }
  const actualScope = node => references.get(node)?.from || scopeAt.get(node) || scopes.globalScope;
  function declarative(variable) {
    if (!variable) return false;
    if (variable.scope === synthetic) return variable.defs.length &&
      (inherited.strict || inherited.varScopeKind === 'function' ||
        variable.defs.some(def => def.type === 'Variable' && def.parent?.kind !== 'var'));
    return variable.scope.type !== 'global' || variable.defs.some(def =>
      def.type === 'Variable' && def.parent?.kind !== 'var' || ['ClassName', 'ImportBinding'].includes(def.type));
  }
  function metadata(node) {
    const start = actualScope(node), bindings = new Set();
    let varScopeKind = 'global', found = false, inheritedScope = false;
    for (let scope = start; scope; scope = scope.upper) {
      if (scope === synthetic) {
        inheritedScope = true;
        if (!found) varScopeKind = inherited.varScopeKind;
        for (const name of inherited.visibleBindings || []) bindings.add(name);
        break;
      }
      if (!found && scope.type === 'function') { varScopeKind = 'function'; found = true; }
      for (const variable of scope.variables) {
        if (!declarative(variable)) continue;
        if (scope.type === 'function' && node.start < scope.block.body.start && variable.defs.length &&
            !variable.defs.some(def => def.type === 'Parameter')) continue;
        bindings.add(variable.name);
      }
    }
    return { varScopeKind, visibleBindings: [...bindings], strict: !!start.isStrict || inheritedScope && !!inherited.strict };
  }
  const dynamicScopes = new Set();
  for (const node of nodes) {
    if (node.type !== 'CallExpression' || node.optional || node.callee.type !== 'Identifier' || node.callee.name !== 'eval') continue;
    const scope = actualScope(node);
    if (scope.isStrict) continue;
    for (let current = scope; current; current = current.upper) {
      if (current === synthetic || current.type === 'function') { dynamicScopes.add(current); break; }
    }
  }
  function local(node) {
    if (declarative(references.get(node)?.resolved)) return true;
    if (!inherited?.visibleBindings?.includes(node.name)) return false;
    for (let scope = actualScope(node); scope; scope = scope.upper) if (scope === synthetic) return true;
    return false;
  }
  function dynamic(node) {
    for (let scope = actualScope(node); scope; scope = scope.upper) {
      if (scope === synthetic || dynamicScopes.has(scope)) return true;
    }
    return false;
  }
  const sink = options.handlerTargetExpression ? '(' + options.handlerTargetExpression + ').location' : alias + '.location';
  function createsBindings(node) {
    if (!node || typeof node.type !== 'string' ||
        ['FunctionExpression','ArrowFunctionExpression','ClassExpression'].includes(node.type)) return false;
    if (node.type === 'CallExpression' && !node.optional && node.callee.type === 'Identifier' && node.callee.name === 'eval') return true;
    return Object.values(node).some(value => Array.isArray(value) ? value.some(createsBindings) : createsBindings(value));
  }
  function lowerWrites(source) {
    const targets = new Map(), isLocation = node => node?.type === 'Identifier' && node.name === 'location';
    function pattern(node) {
      if (!node) return;
      if (isLocation(node) && !local(node) && !dynamic(node)) {
        let parent = parents.get(node);
        if (parent?.type === 'AssignmentPattern') parent = parents.get(parent);
        targets.set(node, { text: parent?.type === 'Property' && parent.shorthand ? 'location:' + sink : sink });
      } else if (node.type === 'AssignmentPattern') pattern(node.left);
      else if (node.type === 'RestElement') pattern(node.argument);
      else if (node.type === 'ArrayPattern') node.elements.forEach(pattern);
      else if (node.type === 'ObjectPattern') node.properties.forEach(property => pattern(property.value || property.argument));
    }
    for (const node of nodes) {
      if (node.type === 'AssignmentExpression' || node.type === 'UpdateExpression') {
        const left = node.left || node.argument;
        if (isLocation(left) && !local(left)) {
          if (!dynamic(left)) targets.set(left, { text: sink });
          else if (node.type === 'AssignmentExpression' && !options.handler && !createsBindings(node.right)) targets.set(node, { assignment: true });
        } else if (node.type === 'AssignmentExpression') pattern(left);
      } else if (node.type === 'VariableDeclarator' && isLocation(node.id) && node.init &&
          parents.get(node)?.kind === 'var' && !local(node.id)) targets.set(node.init, { input: true });
      else if (['ForInStatement', 'ForOfStatement'].includes(node.type) && node.left.type !== 'VariableDeclaration') pattern(node.left);
    }
    const ordered = [...targets.keys()].sort((a,b) => a.start-b.start || b.end-a.end);
    function range(start, end, except) {
      let result = '', cursor = start;
      for (const node of ordered) {
        if (node === except || node.start < cursor || node.end > end) continue;
        result += source.slice(cursor, node.start) + render(node); cursor = node.end;
      }
      return result + source.slice(cursor, end);
    }
    function render(node) {
      const target = targets.get(node);
      if (target.text) return target.text;
      if (target.input) return alias + '.locationInput((' + range(node.start, node.end, node) + '))';
      const original = range(node.start, node.end, node);
      let rhs = range(node.right.start, node.right.end);
      if (node.operator === '=' && !node.right.id &&
          ['FunctionExpression','ArrowFunctionExpression','ClassExpression'].includes(node.right.type)) rhs = '({location:(' + rhs + ')}).location';
      const globalWrite = source.slice(node.start, node.left.start) + sink +
        source.slice(node.left.end, node.right.start) + rhs + source.slice(node.right.end, node.end);
      return '(' + alias + '.isGlobalLocation(()=>location,' + alias + '_value=>location=' + alias + '_value)?(' +
        globalWrite + '):(' + original + '))';
    }
    return range(0, source.length);
  }
  return { metadata, lowerWrites };
}
