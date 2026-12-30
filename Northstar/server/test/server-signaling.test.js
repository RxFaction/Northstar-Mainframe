const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const WebSocket = require('ws');

const SERVER_PATH = path.resolve(__dirname, '..', 'index.js');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

function waitFor(predicate, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const timer = setInterval(() => {
      const value = predicate();
      if (value) {
        clearInterval(timer);
        resolve(value);
      } else if (Date.now() - start > timeoutMs) {
        clearInterval(timer);
        reject(new Error('Timed out waiting for condition'));
      }
    }, 20);
  });
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function startServer(extraEnv = {}) {
  const port = await getFreePort();
  const child = spawn(process.execPath, [SERVER_PATH], {
    env: { ...process.env, PORT: String(port), USE_HTTPS: '0', ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk.toString(); });
  child.stderr.on('data', chunk => { stderr += chunk.toString(); });
  await waitFor(() => stdout.includes(`running on port ${port}`), 4000);
  return {
    port,
    child,
    getStderr: () => stderr,
    stop: () => new Promise(resolve => {
      if (child.exitCode !== null) return resolve();
      child.once('exit', () => resolve());
      child.kill();
    })
  };
}

function httpRequest(port, method, reqPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: reqPath, method }, res => {
      let body = '';
      res.on('data', chunk => { body += chunk.toString(); });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

function connectWs(port, headers = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers });
    const messages = [];
    ws.on('message', raw => {
      try { messages.push(JSON.parse(raw.toString())); } catch { messages.push(raw.toString()); }
    });
    ws.once('open', () => resolve({ ws, messages }));
    ws.once('error', reject);
    ws.once('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
  });
}

test('HTTP allowlist, methods, and security headers', async () => {
  const srv = await startServer();
  try {
    const root = await httpRequest(srv.port, 'GET', '/');
    assert.equal(root.status, 200);
    assert.equal(root.headers['x-content-type-options'], 'nosniff');
    assert.match(root.body, /<!DOCTYPE html>/i);

    const index = await httpRequest(srv.port, 'GET', '/index.html');
    assert.equal(index.status, 200);

    const head = await httpRequest(srv.port, 'HEAD', '/');
    assert.equal(head.status, 200);
    assert.equal(head.body.length, 0);
    assert.ok(Number(head.headers['content-length']) > 0);

    assert.equal((await httpRequest(srv.port, 'POST', '/')).status, 405);
    for (const blocked of ['/server/index.js', '/package.json', '/../README.md', '/%2e%2e/README.md', '/certs/key.pem']) {
      assert.equal((await httpRequest(srv.port, 'GET', blocked)).status, 404, blocked);
    }
  } finally {
    await srv.stop();
  }
});

test('Server survives malformed JSON and JSON primitives (BUG-01)', async () => {
  const srv = await startServer();
  try {
    const c1 = await connectWs(srv.port);
    const c2 = await connectWs(srv.port);
    await waitFor(() => c1.messages.find(m => m.type === 'hello'));
    await waitFor(() => c2.messages.find(m => m.type === 'hello'));

    for (const payload of ['{bad json', 'null', '42', '"null"', 'true', '[]', '{}', '{"type":123}']) {
      c1.ws.send(payload);
    }
    c1.ws.send(JSON.stringify({ type: 'chat', message: 'still alive' }));

    const msg = await waitFor(() => c2.messages.find(m => m.type === 'chat' && m.message === 'still alive'));
    assert.equal(msg.message, 'still alive');
    assert.equal(srv.child.exitCode, null);

    c1.ws.close();
    c2.ws.close();
  } finally {
    await srv.stop();
  }
});

test('Origin validation and maxPayload enforcement (BUG-10)', async () => {
  const srv = await startServer({ ALLOWED_ORIGINS: 'https://allowed.example' });
  try {
    await assert.rejects(() => connectWs(srv.port, { Origin: 'https://evil.example' }), /HTTP 403/);
    await assert.rejects(() => connectWs(srv.port, { Origin: 'null' }), /HTTP 403/);

    const same = await connectWs(srv.port, { Origin: `http://127.0.0.1:${srv.port}` });
    const allowlisted = await connectWs(srv.port, { Origin: 'https://allowed.example' });
    same.ws.close();
    allowlisted.ws.close();

    const oversized = await connectWs(srv.port);
    const closeCode = await new Promise(resolve => {
      oversized.ws.once('close', code => resolve(code));
      oversized.ws.send('A'.repeat(100_000));
    });
    assert.equal(closeCode, 1009);
    assert.equal(srv.child.exitCode, null);
  } finally {
    await srv.stop();
  }
});

