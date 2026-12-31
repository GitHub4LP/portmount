// Only translate resource references in native CSSOM strings.
export function installCSSOM(global, readValue, writeValue) {
  const declaration = global.CSSStyleDeclaration.prototype;
  const get = declaration.getPropertyValue, set = declaration.setProperty;
  const adapt = native => new Proxy(native, { apply(target, receiver, args) {
    return readValue(Reflect.apply(target, receiver, args));
  } });
  // Let Web IDL handle conversion order, receiver checks and null.
  const input = value => value != null && ['string', 'object', 'function'].includes(typeof value)
    ? { toString() { return writeValue(`${value}`); } } : value;
  const writer = (native, index = 0) => new Proxy(native, { apply(target, receiver, args) {
    if (args.length > index) args[index] = input(args[index]);
    return Reflect.apply(target, receiver, args);
  } });
  function reader(owner, name, slot = 'get', writable = false) {
    const descriptor = owner && Object.getOwnPropertyDescriptor(owner, name);
    if (descriptor?.[slot]) Object.defineProperty(owner, name, { ...descriptor, [slot]: adapt(descriptor[slot]),
      ...(writable && descriptor.set ? { set: writer(descriptor.set) } : {}) });
  }
  reader(declaration, 'getPropertyValue', 'value');
  reader(declaration, 'removeProperty', 'value');
  Object.defineProperty(declaration, 'setProperty', { ...Object.getOwnPropertyDescriptor(declaration, 'setProperty'), value: writer(set, 1) });
  reader(declaration, 'cssText', 'get', true);
  reader(global.CSSRule.prototype, 'cssText');
  reader(global.CSSFontFaceDescriptors?.prototype, 'src', 'get', true);

  const sample = global.document.createElement('i').style;
  const owner = Object.getPrototypeOf(sample);
  // Gecko uses IDL getters, Blink also exposes named properties.
  // Probe browser support instead of maintaining a list of CSS properties.
  const names = new Set([...Object.getOwnPropertyNames(sample), ...Object.getOwnPropertyNames(owner)]);
  const values = ['url(a)', 'url(a), auto', 'symbols(url(a))', 'below 0 url(a)'];
  const checked = new Set();
  for (const name of names) {
    const css = name.replace(/[A-Z]/g, c => '-' + c.toLowerCase()).replace(/^webkit-/, '-webkit-');
    if (checked.has(css)) continue;
    checked.add(css);
    if (css !== 'src' && !values.some(value => global.CSS.supports(css, value))) continue;
    const camel = css.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    const aliases = new Set([css, camel]);
    if (css.startsWith('-webkit-')) aliases.add(camel[0].toLowerCase() + camel.slice(1));
    for (const alias of aliases) {
      if (!(alias in sample)) continue;
      if (Object.getOwnPropertyDescriptor(owner, alias)?.get) reader(owner, alias, 'get', true);
      else Object.defineProperty(owner, alias, { configurable: true, enumerable: true,
        get() { return readValue(get.call(this, css)); }, set(value) { set.call(this, css, input(value)); } });
    }
  }
}
