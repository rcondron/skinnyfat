(() => {
  if (window.__chatBridgeContentLoaded) return;
  window.__chatBridgeContentLoaded = true;

  let active = false;
  let observer = null;
  const seen = new WeakSet();

  // ── Pending API prompt state ──
  let pendingApiPrompt = null; // { requestId, injectedAt, mode }
  let responseBuffer = [];
  let mediaBuffer = [];  // { type: 'image'|'audio'|'video'|'file', data, mimeType, filename }
  let responseTimer = null;
  let responseMaxTimer = null;
  const RESPONSE_SETTLE_MS = 4000;   // wait 4s after last new content
  const RESPONSE_MAX_WAIT_MS = 180000; // hard timeout 3 min
  const seenMediaSrcs = new Set();

  // ══════════════════════════════════════════════════════════════════
  // SITE DETECTION — adapt selectors per AI chat platform
  // ══════════════════════════════════════════════════════════════════

  function detectSite() {
    const host = location.hostname.toLowerCase();
    if (host.includes('chatgpt') || host.includes('chat.openai')) return 'chatgpt';
    if (host.includes('grok') || host.includes('x.com/i/grok')) return 'grok';
    if (host.includes('claude') || host.includes('anthropic')) return 'claude';
    if (host.includes('gemini')) return 'gemini';
    if (host.includes('copilot')) return 'copilot';
    return 'generic';
  }

  const site = detectSite();

  // ══════════════════════════════════════════════════════════════════
  // MESSAGE DETECTION
  // ══════════════════════════════════════════════════════════════════

  function getMessageSelectors() {
    switch (site) {
      case 'chatgpt':
        return '[data-message-author-role="assistant"], [class*="assistant-message"], [class*="markdown"], article[data-testid*="conversation-turn"]';
      case 'grok':
        return '[class*="message-bubble"], [class*="response"], [class*="assistant"]';
      case 'claude':
        return '[class*="font-claude"], [class*="assistant-message"], [data-is-streaming], [class*="prose"]';
      case 'gemini':
        return '[class*="response-container"], [class*="model-response"]';
      default:
        return '[role="listitem"], [class*="message"], [class*="msg"], [class*="chat"], [class*="bubble"], [class*="assistant"], [class*="response"]';
    }
  }

  function isAssistantMessage(el) {
    if (!(el instanceof HTMLElement)) return false;
    if (el.offsetWidth === 0 && el.offsetHeight === 0) return false;

    switch (site) {
      case 'chatgpt': {
        const role = el.getAttribute('data-message-author-role');
        if (role === 'assistant') return true;
        const turn = el.closest('article[data-testid*="conversation-turn"]');
        if (turn) {
          const authorEl = turn.querySelector('[data-message-author-role]');
          if (authorEl && authorEl.getAttribute('data-message-author-role') === 'assistant') return true;
        }
        return false;
      }
      case 'claude': {
        const cls = (el.className || '').toString().toLowerCase();
        if (cls.includes('font-claude') || cls.includes('assistant')) return true;
        // Claude wraps responses in divs with specific classes
        if (el.closest('[class*="font-claude"]')) return true;
        return false;
      }
      case 'grok': {
        const cls = (el.className || '').toString().toLowerCase();
        // Grok responses often have distinct classes
        if (cls.includes('response') || cls.includes('assistant')) return true;
        return false;
      }
      default: {
        const cls = (el.className || '').toString().toLowerCase();
        if (/(\bme\b|outgoing|sent|self|own|right)/.test(cls)) return false;
        if (/(incoming|received|them|other|left|assistant|bot|response)/.test(cls)) return true;
        return false;
      }
    }
  }

  function looksLikeMessage(el) {
    if (!(el instanceof HTMLElement)) return false;
    if (el.offsetWidth === 0 && el.offsetHeight === 0) return false;
    const text = el.innerText && el.innerText.trim();
    if (!text || text.length < 1) return false;
    return true;
  }

  // ══════════════════════════════════════════════════════════════════
  // MEDIA CAPTURE — images, audio, video, files
  // ══════════════════════════════════════════════════════════════════

  async function imgToBase64(img) {
    try {
      // Try fetching the src directly first (handles CORS better)
      if (img.src && img.src.startsWith('http')) {
        try {
          const resp = await fetch(img.src);
          if (resp.ok) {
            const blob = await resp.blob();
            return await blobToBase64(blob);
          }
        } catch (_) {}
      }
      // Fallback: draw to canvas
      const canvas = document.createElement('canvas');
      canvas.width = img.naturalWidth || img.width || 512;
      canvas.height = img.naturalHeight || img.height || 512;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0);
      return canvas.toDataURL('image/png');
    } catch (e) {
      return img.src || null;
    }
  }

  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsDataURL(blob);
    });
  }

  async function canvasToBase64(canvas) {
    try {
      return canvas.toDataURL('image/png');
    } catch (e) {
      return null;
    }
  }

  async function captureMediaFromElement(el) {
    const media = [];

    // ── Images ──
    const images = el.querySelectorAll('img');
    for (const img of images) {
      const src = img.src || img.getAttribute('data-src') || '';
      if (!src || seenMediaSrcs.has(src)) continue;
      // Skip tiny icons, avatars, etc
      const w = img.naturalWidth || img.width || 0;
      const h = img.naturalHeight || img.height || 0;
      if (w < 50 || h < 50) continue;
      // Skip UI elements
      const alt = (img.alt || '').toLowerCase();
      if (alt.includes('avatar') || alt.includes('logo') || alt.includes('icon')) continue;

      seenMediaSrcs.add(src);
      const base64 = await imgToBase64(img);
      if (base64) {
        media.push({
          type: 'image',
          data: base64,
          mimeType: base64.startsWith('data:image/png') ? 'image/png' : 'image/jpeg',
          width: w,
          height: h,
          alt: img.alt || '',
          src: src.substring(0, 200),
        });
      }
    }

    // ── Canvas elements (some sites render images via canvas) ──
    const canvases = el.querySelectorAll('canvas');
    for (const canvas of canvases) {
      if (canvas.width < 50 || canvas.height < 50) continue;
      const key = `canvas-${canvas.width}x${canvas.height}`;
      if (seenMediaSrcs.has(key)) continue;
      seenMediaSrcs.add(key);
      const base64 = await canvasToBase64(canvas);
      if (base64) {
        media.push({
          type: 'image',
          data: base64,
          mimeType: 'image/png',
          width: canvas.width,
          height: canvas.height,
        });
      }
    }

    // ── SVG images ──
    const svgs = el.querySelectorAll('svg');
    for (const svg of svgs) {
      // Only capture large SVGs (likely diagrams, not icons)
      const rect = svg.getBoundingClientRect();
      if (rect.width < 100 || rect.height < 100) continue;
      const key = `svg-${Math.round(rect.width)}x${Math.round(rect.height)}`;
      if (seenMediaSrcs.has(key)) continue;
      seenMediaSrcs.add(key);
      const svgData = new XMLSerializer().serializeToString(svg);
      const svgBase64 = 'data:image/svg+xml;base64,' + btoa(unescape(encodeURIComponent(svgData)));
      media.push({
        type: 'image',
        data: svgBase64,
        mimeType: 'image/svg+xml',
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      });
    }

    // ── Audio elements ──
    const audios = el.querySelectorAll('audio, [class*="audio-player"], [class*="voice"]');
    for (const audio of audios) {
      const src = audio.src || audio.querySelector('source')?.src || '';
      if (!src || seenMediaSrcs.has(src)) continue;
      seenMediaSrcs.add(src);
      let audioData = src;
      try {
        const resp = await fetch(src);
        if (resp.ok) {
          const blob = await resp.blob();
          audioData = await blobToBase64(blob);
        }
      } catch (_) {}
      media.push({
        type: 'audio',
        data: audioData,
        mimeType: 'audio/mpeg',
        src: src.substring(0, 200),
      });
    }

    // ── Video elements ──
    const videos = el.querySelectorAll('video, [class*="video-player"]');
    for (const video of videos) {
      const src = video.src || video.querySelector('source')?.src || '';
      if (!src || seenMediaSrcs.has(src)) continue;
      seenMediaSrcs.add(src);
      let videoData = src;
      try {
        const resp = await fetch(src);
        if (resp.ok && resp.headers.get('content-length') < 50 * 1024 * 1024) {
          const blob = await resp.blob();
          videoData = await blobToBase64(blob);
        }
      } catch (_) {}
      media.push({
        type: 'video',
        data: videoData,
        mimeType: video.querySelector('source')?.type || 'video/mp4',
        src: src.substring(0, 200),
      });
    }

    // ── Download links / file attachments ──
    const links = el.querySelectorAll('a[download], a[href*="download"], a[href$=".pdf"], a[href$=".zip"], a[href$=".csv"], a[href$=".py"], a[href$=".js"], a[href$=".json"], a[href$=".txt"]');
    for (const link of links) {
      const href = link.href || '';
      if (!href || seenMediaSrcs.has(href)) continue;
      seenMediaSrcs.add(href);
      const filename = link.download || link.textContent?.trim() || href.split('/').pop() || 'file';
      let fileData = href;
      try {
        const resp = await fetch(href);
        if (resp.ok && parseInt(resp.headers.get('content-length') || '0') < 10 * 1024 * 1024) {
          const blob = await resp.blob();
          fileData = await blobToBase64(blob);
        }
      } catch (_) {}
      media.push({
        type: 'file',
        data: fileData,
        filename,
        mimeType: link.type || 'application/octet-stream',
        src: href.substring(0, 200),
      });
    }

    // ── Blob URLs (sites sometimes use these for generated content) ──
    const blobLinks = el.querySelectorAll('a[href^="blob:"], img[src^="blob:"], audio[src^="blob:"], video[src^="blob:"]');
    for (const blobEl of blobLinks) {
      const blobUrl = blobEl.href || blobEl.src || '';
      if (!blobUrl || seenMediaSrcs.has(blobUrl)) continue;
      seenMediaSrcs.add(blobUrl);
      try {
        const resp = await fetch(blobUrl);
        if (resp.ok) {
          const blob = await resp.blob();
          const base64 = await blobToBase64(blob);
          const tag = blobEl.tagName.toLowerCase();
          let mediaType = 'file';
          if (tag === 'img') mediaType = 'image';
          else if (tag === 'audio') mediaType = 'audio';
          else if (tag === 'video') mediaType = 'video';
          media.push({
            type: mediaType,
            data: base64,
            mimeType: blob.type || 'application/octet-stream',
          });
        }
      } catch (_) {}
    }

    return media;
  }

  // ══════════════════════════════════════════════════════════════════
  // STREAMING DETECTION — know when AI is done responding
  // ══════════════════════════════════════════════════════════════════

  function isStillStreaming() {
    switch (site) {
      case 'chatgpt': {
        // ChatGPT shows a stop button while streaming
        const stopBtn = document.querySelector('button[aria-label="Stop generating"], button[data-testid="stop-button"], [class*="stop-button"]');
        if (stopBtn && stopBtn.offsetParent !== null) return true;
        // Also check for animated dots / typing indicator
        const typing = document.querySelector('[class*="result-streaming"], [class*="typing"]');
        if (typing) return true;
        return false;
      }
      case 'claude': {
        // Claude shows a stop button and has data-is-streaming attribute
        const streaming = document.querySelector('[data-is-streaming="true"], button[aria-label="Stop Response"]');
        if (streaming && streaming.offsetParent !== null) return true;
        return false;
      }
      case 'grok': {
        const stopBtn = document.querySelector('button[aria-label*="stop" i], [class*="stop"]');
        if (stopBtn && stopBtn.offsetParent !== null) return true;
        return false;
      }
      default: {
        const indicators = document.querySelectorAll('[class*="typing"], [class*="streaming"], [class*="loading"], [class*="generating"]');
        for (const el of indicators) {
          if (el.offsetParent !== null) return true;
        }
        return false;
      }
    }
  }

  // ══════════════════════════════════════════════════════════════════
  // RESPONSE COLLECTION & SETTLING
  // ══════════════════════════════════════════════════════════════════

  function resetSettleTimer() {
    clearTimeout(responseTimer);
    responseTimer = setTimeout(trySettle, RESPONSE_SETTLE_MS);
  }

  async function trySettle() {
    // If the AI is still streaming, don't settle yet — check again soon
    if (isStillStreaming()) {
      resetSettleTimer();
      return;
    }

    // Do a final media scan of the latest assistant messages
    const selector = getMessageSelectors();
    const allMessages = document.querySelectorAll(selector);
    // Scan the last few messages for media
    const recentMessages = Array.from(allMessages).slice(-5);
    for (const el of recentMessages) {
      if (isAssistantMessage(el) || el.closest('[data-message-author-role="assistant"]')) {
        const newMedia = await captureMediaFromElement(el);
        mediaBuffer.push(...newMedia);
      }
    }

    settleApiResponse();
  }

  function settleApiResponse() {
    if (!pendingApiPrompt) return;
    clearTimeout(responseMaxTimer);
    clearTimeout(responseTimer);

    const requestId = pendingApiPrompt.requestId;
    pendingApiPrompt = null;

    // Build multimodal content array
    const contentParts = [];

    // Combine text responses
    const combinedText = responseBuffer
      .map((r) => r.text)
      .filter(Boolean)
      .join('\n\n')
      .trim();

    if (combinedText) {
      contentParts.push({ type: 'text', text: combinedText });
    }

    // Add captured media
    for (const m of mediaBuffer) {
      if (m.type === 'image') {
        contentParts.push({
          type: 'image_url',
          image_url: { url: m.data },
          metadata: { width: m.width, height: m.height, alt: m.alt, mimeType: m.mimeType },
        });
      } else if (m.type === 'audio') {
        contentParts.push({
          type: 'audio',
          audio: { url: m.data, mimeType: m.mimeType },
        });
      } else if (m.type === 'video') {
        contentParts.push({
          type: 'video',
          video: { url: m.data, mimeType: m.mimeType },
        });
      } else if (m.type === 'file') {
        contentParts.push({
          type: 'file',
          file: { url: m.data, filename: m.filename, mimeType: m.mimeType },
        });
      }
    }

    responseBuffer = [];
    mediaBuffer = [];
    seenMediaSrcs.clear();

    // Decide content format: string if text-only, array if multimodal
    let content;
    const hasMedia = contentParts.some(p => p.type !== 'text');
    if (!hasMedia && contentParts.length <= 1) {
      content = combinedText || '';
    } else {
      content = contentParts;
    }

    // Also build images array for /v1/images/generations compat
    const images = contentParts
      .filter(p => p.type === 'image_url')
      .map(p => ({
        url: p.image_url.url,
        revised_prompt: '',
        b64_json: p.image_url.url.startsWith('data:') ? p.image_url.url.split(',')[1] : undefined,
      }));

    const payload = {
      type: 'api.response',
      requestId,
      choices: [{
        index: 0,
        message: { role: 'assistant', content },
        finish_reason: 'stop',
      }],
      images, // for /v1/images/generations
      bridge: {
        source: 'tab',
        site,
        url: location.href,
        title: document.title,
        mediaCount: {
          images: contentParts.filter(p => p.type === 'image_url').length,
          audio: contentParts.filter(p => p.type === 'audio').length,
          video: contentParts.filter(p => p.type === 'video').length,
          files: contentParts.filter(p => p.type === 'file').length,
        },
      },
    };

    chrome.runtime.sendMessage({ type: 'bridge.fromTab', payload });
  }

  // ══════════════════════════════════════════════════════════════════
  // MESSAGE OBSERVATION
  // ══════════════════════════════════════════════════════════════════

  async function reportMessage(el) {
    if (seen.has(el)) return;
    seen.add(el);
    const text = (el.innerText || '').trim();
    if (!text) return;

    const isAssistant = isAssistantMessage(el);

    // When waiting for an API response, buffer assistant messages
    if (pendingApiPrompt && isAssistant) {
      responseBuffer.push({ text, el, timestamp: Date.now() });
      // Capture media from this message element
      const newMedia = await captureMediaFromElement(el);
      mediaBuffer.push(...newMedia);
      resetSettleTimer();
      return;
    }

    // Legacy: report all messages to monitors
    const direction = isAssistant ? 'outgoing' : 'incoming';
    const role = isAssistant ? 'assistant' : 'user';
    const created = Math.floor(Date.now() / 1000);
    const bytes = new Uint8Array(12);
    crypto.getRandomValues(bytes);
    let id = 'chatcmpl-';
    for (const b of bytes) id += b.toString(16).padStart(2, '0');

    const payload = {
      id,
      object: 'chat.completion',
      created,
      model: 'chat-bridge',
      choices: [{ index: 0, message: { role, content: text }, finish_reason: 'stop' }],
      bridge: { source: 'tab', direction, site, url: location.href, title: document.title },
    };

    chrome.runtime.sendMessage({ type: 'bridge.fromTab', payload });
  }

  function scanRoot(root) {
    if (!(root instanceof HTMLElement) && !(root instanceof Document)) return;

    const selector = getMessageSelectors();
    // Check the root itself
    if (root instanceof HTMLElement && root.matches && root.matches(selector) && looksLikeMessage(root)) {
      reportMessage(root);
    }
    // Check descendants
    const candidates = root.querySelectorAll ? root.querySelectorAll(selector) : [];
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
        // Also watch for attribute/text changes on existing nodes (streaming updates)
        if (m.type === 'characterData' && pendingApiPrompt) {
          const parentEl = m.target.parentElement;
          if (parentEl && !seen.has(parentEl)) {
            resetSettleTimer(); // content is still changing
          }
        }
      }
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  }

  function stop() {
    active = false;
    if (observer) { observer.disconnect(); observer = null; }
    pendingApiPrompt = null;
    responseBuffer = [];
    mediaBuffer = [];
    seenMediaSrcs.clear();
    clearTimeout(responseTimer);
    clearTimeout(responseMaxTimer);
  }

  // ══════════════════════════════════════════════════════════════════
  // TEXT INJECTION
  // ══════════════════════════════════════════════════════════════════

  function findChatInput() {
    switch (site) {
      case 'chatgpt': {
        const el = document.querySelector('#prompt-textarea, [id="prompt-textarea"], div[contenteditable="true"][data-testid*="text"]');
        if (el) return { kind: el.tagName === 'TEXTAREA' ? 'textarea' : 'contenteditable', el };
        break;
      }
      case 'claude': {
        const el = document.querySelector('[contenteditable="true"][class*="ProseMirror"], div[contenteditable="true"]');
        if (el) return { kind: 'contenteditable', el };
        break;
      }
      case 'grok': {
        const el = document.querySelector('textarea, [contenteditable="true"]');
        if (el) return { kind: el.tagName === 'TEXTAREA' ? 'textarea' : 'contenteditable', el };
        break;
      }
    }
    // Generic fallback
    const ce = document.querySelector(
      '[contenteditable="true"][role="textbox"], [contenteditable="true"][aria-label*="essage" i], [contenteditable="true"]'
    );
    if (ce) return { kind: 'contenteditable', el: ce };
    const ta = document.querySelector('textarea:not([disabled]):not([readonly])');
    if (ta) return { kind: 'textarea', el: ta };
    const inp = document.querySelector('input[type="text"]:not([disabled]):not([readonly])');
    if (inp) return { kind: 'input', el: inp };
    return null;
  }

  function findSendButton() {
    // Try site-specific selectors first
    switch (site) {
      case 'chatgpt': {
        const btn = document.querySelector('button[data-testid="send-button"], button[aria-label="Send prompt"]');
        if (btn) return btn;
        break;
      }
      case 'claude': {
        const btn = document.querySelector('button[aria-label="Send Message"], button[class*="send"]');
        if (btn) return btn;
        break;
      }
      case 'grok': {
        const btn = document.querySelector('button[aria-label*="send" i]');
        if (btn) return btn;
        break;
      }
    }
    // Generic: find a nearby send/submit button
    const btn = document.querySelector('button[type="submit"], button[aria-label*="send" i], button[data-testid*="send"]');
    return btn || null;
  }

  function injectText(text) {
    const target = findChatInput();
    if (!target) return { ok: false, error: 'no_input_found' };
    const { kind, el } = target;

    el.focus();

    if (kind === 'contenteditable') {
      // Clear existing content
      el.textContent = '';
      el.dispatchEvent(new Event('input', { bubbles: true }));

      // Use execCommand for React/ProseMirror compatibility
      document.execCommand('selectAll', false, null);
      document.execCommand('insertText', false, text);

      // If that didn't work, set directly
      if (!el.textContent.trim()) {
        el.textContent = text;
        el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }));
      }
    } else {
      const proto = kind === 'textarea' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) {
        setter.call(el, text);
      } else {
        el.value = text;
      }
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }

    // Submit after a brief delay for React state to update
    setTimeout(() => {
      // Try clicking the send button first (most reliable)
      const sendBtn = findSendButton();
      if (sendBtn && !sendBtn.disabled) {
        sendBtn.click();
        return;
      }

      // Fallback: Enter key
      const enterInit = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true };
      el.dispatchEvent(new KeyboardEvent('keydown', enterInit));
      el.dispatchEvent(new KeyboardEvent('keypress', enterInit));
      el.dispatchEvent(new KeyboardEvent('keyup', enterInit));

      // Fallback: form submit
      const form = el.closest && el.closest('form');
      if (form && typeof form.requestSubmit === 'function') {
        try { form.requestSubmit(); } catch (_) {}
      }

      // Retry send button after another moment (it may enable after input)
      setTimeout(() => {
        const btn = findSendButton();
        if (btn && !btn.disabled) btn.click();
      }, 200);
    }, 150);

    return { ok: true };
  }

  // ══════════════════════════════════════════════════════════════════
  // FILE UPLOAD (for image/file input to AI)
  // ══════════════════════════════════════════════════════════════════

  async function uploadFile(base64Data, filename, mimeType) {
    // Convert base64 to a File and trigger the file input
    try {
      const binary = atob(base64Data.includes(',') ? base64Data.split(',')[1] : base64Data);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      const file = new File([bytes], filename || 'upload', { type: mimeType || 'application/octet-stream' });

      // Find file input
      const fileInput = document.querySelector('input[type="file"]');
      if (fileInput) {
        const dt = new DataTransfer();
        dt.items.add(file);
        fileInput.files = dt.files;
        fileInput.dispatchEvent(new Event('change', { bubbles: true }));
        return { ok: true, method: 'file_input' };
      }

      // Try drag-and-drop on the chat area
      const dropZone = findChatInput()?.el || document.querySelector('[class*="composer"], [class*="input-area"], [class*="chat-input"]');
      if (dropZone) {
        const dt = new DataTransfer();
        dt.items.add(file);
        dropZone.dispatchEvent(new DragEvent('dragenter', { dataTransfer: dt, bubbles: true }));
        dropZone.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, bubbles: true }));
        dropZone.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true }));
        return { ok: true, method: 'drop' };
      }

      // Try clipboard paste as last resort
      const item = new ClipboardItem({ [mimeType]: new Blob([bytes], { type: mimeType }) });
      await navigator.clipboard.write([item]);
      document.execCommand('paste');
      return { ok: true, method: 'clipboard' };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }

  // ══════════════════════════════════════════════════════════════════
  // MESSAGE HANDLER
  // ══════════════════════════════════════════════════════════════════

  function extractInjectText(payload) {
    if (!payload || typeof payload !== 'object') return null;
    if (typeof payload.text === 'string') return payload.text;
    if (typeof payload.content === 'string') return payload.content;
    if (Array.isArray(payload.choices) && payload.choices.length > 0) {
      const c = payload.choices[0];
      const m = c && (c.message || c.delta);
      if (m && typeof m.content === 'string') return m.content;
    }
    if (payload.message && typeof payload.message.content === 'string') {
      return payload.message.content;
    }
    return null;
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.type === 'bridge.start') {
      start();
      sendResponse({ ok: true });
    } else if (msg.type === 'bridge.stop') {
      stop();
      sendResponse({ ok: true });
    } else if (msg.type === 'bridge.fromMonitor') {
      const text = extractInjectText(msg.payload);
      if (text != null) {
        sendResponse(injectText(text));
      } else {
        sendResponse({ ok: false, error: 'unsupported_payload' });
      }
    } else if (msg.type === 'bridge.fromApi') {
      // ── API prompt from external agent ──
      const payload = msg.payload;

      (async () => {
        // Handle file uploads if present
        if (payload.imageUrls && payload.imageUrls.length > 0) {
          for (const imgUrl of payload.imageUrls) {
            if (imgUrl.startsWith('data:')) {
              const mimeMatch = imgUrl.match(/^data:([^;]+);/);
              const mimeType = mimeMatch ? mimeMatch[1] : 'image/png';
              await uploadFile(imgUrl, 'image.png', mimeType);
              // Brief delay for upload to process
              await new Promise(r => setTimeout(r, 500));
            }
          }
        }

        if (payload.attachments && payload.attachments.length > 0) {
          for (const att of payload.attachments) {
            await uploadFile(att.data, att.filename, att.mimeType);
            await new Promise(r => setTimeout(r, 500));
          }
        }

        const text = extractInjectText(payload);
        if (!text && !(payload.imageUrls?.length > 0)) {
          const errorPayload = {
            type: 'api.response',
            requestId: payload.requestId,
            error: { message: 'Could not extract text from prompt', type: 'invalid_prompt' },
          };
          chrome.runtime.sendMessage({ type: 'bridge.fromTab', payload: errorPayload });
          sendResponse({ ok: false, error: 'unsupported_payload' });
          return;
        }

        // Set up response collection
        pendingApiPrompt = { requestId: payload.requestId, injectedAt: Date.now(), mode: payload.mode || 'chat' };
        responseBuffer = [];
        mediaBuffer = [];
        seenMediaSrcs.clear();
        clearTimeout(responseTimer);
        clearTimeout(responseMaxTimer);

        // Inject the text
        if (text) {
          const result = injectText(text);
          if (!result.ok) {
            const errorPayload = {
              type: 'api.response',
              requestId: payload.requestId,
              error: { message: result.error || 'injection_failed', type: 'injection_error' },
            };
            chrome.runtime.sendMessage({ type: 'bridge.fromTab', payload: errorPayload });
            pendingApiPrompt = null;
            sendResponse(result);
            return;
          }
        }

        // Set hard timeout
        responseMaxTimer = setTimeout(() => trySettle(), RESPONSE_MAX_WAIT_MS);
        // The MutationObserver will pick up responses and resetSettleTimer
        sendResponse({ ok: true });
      })();

      return true; // keep sendResponse channel open for async
    }
    return true;
  });
})();