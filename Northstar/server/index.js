const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');

/*
 * Northstar's server has two responsibilities:
 *   1. Serve the single browser application over HTTP or HTTPS.
 *   2. Relay WebRTC signaling between one active streamer and its viewers.
 *
 * Media is always peer-to-peer; offers, answers, and ICE candidates contain
 * connection/negotiation IDs so browsers can reject delayed signaling. This is
 * intentionally one global broadcast: there is no room or channel abstraction.
 */

// Runtime configuration. Default certificates live beside this server entry point.
const HTTP_PORT = process.env.PORT || 3000;
const USE_HTTPS = String(process.env.USE_HTTPS || '').toLowerCase() === 'true' || process.env.USE_HTTPS === '1';
const SSL_KEY_PATH = process.env.SSL_KEY || path.join(__dirname, 'certs', 'key.pem');
const SSL_CERT_PATH = process.env.SSL_CERT || path.join(__dirname, 'certs', 'cert.pem');
const CLIENT_DIR = path.join(__dirname, '..', 'client');
const STATIC_ASSETS = new Map([
  ['/', { filePath: path.join(__dirname, '..', 'index.html'), contentType: 'text/html; charset=utf-8' }],
  ['/index.html', { filePath: path.join(__dirname, '..', 'index.html'), contentType: 'text/html; charset=utf-8' }],
  ['/client/styles.css', { filePath: path.join(CLIENT_DIR, 'styles.css'), contentType: 'text/css; charset=utf-8' }],
  ['/client/ui.js', { filePath: path.join(CLIENT_DIR, 'ui.js'), contentType: 'application/javascript; charset=utf-8' }],
  ['/client/lifecycle.js', { filePath: path.join(CLIENT_DIR, 'lifecycle.js'), contentType: 'application/javascript; charset=utf-8' }],
  ['/client/signaling.js', { filePath: path.join(CLIENT_DIR, 'signaling.js'), contentType: 'application/javascript; charset=utf-8' }],
  ['/client/ice-candidates.js', { filePath: path.join(CLIENT_DIR, 'ice-candidates.js'), contentType: 'application/javascript; charset=utf-8' }],
  ['/client/quality-controller.js', { filePath: path.join(CLIENT_DIR, 'quality-controller.js'), contentType: 'application/javascript; charset=utf-8' }],
  ['/client/peer-manager.js', { filePath: path.join(CLIENT_DIR, 'peer-manager.js'), contentType: 'application/javascript; charset=utf-8' }]
]);
const MAX_WS_PAYLOAD = 64 * 1024;
const MAX_CHAT_LENGTH = 1000;
const MAX_DISPLAY_NAME_LENGTH = 24;
const CHAT_RATE_WINDOW_MS = 5000;
const CHAT_RATE_MAX_MESSAGES = 10;
const HEARTBEAT_INTERVAL_MS = 30000;
const VALID_ROLES = new Set(['streamer', 'viewer', 'unknown']);
const ALLOWED_ORIGINS = new Set(
  String(process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map(origin => origin.trim().toLowerCase())
    .filter(Boolean)
);

// Cache allowlisted browser assets in memory to avoid disk reads per request.
const cachedAssets = new Map();
for (const [route, asset] of STATIC_ASSETS) {
  try {
    cachedAssets.set(asset.filePath, fs.readFileSync(asset.filePath));
  } catch (err) {
    if (route === '/') {
      console.error('[Northstar] Failed to preload index.html', err);
    }
  }
}

function sendAssetResponse(req, res, contentType, data) {
  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': data.length,
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(req.method === 'HEAD' ? undefined : data);
}

function handleRequest(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD' });
    res.end('Method Not Allowed');
    return;
  }

  let pathname;
  try {
    pathname = new URL(req.url, 'http://localhost').pathname;
  } catch {
    res.writeHead(400);
    res.end('Bad Request');
    return;
  }

  // Keep the HTTP surface explicitly allowlisted so server source,
  // package files, and TLS credentials can never be reached through the
  // static-file handler.
  const asset = STATIC_ASSETS.get(pathname);
  if (!asset) {
    res.writeHead(404);
    res.end('Not Found');
    return;
  }

  const cached = cachedAssets.get(asset.filePath);
  if (cached) {
    sendAssetResponse(req, res, asset.contentType, cached);
    return;
  }

  fs.readFile(asset.filePath, (err, data) => {
    if (err) {
      console.error(`[Northstar] Failed to read ${pathname}`, err);
      res.writeHead(500);
      res.end('Internal Server Error');
      return;
    }
    cachedAssets.set(asset.filePath, data);
    sendAssetResponse(req, res, asset.contentType, data);
  });
}

