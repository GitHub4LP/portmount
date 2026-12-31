import { bridgeWebSocket } from './websocket.js';

(function (global) {
  'use strict';

  var cfg = global._NavigationInterceptorConfig;
  if (!cfg || !cfg.scopeBase) {
    return;
  }

  var scopeBase = cfg.scopeBase;
  if (!scopeBase.startsWith('/')) scopeBase = '/' + scopeBase;
  if (!scopeBase.endsWith('/')) scopeBase += '/';

  var originalPushState = history.pushState.bind(history);
  var originalReplaceState = history.replaceState.bind(history);
  var originalOpen = global.open.bind(global);
  var originalAssign = global.location.assign.bind(global.location);
  var OrigWebSocket = global.WebSocket;

  // Only same-host URLs outside the mount need a prefix.
  function needsRewrite(url) {
    if (!url || typeof url !== 'string') return false;
    if (url.startsWith('//')) return false;
    if (/^(data:|blob:|mailto:|tel:|javascript:|about:)/i.test(url)) return false;
    if (url.startsWith('#') || url.startsWith('?')) return false;
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
      try {
        var u = new URL(url, global.location.href);
        if (u.host !== global.location.host) return false;
        return !u.pathname.startsWith(scopeBase);
      } catch (e) { return false; }
    }
    if (!url.startsWith('/')) return false;
    return !url.startsWith(scopeBase);
  }

  function rewriteUrl(url) {
    if (!needsRewrite(url)) return url;
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
      try {
        var u = new URL(url, global.location.href);
        u.pathname = scopeBase + u.pathname.substring(1);
        return u.href;
      } catch (e) { return url; }
    }
    return scopeBase + url.substring(1);
  }

  function installInterceptors() {
    document.addEventListener('click', function (event) {
      try {
        var link = event.target && event.target.closest ? event.target.closest('a[href]') : null;
        if (!link) return;
        var href = link.getAttribute('href');
        if (!needsRewrite(href)) return;

        event.preventDefault();
        event.stopPropagation();

        var fixedHref = rewriteUrl(href);
        var target = link.getAttribute('target');
        if (target === '_blank' || event.ctrlKey || event.metaKey) {
          originalOpen(fixedHref, target || '_blank');
        } else {
          global.location.href = fixedHref;
        }
      } catch (_) {}
    }, true);

    history.pushState = function (state, title, url) {
      try {
        var finalUrl = rewriteUrl(url);
        return originalPushState(state, title, finalUrl);
      } catch (_) {
        return originalPushState(state, title, url);
      }
    };

    history.replaceState = function (state, title, url) {
      try {
        var finalUrl = rewriteUrl(url);
        return originalReplaceState(state, title, finalUrl);
      } catch (_) {
        return originalReplaceState(state, title, url);
      }
    };

    global.addEventListener('popstate', function (event) {
      try {
        var currentPath = global.location.pathname;
        if (!needsRewrite(currentPath)) return;
        var fixedPath = rewriteUrl(currentPath) + global.location.search + global.location.hash;
        originalReplaceState(event.state, '', fixedPath);
      } catch (_) {}
    });

    document.addEventListener('submit', function (event) {
      try {
        var form = event.target;
        if (!form || form.tagName !== 'FORM') return;
        var action = form.getAttribute('action');
        if (!needsRewrite(action)) return;
        var fixedAction = rewriteUrl(action);
        form.setAttribute('action', fixedAction);
      } catch (_) {}
    }, true);

    global.open = function (url, target, features) {
      try {
        if (url) {
          var fixed = rewriteUrl(String(url));
          url = fixed;
        }
      } catch (_) {}
      return originalOpen(url, target, features);
    };

    if (OrigWebSocket) {
      if (cfg.bridge) {
        global.WebSocket = bridgeWebSocket({
          endpoint: cfg.bridge, base: () => document.baseURI, mount: scopeBase,
          request: global.fetch.bind(global)
        });
      } else {
        global.WebSocket = function (url, protocols) {
          try {
            if (typeof url === 'string') {
              var fixed = rewriteUrl(url);
              url = fixed;
            }
          } catch (_) {}
          return new OrigWebSocket(url, protocols);
        };
        global.WebSocket.prototype = OrigWebSocket.prototype;
        global.WebSocket.CONNECTING = 0;
        global.WebSocket.OPEN = 1;
        global.WebSocket.CLOSING = 2;
        global.WebSocket.CLOSED = 3;
      }
    }

    if (typeof navigation !== 'undefined') {
      navigation.addEventListener('navigate', function (event) {
        if (!event.canIntercept) return;
        if (event.destination.sameDocument) return;
        try {
          var destUrl = event.destination.url;
          var fixedUrl = rewriteUrl(destUrl);
          if (fixedUrl === destUrl) return;
          event.intercept({
            handler: function () {
              originalAssign(fixedUrl);
            }
          });
        } catch (_) {}
      });
    }
  }

  installInterceptors();
})(typeof window !== 'undefined' ? window : this);
