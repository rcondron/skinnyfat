const DEFAULT_SERVER = 'http://localhost:3000';

async function getServerUrl() {
  const { serverUrl } = await chrome.storage.local.get('serverUrl');
  return (serverUrl || DEFAULT_SERVER).replace(/\/+$/, '');
}

function wsUrlFromHttp(httpUrl) {
  if (httpUrl.startsWith('https://')) return 'wss://' + httpUrl.slice('https://'.length);
  if (httpUrl.startsWith('http://')) return 'ws://' + httpUrl.slice('http://'.length);
  return httpUrl;
}

async function getKeys() {
  const { keys } = await chrome.storage.local.get('keys');
  return Array.isArray(keys) ? keys : [];
}

async function saveKeys(keys) {
  await chrome.storage.local.set({ keys });
}

const bridges = new Map();

function getKeyEntry(keys, key) {
  return keys.find((k) => k.key === key);
}

async function generateKey() {
  const server = await getServerUrl();
  const resp = await fetch(`${server}/getkey`);
  if (!resp.ok) throw new Error(`getkey http ${resp.status}`);
  const data = await resp.json();
  if (!data.key) throw new Error('no key in response');
  const keys = await getKeys();
  if (!getKeyEntry(keys, data.key)) {
    keys.push({ key: data.key, addedAt: Date.now() });
    await saveKeys(keys);
  }
  return data.key;
}

async function addKey(key) {
  const server = await getServerUrl();
  const resp = await fetch(`${server}/checkkey`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key }),
  });
  if (!resp.ok) throw new Error(`checkkey http ${resp.status}`);
  const data = await resp.json();
  if (!data.exists) throw new Error('Key not recognized by server.');
  const keys = await getKeys();
  if (getKeyEntry(keys, key)) return;
  keys.push({ key, addedAt: Date.now() });
  await saveKeys(keys);
}

async function removeKey(key) {
  await stopShare(key);
  const keys = await getKeys();
  await saveKeys(keys.filter((k) => k.key !== key));
}

async function buildState() {
  const serverUrl = await getServerUrl();
  const keys = await getKeys();
  return {
    serverUrl,
    keys: keys.map((k) => {
      const bridge = bridges.get(k.key);
      return {
        ...k,
        sharing: bridge
          ? { tabId: bridge.tabId, tabTitle: bridge.tabTitle, tabUrl: bridge.tabUrl }
          : null,
      };
    }),
  };
}

async function shareTab({ key, tabId, tabTitle, tabUrl }) {
  const keys = await getKeys();
  if (!getKeyEntry(keys, key)) throw new Error('Key not in storage.');

  for (const [otherKey, bridge] of bridges.entries()) {
    if (otherKey !== key && bridge.tabId === tabId) {
      throw new Error('That tab is already shared with another key.');
    }
  }
  if (bridges.has(key)) {
    await stopShare(key);
  }

  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['content.js'],
    });
  } catch (err) {
    throw new Error(`Cannot inject content script: ${err.message || err}`);
  }

  const server = await getServerUrl();
  const wsBase = wsUrlFromHttp(server);
  const url = `${wsBase}/ws?key=${encodeURIComponent(key)}&role=provider`;

  return new Promise((resolve, reject) => {
    let settled = false;
    let ws;
    try {
      ws = new WebSocket(url);
    } catch (err) {
      return reject(err);
    }

    const bridge = { key, tabId, tabTitle, tabUrl, ws, manualStop: false, pendingApiPrompts: new Map() };

    ws.onopen = () => {
      bridges.set(key, bridge);
      chrome.tabs
        .sendMessage(tabId, { type: 'bridge.start', key })
        .catch(() => {});
      if (!settled) {
        settled = true;
        resolve({ ok: true });
      }
    };

    ws.onmessage = (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch (_) {
        return;
      }

      // ── API prompt from external agent ──
      if (msg.type === 'api.prompt') {
        // Forward to content script to inject into the tab
        chrome.tabs.sendMessage(tabId, { type: 'bridge.fromApi', payload: msg }).catch(() => {});
        return;
      }

      // ── Legacy monitor messages ──
      if (msg.from === 'monitor') {
        chrome.tabs.sendMessage(tabId, { type: 'bridge.fromMonitor', payload: msg }).catch(() => {});
      } else if (msg.type === 'error') {
        if (!settled) {
          settled = true;
          reject(new Error(msg.error || 'ws_error'));
        }
      }
    };

    ws.onerror = () => {
      if (!settled) {
        settled = true;
        reject(new Error('WebSocket error'));
      }
    };

    ws.onclose = () => {
      const current = bridges.get(key);
      if (current && current.ws === ws) {
        bridges.delete(key);
        chrome.tabs
          .sendMessage(tabId, { type: 'bridge.stop' })
          .catch(() => {});
      }
      if (!settled) {
        settled = true;
        reject(new Error('WebSocket closed before open'));
      }
    };
  });
}

async function stopShare(key) {
  const bridge = bridges.get(key);
  if (!bridge) return;
  bridge.manualStop = true;
  try { bridge.ws.close(1000, 'stopped'); } catch (_) {}
  bridges.delete(key);
  try {
    await chrome.tabs.sendMessage(bridge.tabId, { type: 'bridge.stop' });
  } catch (_) {}
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
      if (msg.type === 'getState') {
        sendResponse(await buildState());
        return;
      }
      if (msg.type === 'generateKey') {
        const key = await generateKey();
        sendResponse({ ok: true, key });
        return;
      }
      if (msg.type === 'addKey') {
        await addKey(msg.key);
        sendResponse({ ok: true });
        return;
      }
      if (msg.type === 'removeKey') {
        await removeKey(msg.key);
        sendResponse({ ok: true });
        return;
      }
      if (msg.type === 'shareTab') {
        await shareTab({
          key: msg.key,
          tabId: msg.tabId,
          tabTitle: msg.tabTitle,
          tabUrl: msg.tabUrl,
        });
        sendResponse({ ok: true });
        return;
      }
      if (msg.type === 'stopShare') {
        await stopShare(msg.key);
        sendResponse({ ok: true });
        return;
      }
      // ── Tab message (observed AI response) routed back to server ──
      if (msg.type === 'bridge.fromTab') {
        const tabId = sender.tab && sender.tab.id;
        const bridge = [...bridges.values()].find((b) => b.tabId === tabId);
        if (bridge && bridge.ws.readyState === WebSocket.OPEN) {
          // If this is an api.response (from a prior api.prompt), send it as such
          if (msg.payload && msg.payload.type === 'api.response') {
            bridge.ws.send(JSON.stringify(msg.payload));
          } else {
            // Legacy: just forward the chat message
            bridge.ws.send(JSON.stringify(msg.payload));
          }
        }
        sendResponse({ ok: true });
        return;
      }
      sendResponse({ error: 'unknown_message' });
    } catch (err) {
      sendResponse({ error: err.message || String(err) });
    }
  })();
  return true;
});

chrome.tabs.onRemoved.addListener((tabId) => {
  for (const [key, bridge] of bridges.entries()) {
    if (bridge.tabId === tabId) {
      try { bridge.ws.close(1000, 'tab_closed'); } catch (_) {}
      bridges.delete(key);
    }
  }
});