// HTTPS is mandatory for screen capture on remote devices; localhost may use HTTP.
let server;
if (USE_HTTPS) {
  let credentials;
  try {
    credentials = {
      key: fs.readFileSync(SSL_KEY_PATH),
      cert: fs.readFileSync(SSL_CERT_PATH)
    };
  } catch (err) {
    console.error('[Northstar] Failed to read SSL key/cert. Set SSL_KEY/SSL_CERT env vars or disable USE_HTTPS.');
    console.error(err);
    process.exit(1);
  }
  server = https.createServer(credentials, handleRequest);
} else {
  server = http.createServer(handleRequest);
}

function isAllowedOrigin(origin, hostHeader) {
  if (!origin) return true; // Non-browser clients (CLI, tests) omit Origin.
  const normalized = String(origin).toLowerCase();
  if (ALLOWED_ORIGINS.has(normalized)) return true;
  try {
    const originUrl = new URL(origin);
    if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') return false;
    return Boolean(hostHeader && originUrl.host.toLowerCase() === String(hostHeader).toLowerCase());
  } catch {
    return false;
  }
}

const wss = new WebSocket.Server({
  server,
  maxPayload: MAX_WS_PAYLOAD,
  verifyClient: ({ origin, req }, callback) => {
    if (isAllowedOrigin(origin, req.headers.host)) {
      callback(true);
      return;
    }
    console.warn(`[Northstar] Rejected cross-origin WebSocket upgrade from ${origin}`);
    callback(false, 403, 'Forbidden');
  }
});

// Connection registry. Client IDs are server-issued and valid for one socket lifetime.
const clientRoles = new Map();
const clientNames = new Map();
const clientIds = new Map();
const clientsById = new Map();
const chatTimestamps = new Map();
// The latest client declaring `streamer` owns the single global broadcast.
let streamerId = null;
let clientCounter = 0;

function safeSend(client, payload) {
  if (!client || client.readyState !== WebSocket.OPEN) return false;
  try {
    client.send(payload, err => {
      if (err) {
        console.warn('[Northstar] WebSocket send failed', err.message || err);
      }
    });
    return true;
  } catch (err) {
    console.warn('[Northstar] WebSocket send threw', err.message || err);
    return false;
  }
}

function broadcastViewerCount() {
  const viewers = [...clientRoles.values()].filter(role => role === 'viewer').length;
  const payload = JSON.stringify({ type: 'viewerCount', count: viewers });

  wss.clients.forEach(client => safeSend(client, payload));
}

function sendToClient(id, payload) {
  return safeSend(clientsById.get(id), payload);
}

function isChatRateLimited(ws) {
  const now = Date.now();
  const recent = (chatTimestamps.get(ws) || []).filter(ts => now - ts < CHAT_RATE_WINDOW_MS);
  if (recent.length >= CHAT_RATE_MAX_MESSAGES) {
    chatTimestamps.set(ws, recent);
    return true;
  }
  recent.push(now);
  chatTimestamps.set(ws, recent);
  return false;
}

function getClientId(ws) {
  return clientIds.get(ws) || null;
}

function sanitizeDisplayName(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/[\u0000-\u001F\u007F]/g, '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return null;
  return cleaned.slice(0, MAX_DISPLAY_NAME_LENGTH);
}

function getDisplayNameForClient(ws) {
  const custom = clientNames.get(ws);
  if (custom) return custom;
  const role = clientRoles.get(ws) || 'unknown';
  if (role === 'streamer') return 'Host';
  if (role === 'viewer') return 'Viewer';
  return 'Guest';
}

// Signaling IDs are opaque browser-generated tokens; only bound their wire size here.
function getNegotiationId(data) {
  return typeof data.negotiationId === 'string'
    && data.negotiationId.length > 0
    && data.negotiationId.length <= 128
    ? data.negotiationId
    : null;
}

