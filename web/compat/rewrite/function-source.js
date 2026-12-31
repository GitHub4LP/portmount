// Keep metadata inside one comment without changing line breaks or HTML parsing.
// One base-36 digit covers special characters and common indentation widths.
const escapes = [...'~|*<>\0\r\u2028\u2029', ...Array.from({ length: 27 }, (_, i) => '\n' + ' '.repeat(i))];
const encode = text => text.replace(/[~|*<>\0\r\u2028\u2029]|\n {0,26}/g, token => '~' + escapes.indexOf(token).toString(36));
const decode = text => text.replace(/~([0-9a-z])/g, (_, code) => escapes[parseInt(code, 36)]);

export function hash(text) {
  let value = 2166136261;
  for (let i = 0; i < text.length; i++) value = Math.imul(value ^ text.charCodeAt(i), 16777619);
  return (value >>> 0).toString(36);
}

// Each function carries only its own parts. Nested spans are stored once.
export function embedSources(source, output, bytes = false, prefix = '/*@pt ') {
  if (!output.includes(prefix)) return output;
  const marker = new RegExp('/\\*' + prefix.slice(2) + '(\\d+):(\\d+):(\\d+)(s?)\\*/', 'g');
  // Oxc counts UTF-8 bytes. Acorn counts UTF-16 code units.
  const data = bytes && /[^\x00-\x7f]/.test(source) ? new TextEncoder().encode(source) : null;
  const decoder = data && new TextDecoder('utf-8', { ignoreBOM: true });
  const slice = (start, end) => data ? decoder.decode(data.subarray(start, end)) : source.slice(start, end);
  const ranges = new Map();
  for (const match of output.matchAll(marker)) {
    const [tag, start, at, end, isStatic] = match;
    ranges.set(tag, { tag, start: +start, at: +at, end: +end, index: match.index, isStatic, parts: [] });
  }
  const stack = [];
  function append(range, end) {
    if (range.cursor >= end) return;
    let key = range.cursor.toString(36);
    let part = slice(range.cursor, end);
    // Reuse the unchanged text around the marker, up to the first edit or child.
    if (range.cursor === range.start && range.left) {
      const after = range.index + range.tag.length;
      let right = 0;
      while (range.left + right < part.length && part[range.left + right] === output[after + right]) right++;
      const span = '+' + range.left.toString(36) + ',' + right.toString(36);
      if (span.length < range.left + right) {
        key += span;
        part = part.slice(range.left + right);
      }
    }
    range.parts.push(key + ':' + encode(part));
  }
  const ordered = [...ranges.values()].sort((a, b) => a.start - b.start);
  for (const [i, range] of ordered.entries()) {
    const { start, at, end, index, tag } = range;
    const next = ordered[i + 1]?.start ?? end;
    const header = next >= at && slice(start, at);
    if (header && output.endsWith(header, index)) {
      if (next >= end && output.startsWith(slice(at, end), index + tag.length)) {
        ranges.delete(tag);
        continue;
      }
      // Native method text omits the static modifier. All copy lengths use UTF-16.
      if (!range.isStatic) range.left = header.length;
    }
    while (stack.length && stack.at(-1).end <= start) stack.pop();
    const parent = stack.at(-1);
    if (parent) {
      append(parent, start);
      parent.cursor = end;
    }
    range.cursor = start;
    stack.push(range);
  }
  for (const range of ranges.values()) append(range, range.end);
  return output.replace(marker, tag => {
    const range = ranges.get(tag);
    if (!range) return '';
    const body = (range.isStatic ? '!' : '') + range.parts.join('|');
    return '/*@ptf:' + hash(body) + ':' + body + '*/';
  });
}

export function originalSource(text) {
  if (!text.includes('/*@ptf:')) return text;
  const parts = new Map();
  for (const match of text.matchAll(/\/\*@ptf:(\w+):(!?)([a-z0-9]+[+:][^*]*)\*\//g)) {
    const [tag, id, flag, body] = match;
    if (hash(flag + body) !== id) continue;
    for (const piece of body.split('|')) {
      const colon = piece.indexOf(':');
      if (colon <= 0) return text;
      const [key, left, right] = piece.slice(0, colon).split(/[+,]/).map(n => parseInt(n, 36));
      let value = decode(piece.slice(colon + 1));
      if (left) {
        const after = match.index + tag.length;
        if (left > match.index || after + right > text.length) return text;
        value = text.slice(match.index - left, match.index) + text.slice(after, after + right) + value;
      }
      parts.set(key, { flag, text: value });
    }
  }
  if (!parts.size) return text;
  const ordered = [...parts.keys()].sort((a, b) => a - b);
  const source = ordered.map(key => parts.get(key).text).join('');
  // A method's native source starts after the static modifier.
  return parts.get(ordered[0]).flag ? source.replace(/^static(?:\s|\/\*[^]*?\*\/|\/\/.*)*/, '') : source;
}