test('Chat validation and rate limiting (BUG-10)', async () => {
  const srv = await startServer();
  try {
    const sender = await connectWs(srv.port);
    const receiver = await connectWs(srv.port);
    await waitFor(() => sender.messages.find(m => m.type === 'hello'));
    await waitFor(() => receiver.messages.find(m => m.type === 'hello'));

    sender.ws.send(JSON.stringify({ type: 'chat', message: { nested: true } }));
    sender.ws.send(JSON.stringify({ type: 'chat', message: '   ' }));
    sender.ws.send(JSON.stringify({ type: 'chat', message: 'X'.repeat(1001) }));
    for (let i = 1; i <= 15; i += 1) {
      sender.ws.send(JSON.stringify({ type: 'chat', message: `msg-${i}` }));
    }
    await sleep(150);

    const chats = receiver.messages.filter(m => m.type === 'chat');
    assert.equal(chats.length, 10);
    assert.ok(chats.every(m => typeof m.message === 'string' && m.message.startsWith('msg-')));

    sender.ws.close();
    receiver.ws.close();
  } finally {
    await srv.stop();
  }
});

test('Role allowlist, slot lock, peer-left filtering, and scoped relay (BUG-06, BUG-11)', async () => {
  const srv = await startServer();
  try {
    const s1 = await connectWs(srv.port);
    const s2 = await connectWs(srv.port);
    const v1 = await connectWs(srv.port);
    const v2 = await connectWs(srv.port);
    const idle = await connectWs(srv.port);

    const s1Id = (await waitFor(() => s1.messages.find(m => m.type === 'hello'))).id;
    const s2Id = (await waitFor(() => s2.messages.find(m => m.type === 'hello'))).id;
    const v1Id = (await waitFor(() => v1.messages.find(m => m.type === 'hello'))).id;
    const v2Id = (await waitFor(() => v2.messages.find(m => m.type === 'hello'))).id;
    await waitFor(() => idle.messages.find(m => m.type === 'hello'));

    // Invalid role dropped
    idle.ws.send(JSON.stringify({ type: 'role', role: 'admin' }));

    s1.ws.send(JSON.stringify({ type: 'role', role: 'streamer' }));
    v1.ws.send(JSON.stringify({ type: 'role', role: 'viewer' }));
    v2.ws.send(JSON.stringify({ type: 'role', role: 'viewer' }));
    await waitFor(() => s1.messages.some(m => m.type === 'viewerCount' && m.count === 2));

    // Unknown socket disconnect must not emit peer-left
    const s1BeforeIdleClose = s1.messages.length;
    idle.ws.close();
    await sleep(100);
    assert.equal(s1.messages.slice(s1BeforeIdleClose).some(m => m.type === 'peer-left'), false);

    // Late joiner sees streamerActive: true
    const late = await connectWs(srv.port);
    const lateHello = await waitFor(() => late.messages.find(m => m.type === 'hello'));
    assert.equal(lateHello.streamerActive, true);
    late.ws.close();

    // Unauthorized viewer->viewer relays blocked
    const v2Before = v2.messages.length;
    v1.ws.send(JSON.stringify({ type: 'offer', to: v2Id, offer: { type: 'offer', sdp: 'fake' } }));
    v1.ws.send(JSON.stringify({ type: 'answer', to: v2Id, answer: { type: 'answer', sdp: 'fake' } }));
    v1.ws.send(JSON.stringify({ type: 'candidate', to: v2Id, candidate: { candidate: 'fake' } }));
    await sleep(100);
    assert.equal(v2.messages.slice(v2Before).some(m => ['offer', 'answer', 'candidate'].includes(m.type)), false);

    // Legitimate signaling works and overwrites forged `from`
    v1.ws.send(JSON.stringify({ type: 'request-offer', connectionId: 'c1' }));
    const reqOffer = await waitFor(() => s1.messages.find(m => m.type === 'request-offer'));
    assert.equal(reqOffer.from, v1Id);

    s1.ws.send(JSON.stringify({ type: 'offer', to: v1Id, from: 'SPOOF', offer: { type: 'offer', sdp: 'v=0' }, connectionId: 'c1', negotiationId: 'n1' }));
    const offer = await waitFor(() => v1.messages.find(m => m.type === 'offer'));
    assert.equal(offer.from, s1Id);

    v1.ws.send(JSON.stringify({ type: 'answer', to: s1Id, answer: { type: 'answer', sdp: 'v=0' }, connectionId: 'c1', negotiationId: 'n1' }));
    const answer = await waitFor(() => s1.messages.find(m => m.type === 'answer'));
    assert.equal(answer.from, v1Id);

    // Second streamer rejected while s1 is live
    s2.ws.send(JSON.stringify({ type: 'role', role: 'streamer' }));
    await waitFor(() => s2.messages.find(m => m.type === 'streamer-busy'));
    const v2BeforeHijack = v2.messages.length;
    s2.ws.send(JSON.stringify({ type: 'offer', to: v2Id, offer: { type: 'offer', sdp: 'hijack' } }));
    await sleep(80);
    assert.equal(v2.messages.slice(v2BeforeHijack).some(m => m.type === 'offer'), false);

    // Once s1 stops, s2 can claim the slot
    s1.ws.send(JSON.stringify({ type: 'role', role: 'unknown' }));
    await waitFor(() => v1.messages.find(m => m.type === 'streamer-left'));
    s2.ws.send(JSON.stringify({ type: 'role', role: 'streamer' }));
    const switched = await waitFor(() => v1.messages.find(m => m.type === 'streamer-ready' && m.id === s2Id));
    assert.equal(switched.id, s2Id);

    // Viewer disconnect emits peer-left to active streamer
    const s2BeforeV1Close = s2.messages.length;
    v1.ws.close();
    const peerLeft = await waitFor(() => s2.messages.slice(s2BeforeV1Close).find(m => m.type === 'peer-left'));
    assert.equal(peerLeft.viewerId, v1Id);

    s1.ws.close();
    s2.ws.close();
    v2.ws.close();
  } finally {
    await srv.stop();
  }
});

