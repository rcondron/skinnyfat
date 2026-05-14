(() => {
  if (window.__chatBridgeContentLoaded) return;
  window.__chatBridgeContentLoaded = true;

  let active = false;
  let observer = null;
  const seen = new WeakSet();

  function looksLikeMessage(el) {
    if (!(el instanceof HTMLElement)) return false;
    if (el.offsetWidth === 0 && el.offsetHeight === 0) return false;
    const text = el.innerText && el.innerText.trim();
    if (!text || text.length < 1 || text.length > 4000) return false;
    const role = (el.getAttribute('role') || '').toLowerCase();
    const cls = (el.className || '').toString().toLowerCase();
    return (
      role.includes('listitem') ||
      cls.includes('message') ||
      cls.includes('msg') ||
      cls.includes('chat') ||
      cls.includes('bubble')
    );
  }

  function classifyDirection(el) {
    const cls = (el.className || '').toString().toLowerCase();
    if (/(\bme\b|outgoing|sent|self|own|right)/.test(cls)) return 'outgoing';
    if (/(incoming|received|them|other|left)/.test(cls)) return 'incoming';
    return 'unknown';
  }

  function reportMessage(el) {
    if (seen.has(el)) return;
    seen.add(el);
    const text = (el.innerText || '').trim();
    if (!text) return;
    chrome.runtime.sendMessage({
      type: 'bridge.fromTab',
      payload: {
        type: 'message',
        direction: classifyDirection(el),
        text,
        ts: Date.now(),
      },
    });
  }

  function scanRoot(root) {
    if (!(root instanceof HTMLElement) && !(root instanceof Document)) return;
    if (root instanceof HTMLElement && looksLikeMessage(root)) {
      reportMessage(root);
    }
    const candidates = root.querySelectorAll
      ? root.querySelectorAll('[role="listitem"], [class*="message"], [class*="msg"], [class*="chat"], [class*="bubble"]')
      : [];
    candidates.forEach((el) => {
      if (looksLikeMessage(el)) reportMessage(el);
    });
  }

  function start() {
    if (active) return;
    active = true;
    scanRoot(document.body);
    observer = new MutationObserver((mutations) => {
      for (const m of mutations) {
        m.addedNodes.forEach((n) => scanRoot(n));
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }

  function stop() {
    active = false;
    if (observer) {
      observer.disconnect();
      observer = null;
    }
  }

  function findChatInput() {
    const ce = document.querySelector(
      '[contenteditable="true"][role="textbox"], [contenteditable="true"][data-testid*="composer"], [contenteditable="true"][aria-label*="essage" i], [contenteditable="true"]'
    );
    if (ce) return { kind: 'contenteditable', el: ce };
    const ta = document.querySelector('textarea:not([disabled]):not([readonly])');
    if (ta) return { kind: 'textarea', el: ta };
    const inp = document.querySelector(
      'input[type="text"]:not([disabled]):not([readonly]), input:not([type]):not([disabled]):not([readonly])'
    );
    if (inp) return { kind: 'input', el: inp };
    return null;
  }

  function injectText(text) {
    const target = findChatInput();
    if (!target) return { ok: false, error: 'no_input_found' };
    const { kind, el } = target;
    el.focus();
    if (kind === 'contenteditable') {
      el.textContent = text;
      el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }));
    } else {
      const proto = kind === 'textarea' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
      setter.call(el, text);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }
    const enterInit = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true };
    el.dispatchEvent(new KeyboardEvent('keydown', enterInit));
    el.dispatchEvent(new KeyboardEvent('keypress', enterInit));
    el.dispatchEvent(new KeyboardEvent('keyup', enterInit));
    const form = el.closest && el.closest('form');
    if (form && typeof form.requestSubmit === 'function') {
      try { form.requestSubmit(); } catch (_) {}
    }
    return { ok: true };
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.type === 'bridge.start') {
      start();
      sendResponse({ ok: true });
    } else if (msg.type === 'bridge.stop') {
      stop();
      sendResponse({ ok: true });
    } else if (msg.type === 'bridge.fromMonitor') {
      const payload = msg.payload || {};
      if (payload.type === 'inject' && typeof payload.text === 'string') {
        sendResponse(injectText(payload.text));
      } else {
        sendResponse({ ok: false, error: 'unsupported_payload' });
      }
    }
    return true;
  });
})();
