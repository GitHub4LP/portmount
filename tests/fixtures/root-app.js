var rootApplicationGlobal = 'preserved';
function localBindings(window, location, __pt) {
  return [window.value, location.pathname, __pt.value];
}
const renderRoute = () => { document.getElementById('route').textContent = location.pathname; };
window.rootApplication = {
  token: Math.random(),
  snapshot() {
    const current = location, owner = document.defaultView;
    return { path: current.pathname, href: location.href, base: document.baseURI,
      documentURL: document.URL, alias: owner.location === window.location && window.location === current,
      frameAliases: top === self && parent === globalThis && frames === window,
      global: rootApplicationGlobal, local: localBindings({ value: 1 }, { pathname: '/local' }, { value: 2 }) };
  },
  async request(input = '../../probe') {
    const request = new Request(input);
    const response = await fetch(request.clone());
    return { request: request.url, response: response.url, value: await response.json() };
  },
  move(input) { history.pushState({ moved: true }, '', new URL(input, location.href)); renderRoute(); },
  replace(input) { history.replaceState({ replaced: true }, '', input); renderRoute(); },
  changeBase(input) {
    let base = document.querySelector('base');
    if (!base) { base = document.createElement('base'); document.head.appendChild(base); }
    base.href = input;
    const link = document.createElement('a'); link.href = '../probe'; document.body.appendChild(link);
    return { base: document.baseURI, raw: link.getAttribute('href'), resolved: link.href };
  },
  async module(input = '/redirect/main.mjs') { return (await import(input)).result; },
  navigate(input, post = false) {
    if (!post) { location.assign(input); return; }
    const form = document.createElement('form'); form.method = 'post'; form.action = input;
    const field = document.createElement('input'); field.name = 'operation'; field.value = 'save';
    form.append(field); document.body.append(form); form.requestSubmit();
  },
  socket() {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(new URL('/socket?value=1', location.href));
      socket.onmessage = event => { resolve({ value: event.data, url: socket.url, instance: socket instanceof WebSocket }); socket.close(); };
      socket.onerror = () => reject(new Error('WebSocket failed'));
    });
  },
  submit(native) {
    const form = document.getElementById('form');
    if (native) form.submit(); else form.requestSubmit(document.getElementById('submitter'));
  }
};
document.getElementById('spa').addEventListener('click', event => {
  event.preventDefault();
  history.pushState({ fromClick: true }, '', event.currentTarget.getAttribute('href'));
  renderRoute();
});
window.addEventListener('popstate', renderRoute);
renderRoute();
