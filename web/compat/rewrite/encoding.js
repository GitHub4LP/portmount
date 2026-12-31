import { Parser } from 'parse5';

function decoder(label) {
  if (!label) return;
  try { return new TextDecoder(label); } catch {}
}

function charset(type) {
  const match = /(?:^|;)\s*charset\s*=\s*(?:"([^"]*)"|'([^']*)'|([^;\s]+))/i.exec(type);
  return match && decoder(match[1] ?? match[2] ?? match[3]);
}

// Inspect bytes before decoding. TextDecoder only consumes a BOM for its own encoding.
function declared(bytes, type) {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return new TextDecoder();
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le');
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be');
  return charset(type);
}

function inBand(codec) {
  return codec?.encoding.startsWith('utf-16') ? new TextDecoder() : codec;
}

export async function resourceText(response, fallback, style = false) {
  const bytes = new Uint8Array(await response.arrayBuffer());
  let codec = declared(bytes, response.headers.get('content-type'));
  if (!codec && style && bytes[0] === 64) {
    const prefix = new TextDecoder().decode(bytes.subarray(0, 1024));
    codec = inBand(decoder(/^@charset "([^"]+)";/.exec(prefix)?.[1]));
  }
  return (codec || decoder(fallback) || new TextDecoder()).decode(bytes);
}

function metaDecoder(parser) {
  for (const node of parser.headElement?.childNodes || []) {
    if (node.tagName !== 'meta') continue;
    const attr = name => node.attrs.find(a => a.name === name)?.value;
    const label = attr('charset');
    const meta = label != null ? decoder(label) :
      attr('http-equiv')?.toLowerCase() === 'content-type' && charset(attr('content'));
    if (meta) return inBand(meta);
  }
}

// Buffer at most the first 1024 bytes, until a BOM, declaration or body settles the encoding.
export function htmlDecoder(type, onEncoding) {
  let codec, parser, pending, size = 0;
  return (bytes = new Uint8Array(), done = true) => {
    if (codec) return codec.decode(bytes, { stream: !done });
    const head = bytes.subarray(0, 1024 - size);
    if (pending) pending.set(head, size);
    const prefix = pending ? pending.subarray(0, size + head.length) : head;
    const complete = done || prefix.length === 1024;
    const ready = complete || prefix.length >= 3;
    if (ready && !parser) codec = declared(prefix, type);
    if (ready && !codec) {
      const text = String.fromCharCode(...(parser ? head : prefix));
      if (parser || !complete || /<meta\b/i.test(text)) {
        parser ??= new Parser();
        // EOF would turn a trailing '<' in a split tag into body text.
        parser.tokenizer.write(text, false);
        codec = metaDecoder(parser);
      }
      if (!codec && (complete || parser?.openElements.tryPeekProperlyNestedBodyElement())) codec = new TextDecoder();
    }
    if (!codec) {
      if (!pending) { pending = new Uint8Array(1024); pending.set(head); }
      size += head.length;
      return '';
    }
    onEncoding?.(codec.encoding);
    const start = size ? codec.decode(pending.subarray(0, size), { stream: true }) : '';
    pending = parser = undefined;
    return start + codec.decode(bytes, { stream: !done });
  };
}