test('Display names attach to chat messages and sanitize control chars', async () => {
  const srv = await startServer();
  try {
    const host = await connectWs(srv.port);
    const alice = await connectWs(srv.port);
    const bob = await connectWs(srv.port);
    await waitFor(() => host.messages.find(m => m.type === 'hello'));
    await waitFor(() => alice.messages.find(m => m.type === 'hello'));
    await waitFor(() => bob.messages.find(m => m.type === 'hello'));

    host.ws.send(JSON.stringify({ type: 'role', role: 'streamer' }));
    alice.ws.send(JSON.stringify({ type: 'role', role: 'viewer', name: '  Alice\n  Lee  ' }));
    bob.ws.send(JSON.stringify({ type: 'role', role: 'viewer' }));
    bob.ws.send(JSON.stringify({ type: 'name', name: 'Bob_The_Viewer_With_A_Very_Long_Display_Name' }));
    await sleep(60);

    alice.ws.send(JSON.stringify({ type: 'chat', message: 'Hi from Alice' }));
    host.ws.send(JSON.stringify({ type: 'chat', message: 'Welcome in' }));
    bob.ws.send(JSON.stringify({ type: 'chat', message: 'Hello!' }));

    const aliceChat = await waitFor(() => bob.messages.find(m => m.type === 'chat' && m.message === 'Hi from Alice'));
    assert.equal(aliceChat.sender, 'Alice Lee');
    assert.ok(typeof aliceChat.senderId === 'string' && aliceChat.senderId.length > 0);

    const hostChat = await waitFor(() => alice.messages.find(m => m.type === 'chat' && m.message === 'Welcome in'));
    assert.equal(hostChat.sender, 'Host');

    const bobChat = await waitFor(() => alice.messages.find(m => m.type === 'chat' && m.message === 'Hello!'));
    assert.equal(bobChat.sender.length, 24);
    assert.equal(bobChat.sender, 'Bob_The_Viewer_With_A_Ve');

    host.ws.close();
    alice.ws.close();
    bob.ws.close();
  } finally {
    await srv.stop();
  }
});