function getConnectionId(data) {
  return typeof data.connectionId === 'string'
    && data.connectionId.length > 0
    && data.connectionId.length <= 128
    ? data.connectionId
    : null;
}

const heartbeatInterval = setInterval(() => {
  wss.clients.forEach(ws => {
    if (ws.isAlive === false) {
      ws.terminate();
      return;
    }
    ws.isAlive = false;
    try { ws.ping(); } catch {}
  });
}, HEARTBEAT_INTERVAL_MS);
if (typeof heartbeatInterval.unref === 'function') heartbeatInterval.unref();

wss.on('close', () => {
  clearInterval(heartbeatInterval);
});

wss.on('connection', ws => {
  console.log('[Northstar] New client connected');
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  clientRoles.set(ws, 'unknown');
  const id = `c${++clientCounter}`;
  clientIds.set(ws, id);
  clientsById.set(id, ws);
  safeSend(ws, JSON.stringify({ type: 'hello', id, streamerActive: Boolean(streamerId) }));
  broadcastViewerCount();

  ws.on('message', message => {
    const msgString = message.toString();
    let data;
    const senderId = getClientId(ws);
    const senderRole = clientRoles.get(ws) || 'unknown';

    try {
      data = JSON.parse(msgString);
    } catch {
      console.warn('[Northstar] Dropped malformed JSON message');
      return;
    }

    if (!data || typeof data !== 'object' || Array.isArray(data) || typeof data.type !== 'string') {
      console.warn('[Northstar] Dropped invalid signaling message');
      return;
    }

    if (data.type === 'name') {
      const sanitized = sanitizeDisplayName(data.name);
      if (!sanitized) return;
      clientNames.set(ws, sanitized);
      return;
    }

    // Role messages drive viewer counts and announce the active streamer.
    if (data.type === 'role') {
      const role = data.role;
      if (!VALID_ROLES.has(role)) {
        console.warn('[Northstar] Dropped invalid role value');
        return;
      }
      if (data.name !== undefined) {
        const sanitized = sanitizeDisplayName(data.name);
        if (sanitized) clientNames.set(ws, sanitized);
      }
      const prevRole = senderRole;
      if (role === 'streamer') {
        if (streamerId && streamerId !== senderId) {
          console.warn(`[Northstar] Rejected streamer claim from ${senderId}; ${streamerId} is already live`);
          safeSend(ws, JSON.stringify({ type: 'streamer-busy' }));
          return;
        }
        clientRoles.set(ws, 'streamer');
        streamerId = senderId;
        const readyPayload = JSON.stringify({ type: 'streamer-ready', id: streamerId });
        wss.clients.forEach(client => {
          if (client !== ws) {
            safeSend(client, readyPayload);
          }
        });
      } else {
        clientRoles.set(ws, role);
        if (prevRole === 'streamer' && streamerId === senderId) {
          streamerId = null;
          const leftPayload = JSON.stringify({ type: 'streamer-left' });
          wss.clients.forEach(client => safeSend(client, leftPayload));
        }
      }
      broadcastViewerCount();
      return;
    }

    if (data.type === 'chat') {
      if (typeof data.message !== 'string') return;
      const trimmed = data.message.trim();
      if (!trimmed || trimmed.length > MAX_CHAT_LENGTH) return;
      if (isChatRateLimited(ws)) {
        console.warn(`[Northstar] Rate-limited chat message from ${senderId}`);
        return;
      }
      const sender = getDisplayNameForClient(ws);
      const chatPayload = JSON.stringify({ type: 'chat', message: trimmed, sender, senderId });
      wss.clients.forEach(client => {
        if (client !== ws) safeSend(client, chatPayload);
      });
      return;
    }

    // A viewer asks the current streamer to create or restart its dedicated peer.
    if (data.type === 'request-offer') {
      if (senderRole !== 'viewer') return;
      if (!streamerId) {
        sendToClient(senderId, JSON.stringify({ type: 'streamer-offline' }));
        return;
      }
      sendToClient(streamerId, JSON.stringify({
        type: 'request-offer',
        viewerId: senderId,
        from: senderId,
        iceRestart: data.iceRestart === true,
        connectionId: getConnectionId(data)
      }));
      return;
    }

    // SDP and ICE are relayed strictly between the active streamer and its viewers;
    // sender IDs are always overwritten with the server-owned socket ID.
    if (data.type === 'offer') {
      if (senderId !== streamerId) return;
      const targetId = typeof data.to === 'string'
        ? data.to
        : (typeof data.viewerId === 'string' ? data.viewerId : null);
      if (!targetId) return;
      const targetClient = clientsById.get(targetId);
      if (!targetClient || clientRoles.get(targetClient) !== 'viewer') return;
      safeSend(targetClient, JSON.stringify({
        type: 'offer',
        offer: data.offer,
        iceRestart: data.iceRestart === true,
        negotiationId: getNegotiationId(data),
        connectionId: getConnectionId(data),
        from: senderId,
        to: targetId
      }));
      return;
    }

    if (data.type === 'answer') {
      if (senderRole !== 'viewer' || !streamerId) return;
      const requestedTarget = typeof data.to === 'string' ? data.to : streamerId;
      if (requestedTarget !== streamerId) return;
      sendToClient(streamerId, JSON.stringify({
        type: 'answer',
        answer: data.answer,
        negotiationId: getNegotiationId(data),
        connectionId: getConnectionId(data),
        from: senderId,
        to: streamerId
      }));
      return;
    }

    if (data.type === 'candidate') {
      const requestedTarget = typeof data.to === 'string' ? data.to : null;
      if (senderId === streamerId) {
        if (!requestedTarget) return;
        const targetClient = clientsById.get(requestedTarget);
        if (!targetClient || clientRoles.get(targetClient) !== 'viewer') return;
        safeSend(targetClient, JSON.stringify({
          type: 'candidate',
          candidate: data.candidate,
          negotiationId: getNegotiationId(data),
          connectionId: getConnectionId(data),
          from: senderId,
          to: requestedTarget
        }));
        return;
      }
      if (senderRole === 'viewer' && streamerId) {
        if (requestedTarget && requestedTarget !== streamerId) return;
        sendToClient(streamerId, JSON.stringify({
          type: 'candidate',
          candidate: data.candidate,
          negotiationId: getNegotiationId(data),
          connectionId: getConnectionId(data),
          from: senderId,
          to: streamerId
        }));
      }
      return;
    }
  });

  // Disconnect cleanup informs the affected side and keeps the viewer count exact.
  ws.on('close', () => {
    console.log('[Northstar] Client disconnected');
    const id = getClientId(ws);
    const prevRole = clientRoles.get(ws) || 'unknown';
    clientRoles.delete(ws);
    clientNames.delete(ws);
    clientIds.delete(ws);
    chatTimestamps.delete(ws);
    if (id) {
      clientsById.delete(id);
    }
    if (streamerId && id && streamerId === id) {
      streamerId = null;
      const leftPayload = JSON.stringify({ type: 'streamer-left' });
      wss.clients.forEach(client => safeSend(client, leftPayload));
    } else if (prevRole === 'viewer' && streamerId && id) {
      sendToClient(streamerId, JSON.stringify({ type: 'peer-left', viewerId: id }));
    }
    broadcastViewerCount();
  });

  ws.on('error', err => {
    console.error('[Northstar] Socket error', err);
  });
});

server.on('error', err => {
  console.error('[Northstar] Server error:', err.message || err);
  process.exit(1);
});

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[Northstar] Received ${signal}, shutting down...`);
  clearInterval(heartbeatInterval);
  wss.close(() => {
    server.close(() => process.exit(0));
  });
  setTimeout(() => process.exit(0), 2000).unref?.();
}
process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));

server.listen(HTTP_PORT, () => {
  const protocol = USE_HTTPS ? 'https' : 'http';
  const wsProtocol = USE_HTTPS ? 'wss' : 'ws';
  console.log(`[Northstar] ${protocol.toUpperCase()} + ${wsProtocol.toUpperCase()} server running on port ${HTTP_PORT}`);
  if (!USE_HTTPS) {
    console.log('[Northstar] Tip: Screen sharing via getDisplayMedia requires HTTPS. Enable USE_HTTPS=1 to serve over TLS.');
  }
});
