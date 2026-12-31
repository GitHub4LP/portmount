export function encodeLayers(segment: string, count: number): string {
  for (let i = 0; i < count; i++) segment = encodeURIComponent(segment);
  return segment;
}

export function hasEncodedChars(value: string): boolean {
  return /%[0-9A-Fa-f]{2}/.test(value);
}

export function encodeProxyPath(path: string, depth: number): string {
  if (!depth || !hasEncodedChars(path)) return path;
  return path.split('/').map(part => hasEncodedChars(part) ? encodeLayers(part, depth) : part).join('/');
}

export function withoutFragment(url: string): string {
  const end = url.indexOf('#');
  return end < 0 ? url : url.slice(0, end);
}

// URL.search drops a trailing question mark.
export function querySuffix(url: URL): string {
  return url.search || (withoutFragment(url.href).endsWith('?') ? '?' : '');
}
