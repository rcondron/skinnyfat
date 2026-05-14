const { findKey } = require('./db');

const rooms = new Map();

function getRoom(key) {
  let room = rooms.get(key);
  if (!room) {
    room = { provider: null, monitors: new Set() };
    rooms.set(key, room);
  }
  return room;
}

function cleanupRoom(key) {
  const room = rooms.get(key);
  if (!room) return;
  if (!room.provider && room.monitors.size === 0) {
    rooms.delete(key);
  }
}

function safeSend(ws, payload) {
  if (ws.readyState !== ws.OPEN) return;
  try {
    ws.send(typeof payload === 'string' ? payload : JSON.stringify(payload));
  } catch (_) {
    // ignore
  }
}

function broadcastToMonitors(room, payload) {
  for (const monitor of room.monitors) {
    safeSend(monitor, payload);
  }
}

function attachBridge(wss, pendingRequests) {
  wss.on('connection', (ws, req) => {
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch (_) {
      safeSend(ws, { type: 'error', error: 'bad_url' });
      ws.close(1008, 'bad_url');
      return;
    }

    const key = url.searchParams.get('key');
    const role = url.searchParams.get('role') || 'monitor';

    if (!key) {
      safeSend(ws, { type: 'error', error: 'missing_key' });
      ws.close(1008, 'missing_key');
      return;
    }
    if (role !== 'provider' && role !== 'monitor') {
      safeSend(ws, { type: 'error', error: 'bad_role' });
      ws.close(1008, 'bad_role');
      return;
    }

    const record = findKey(key);
    if (!record) {
      safeSend(ws, { type: 'error', error: 'invalid_key' });
      ws.close(1008, 'invalid_key');
      return;
    }

    const room = getRoom(key);

    if (role === 'provider') {
      if (room.provider && room.provider.readyState === room.provider.OPEN) {
        safeSend(ws, { type: 'error', error: 'provider_already_connected' });
        ws.close(1008, 'provider_already_connected');
        return;
      }
      room.provider = ws;
      ws._role = 'provider';
      ws._key = key;
      safeSend(ws, { type: 'connected', role: 'provider', key });
      broadcastToMonitors(room, { type: 'provider_status', online: true });
    } else {
      room.monitors.add(ws);
      ws._role = 'monitor';
      ws._key = key;
      safeSend(ws, {
        type: 'connected',
        role: 'monitor',
        key,
        provider_online: !!(room.provider && room.provider.readyState === room.provider.OPEN),
      });
    }

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch (_) {
        safeSend(ws, { type: 'error', error: 'invalid_json' });
        return;
      }

      const currentRoom = rooms.get(key);
      if (!currentRoom) return;

      // ── API response routing ──
      if (msg.type === 'api.response' && msg.requestId && pendingRequests) {
        const pending = pendingRequests.get(msg.requestId);
        if (pending) {
          clearTimeout(pending.timer);
          pendingRequests.delete(msg.requestId);
          pending.resolve(msg);
        }
        return;
      }

      if (msg.type === 'api.error' && msg.requestId && pendingRequests) {
        const pending = pendingRequests.get(msg.requestId);
        if (pending) {
          clearTimeout(pending.timer);
          pendingRequests.delete(msg.requestId);
          pending.reject(new Error(msg.error?.message || msg.error || 'api_error'));
        }
        return;
      }

      if (ws._role === 'provider') {
        broadcastToMonitors(currentRoom, { ...msg, from: 'provider' });
      } else {
        if (currentRoom.provider && currentRoom.provider.readyState === currentRoom.provider.OPEN) {
          safeSend(currentRoom.provider, { ...msg, from: 'monitor' });
        } else {
          safeSend(ws, { type: 'error', error: 'provider_offline' });
        }
      }
    });

    ws.on('close', () => {
      const currentRoom = rooms.get(key);
      if (!currentRoom) return;
      if (ws._role === 'provider' && currentRoom.provider === ws) {
        currentRoom.provider = null;
        broadcastToMonitors(currentRoom, { type: 'provider_status', online: false });
        // Cancel any pending API requests for this key
        if (pendingRequests) {
          for (const [reqId, pending] of pendingRequests.entries()) {
            if (reqId.startsWith(ws._key)) continue; // can't match by key directly
          }
        }
      } else if (ws._role === 'monitor') {
        currentRoom.monitors.delete(ws);
      }
      cleanupRoom(key);
    });
  });
}

module.exports = { attachBridge, getRoom };