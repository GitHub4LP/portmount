export function defaultTemplate(base: string) {
  return base + '/proxy/{{port}}/';
}

// Keep the placeholder in the directory path, including for absolute URLs.
export function normalizeTemplate(input: string, base: string): string | null {
  if (input.split('{{port}}').length !== 2 || /[?#\\]|%2f|%5c/i.test(input)) return null;
  try {
    const url = new URL(input, base);
    if (!['http:', 'https:'].includes(url.protocol) || url.origin !== new URL(base).origin ||
        url.username || url.password || url.pathname.startsWith('//')) return null;
    const path = url.pathname.replace(encodeURIComponent('{{port}}'), '{{port}}');
    if (!path.includes('{{port}}')) return null;
    return path.endsWith('/') ? path : path + '/';
  } catch {
    return null;
  }
}

export function portFromScope(path: string, template: string) {
  const [before, after] = template.split('{{port}}');
  if (before === undefined || !after) return null;
  const port = Number(path.slice(before.length, -after.length));
  return Number.isInteger(port) && port > 0 && port <= 65535 && path === before + port + after ? port : null;
}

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
