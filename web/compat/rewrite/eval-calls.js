import { tokenizer } from 'acorn';

// Preserve the original eval reference and leading spread syntax.
export function lowerEvalCalls(source, ast, parents, scopes, alias, metaForNode, handler = false) {
  const targets = [];
  const references = new Map(scopes.scopes.flatMap(scope => scope.references).map(reference => [reference.identifier, reference]));
  function visit(node) {
    if (!node || typeof node.type !== 'string') return;
    if (node.type === 'CallExpression' && !node.optional && node.callee.type === 'Identifier' &&
        node.callee.name === 'eval' && node.arguments.length && node.arguments[0].type !== 'SpreadElement') targets.push(node);
    for (const [key, value] of Object.entries(node)) {
      if (key === 'parent') continue;
      if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value.type === 'string') visit(value);
    }
  }
  visit(ast);
  targets.sort((left, right) => left.start - right.start || right.end - left.end);
  const rendered = new Map();
  function range(start, end, excluded) {
    let result = '', cursor = start;
    for (const node of targets) {
      if (node === excluded || node.start < cursor || node.end > end) continue;
      result += source.slice(cursor, node.start) + render(node);
      cursor = node.end;
    }
    return result + source.slice(cursor, end);
  }
  function render(node) {
    if (rendered.has(node)) return rendered.get(node);
    const tokens = tokenizer(source.slice(node.callee.end, node.end), { ecmaVersion: 'latest' });
    let token;
    do { token = tokens.getToken(); } while (token.type.label !== '(' && token.type.label !== 'eof');
    if (token.type.label !== '(') throw new SyntaxError('Cannot locate eval argument list');
    const start = node.callee.end + token.end;
    const reference = references.get(node.callee), binding = reference?.resolved;
    let dynamic = false;
    for (let scope = reference?.from; scope && scope !== binding?.scope; scope = scope.upper) {
      if (scope.type === 'with') dynamic = true;
    }
    const lexical = !!binding && !dynamic && (binding.scope.type !== 'global' ||
      binding.defs.some(definition => ['let', 'const'].includes(definition.parent?.kind)));
    const argumentsSource = node.arguments.map(argument => argument.type === 'SpreadElement'
      ? '...(' + range(argument.argument.start, argument.argument.end) + ')'
      : '(' + range(argument.start, argument.end) + ')').join(',');
    const metadata = metaForNode(node);
    const args = `${alias}.prepareDirectEval(${alias}.evalCandidate(()=>eval),[${argumentsSource}],${metadata}).head,...${alias}.takeEvalTail()`;
    const prepared = source.slice(node.start, start) + args + source.slice(node.end - 1, node.end);
    const original = range(node.start, node.end, node);
    // Check the global descriptor before a getter can replace itself.
    const result = lexical ? prepared : handler || dynamic ? original : `(${alias}.canRewriteEval()?${prepared}:${original})`;
    rendered.set(node, result);
    return result;
  }
  return range(0, source.length);
}
