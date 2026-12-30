const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const HTML_PATH = path.resolve(__dirname, '..', '..', 'index.html');
const CLIENT_ROOT = path.resolve(__dirname, '..', '..');
const HTML_SOURCE = fs.readFileSync(HTML_PATH, 'utf8');
const SCRIPT_SOURCE = Array.from(
  HTML_SOURCE.matchAll(/<script\s+src="(\/client\/[^"]+)"><\/script>/g),
  match => fs.readFileSync(path.join(CLIENT_ROOT, match[1]), 'utf8')
).join('\n');

function createHarness({ withAudioContext = true, withDisplayMedia = true, rejectPlay = false } = {}) {
  const createdPeers = [];
  const sockets = [];
  const warnings = [];
  const audioCtxEvents = [];
  const elements = new Map();
  let scheduledReconnect = null;

  const makeEl = id => {
    const classes = new Set();
    const listeners = new Map();
    const attrs = new Map();
    return {
      id,
      value: id === 'volumeSlider' ? '1' : '',
      hidden: id === 'playFallbackBtn' || id === 'viewerControls' || id === 'liveBadge' || id === 'pipBtn' || id === 'muteIconOff',
      muted: false,
      volume: 1,
      srcObject: null,
      textContent: '',
      dataset: {},
      style: {},
      className: '',
      scrollTop: 0,
      scrollHeight: 0,
      parentElement: null,
      children: [],
      classList: {
        add: (...c) => c.forEach(x => classes.add(x)),
        remove: (...c) => c.forEach(x => classes.delete(x)),
        contains: c => classes.has(c),
        toggle: c => { if (classes.has(c)) { classes.delete(c); return false; } classes.add(c); return true; }
      },
      setAttribute: (k, v) => attrs.set(k, v),
      getAttribute: k => attrs.get(k),
      addEventListener: (t, fn) => {
        if (!listeners.has(t)) listeners.set(t, []);
        listeners.get(t).push(fn);
      },
      dispatch: (t, ev = {}) => {
        for (const fn of (listeners.get(t) || [])) fn(ev);
      },
      contains: () => false,
      focus: () => {},
      play: () => (rejectPlay ? Promise.reject(new Error('NotAllowedError')) : Promise.resolve()),
      appendChild(child) { this.children.push(child); }
    };
  };

  for (const id of [
    'videoShell', 'localVideo', 'remoteVideo', 'stagePlaceholder', 'playFallbackBtn',
    'viewerControls', 'muteBtn', 'muteIconOn', 'muteIconOff', 'volumeSlider', 'pipBtn',
    'fullscreenBtn', 'liveBadge', 'viewerCount', 'contentHint', 'settingsToggle',
    'streamSettings', 'codecProfile', 'qualityProfile', 'chatForm', 'chatInput',
    'chatMessages', 'chatIdentity', 'nameModal', 'nameForm', 'viewerNameInput',
    'viewerNameError', 'nameCancelBtn', 'secureWarning', 'signalStatus'
  ]) {
    elements.set(id, makeEl(id));
  }

  class FakeMediaStream {
    constructor(tracks = []) { this._tracks = [...tracks]; }
    getTracks() { return [...this._tracks]; }
    getVideoTracks() { return this._tracks.filter(t => t.kind === 'video'); }
    getAudioTracks() { return this._tracks.filter(t => t.kind === 'audio'); }
    addTrack(t) { this._tracks.push(t); }
  }

  class FakeAudioContext {
    constructor() { this.state = 'suspended'; audioCtxEvents.push('created'); }
    resume() { this.state = 'running'; audioCtxEvents.push('resumed'); return Promise.resolve(); }
    createMediaStreamDestination() {
      const track = { kind: 'audio', id: 'mixed-audio', stop: () => audioCtxEvents.push('mixed-stopped') };
      return { stream: new FakeMediaStream([track]) };
    }
    createMediaStreamSource(stream) {
      return { connect: () => audioCtxEvents.push(`connected:${stream.getAudioTracks()[0]?.id}`) };
    }
    close() { audioCtxEvents.push('closed'); return Promise.resolve(); }
  }

  class FakeRTCPeerConnection {
    constructor(config) {
      this.config = config;
      this.signalingState = 'stable';
      this.iceConnectionState = 'new';
      this.remoteDescription = null;
      this.localDescription = null;
      this.addedCandidates = [];
      this._senders = [];
      this._failSetRemote = false;
      createdPeers.push(this);
    }
    addTrack(track, stream) {
      this._senders.push({ track, stream, getParameters: () => ({ encodings: [{}] }), setParameters: async () => {} });
    }
    getSenders() { return this._senders; }
    getTransceivers() { return this._senders.map(s => ({ sender: s, setCodecPreferences: () => {} })); }
    async createOffer() { return { type: 'offer', sdp: 'v=0' }; }
    async createAnswer() { return { type: 'answer', sdp: 'v=0' }; }
    async setLocalDescription(desc) {
      this.localDescription = desc;
      this.signalingState = desc.type === 'offer' ? 'have-local-offer' : 'stable';
    }
    async setRemoteDescription(desc) {
      if (this._failSetRemote) throw new Error('Simulated invalid SDP');
      this.remoteDescription = desc;
      this.signalingState = desc.type === 'offer' ? 'have-remote-offer' : 'stable';
    }
    async addIceCandidate(c) { this.addedCandidates.push(c); }
    restartIce() {}
    close() { this.signalingState = 'closed'; this.iceConnectionState = 'closed'; }
  }

  class FakeWebSocket {
    static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
    constructor(url) {
      this.url = url;
      this.readyState = FakeWebSocket.OPEN;
      this.sent = [];
      this.listeners = new Map();
      sockets.push(this);
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    emit(type, ev = {}) {
      for (const fn of (this.listeners.get(type) || [])) fn(ev);
    }
    send(data) {
      if (this.readyState !== FakeWebSocket.OPEN) throw new Error('send while not OPEN');
      this.sent.push(JSON.parse(data));
    }
  }

  const sandbox = {
    window: {
      isSecureContext: true,
      location: { protocol: 'http:', host: 'localhost:3000', hostname: 'localhost' },
      innerWidth: 1280,
      innerHeight: 800,
      matchMedia: () => ({ matches: false }),
      addEventListener: () => {},
      visualViewport: null,
      AudioContext: withAudioContext ? FakeAudioContext : undefined
    },
    document: {
      body: makeEl('body'),
      pictureInPictureEnabled: true,
      getElementById: id => elements.get(id) || null,
      querySelector: () => makeEl('q'),
      createElement: tag => makeEl(tag),
      addEventListener: () => {}
    },
    navigator: { mediaDevices: withDisplayMedia ? { getDisplayMedia: async () => new FakeMediaStream() } : {} },
    WebSocket: FakeWebSocket,
    RTCPeerConnection: FakeRTCPeerConnection,
    RTCIceCandidate: class { constructor(init) { Object.assign(this, init); } },
    RTCSessionDescription: class { constructor(init) { Object.assign(this, init); } },
    MediaStream: FakeMediaStream,
    Blob: class {},
    console: { log: () => {}, warn: (...a) => warnings.push(a.join(' ')), error: () => {} },
    alert: () => {},
    setTimeout: fn => { scheduledReconnect = fn; return 1; },
    clearTimeout: () => {},
    setInterval,
    clearInterval,
    Promise, JSON, Map, Set, WeakMap, Object, Array, Number, String, Boolean, Math, Date, Error
  };
  vm.createContext(sandbox);
  vm.runInContext(SCRIPT_SOURCE, sandbox);
  return { sandbox, createdPeers, sockets, warnings, audioCtxEvents, elements, runReconnect: () => scheduledReconnect?.() };
}

test('onSocketMessage ignores malformed JSON, primitives, and non-string chat (BUG-09)', async () => {
  const h = createHarness();
  const ws = h.sockets[0];
  for (const data of ['{bad', 'null', '42', '"null"', '[]', '{}', '{"type":123}', '{"type":"chat","message":{"bad":1}}']) {
    ws.emit('message', { data });
  }
  ws.emit('message', { data: JSON.stringify({ type: 'chat', message: 'valid' }) });
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(h.elements.get('chatMessages').children.map(c => c.textContent), ['valid']);
});

test('WebSocket reconnect, offline chat guard, and streamer-busy handling (BUG-05)', async () => {
  const h = createHarness();
  const first = h.sockets[0];
  assert.deepEqual([...first.listeners.keys()], ['open', 'message', 'error', 'close']);
  first.emit('open');

  first.readyState = 3;
  first.emit('close');
  assert.match(h.elements.get('signalStatus').textContent, /Reconnecting/);

  h.elements.get('chatInput').value = 'draft';
  vm.runInContext('sendMessage()', h.sandbox);
  assert.equal(h.elements.get('chatInput').value, 'draft');
  assert.equal(h.elements.get('chatMessages').children.length, 0);

  vm.runInContext('role = "viewer"', h.sandbox);
  h.runReconnect();
  const second = h.sockets[1];
  second.emit('open');
  assert.equal(h.elements.get('signalStatus').classList.contains('hidden'), true);
  assert.ok(second.sent.some(m => m.type === 'role' && m.role === 'viewer'));
  assert.ok(second.sent.some(m => m.type === 'request-offer'));

  vm.runInContext('role = "streamer"; lifecycleState = "publishing";', h.sandbox);
  second.emit('message', { data: JSON.stringify({ type: 'streamer-busy' }) });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(vm.runInContext('role', h.sandbox), null);
  assert.equal(vm.runInContext('streamerActive', h.sandbox), true);
  second.emit('message', { data: JSON.stringify({ type: 'streamer-left' }) });
  assert.equal(vm.runInContext('streamerActive', h.sandbox), false);
});

test('Dual audio mixing, single-audio skip, fallback, and teardown (BUG-04)', async () => {
  const h = createHarness({ withAudioContext: true });
  vm.runInContext(`
    localStream = new MediaStream([{ kind: 'video', id: 'v', stop() {} }, { kind: 'audio', id: 'screen-a', stop() {} }]);
    micStream = new MediaStream([{ kind: 'audio', id: 'mic-a', stop() {} }]);
    const mixed = createMixedAudioStream(localStream, micStream);
    mixedAudioContext = mixed.audioContext;
    mixedAudioStream = mixed.stream;
    lifecycleState = 'publishing';
  `, h.sandbox);
  const mixedTracks = vm.runInContext('getOutboundTracks()', h.sandbox);
  assert.deepEqual(Array.from(mixedTracks, t => `${t.track.kind}:${t.track.id}`), ['video:v', 'audio:mixed-audio']);
  await vm.runInContext('stopLifecycleResources()', h.sandbox);
  assert.ok(h.audioCtxEvents.includes('mixed-stopped'));
  assert.ok(h.audioCtxEvents.includes('closed'));

  const hFallback = createHarness({ withAudioContext: false });
  vm.runInContext(`
    localStream = new MediaStream([{ kind: 'video', id: 'v' }, { kind: 'audio', id: 'screen-a' }]);
    micStream = new MediaStream([{ kind: 'audio', id: 'mic-a' }]);
    const mixed = createMixedAudioStream(localStream, micStream);
    mixedAudioContext = mixed.audioContext;
    mixedAudioStream = mixed.stream;
  `, hFallback.sandbox);
  assert.equal(vm.runInContext('getOutboundTracks()', hFallback.sandbox).length, 3);
});

test('ICE candidate pruning, retired rejection, and FIFO eviction (BUG-07)', async () => {
  const h = createHarness();
  const pc = vm.runInContext('new RTCPeerConnection({})', h.sandbox);
  pc.northstarConnectionId = 'conn-1';
  h.sandbox._pc = pc;
  vm.runInContext(`markAwaitingRemoteDescription(_pc, 'neg-old', 'conn-1')`, h.sandbox);
  for (let i = 0; i < 128; i += 1) {
    h.sandbox._c = { candidate: `old-${i}` };
    await vm.runInContext(`receiveRemoteCandidate({ candidateInit: _c, label: 'peer', pc: _pc, pendingCandidates: new Map(), peerId: 'v1', negotiationId: 'neg-old', connectionId: 'conn-1' })`, h.sandbox);
  }
  await vm.runInContext(`setRemoteDescriptionAndDrainCandidates(_pc, { type: 'offer', sdp: 'v=0' }, 'peer', 'neg-new', 'conn-1')`, h.sandbox);
  assert.equal(vm.runInContext('getCandidateState(_pc).queue.length', h.sandbox), 0);

  h.sandbox._cLate = { candidate: 'late-old' };
  await vm.runInContext(`receiveRemoteCandidate({ candidateInit: _cLate, label: 'peer', pc: _pc, pendingCandidates: new Map(), peerId: 'v1', negotiationId: 'neg-old', connectionId: 'conn-1' })`, h.sandbox);
  h.sandbox._cValid = { candidate: 'valid-new' };
  await vm.runInContext(`receiveRemoteCandidate({ candidateInit: _cValid, label: 'peer', pc: _pc, pendingCandidates: new Map(), peerId: 'v1', negotiationId: 'neg-new', connectionId: 'conn-1' })`, h.sandbox);
  assert.equal(pc.addedCandidates.some(c => c.candidate === 'late-old'), false);
  assert.equal(pc.addedCandidates.some(c => c.candidate === 'valid-new'), true);

  vm.runInContext(`markAwaitingRemoteDescription(_pc, 'neg-future', 'conn-1')`, h.sandbox);
  for (let i = 0; i < 130; i += 1) {
    h.sandbox._cf = { candidate: `fut-${i}` };
    await vm.runInContext(`receiveRemoteCandidate({ candidateInit: _cf, label: 'peer', pc: _pc, pendingCandidates: new Map(), peerId: 'v1', negotiationId: 'neg-future', connectionId: 'conn-1' })`, h.sandbox);
  }
  const q = vm.runInContext('getCandidateState(_pc).queue.map(r => r.candidate.candidate)', h.sandbox);
  assert.equal(q.length, 128);
  assert.equal(q[0], 'fut-2');
  assert.equal(q[127], 'fut-129');
});

test('Failed answer resets negotiation flag & malformed answer ignored (BUG-08)', async () => {
  const h = createHarness();
  vm.runInContext(`
    clientId = 's1';
    role = 'streamer';
    localStream = new MediaStream([{ kind: 'video', readyState: 'live', getSettings: () => ({ width: 1280 }) }]);
  `, h.sandbox);
  h.sockets[0].emit('message', { data: JSON.stringify({ type: 'request-offer', viewerId: 'v1', from: 'v1', connectionId: 'c1' }) });
  await new Promise(r => setTimeout(r, 20));
  const pc = h.createdPeers[0];

  h.sockets[0].emit('message', { data: JSON.stringify({ type: 'answer', from: 'v1', connectionId: pc.northstarConnectionId, negotiationId: pc.northstarNegotiationId, answer: {} }) });
  await new Promise(r => setTimeout(r, 20));
  assert.ok(h.warnings.some(w => w.includes('malformed answer')));

  pc._failSetRemote = true;
  h.sockets[0].emit('message', { data: JSON.stringify({ type: 'answer', from: 'v1', connectionId: pc.northstarConnectionId, negotiationId: pc.northstarNegotiationId, answer: { type: 'answer', sdp: 'bad' } }) });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(pc.northstarNegotiationInProgress, false);
  assert.equal(pc.northstarNegotiationKind, null);
});

test('ICE backoff sequence, cap notice, reset on connect, and getDisplayMedia check', async () => {
  const h = createHarness({ withDisplayMedia: false });
  const pc = vm.runInContext(`createViewerPeerConnection('s1', 'conn-1')`, h.sandbox);
  h.sandbox._pc = pc;
  const delays = [0, 1, 2, 3, 4, 5].map(() => vm.runInContext('nextIceRetryDelay(_pc)', h.sandbox));
  assert.deepEqual(delays, [500, 2000, 5000, 10000, 15000, null]);

  pc.iceConnectionState = 'failed';
  pc.oniceconnectionstatechange();
  assert.match(h.elements.get('signalStatus').textContent, /TURN/);

  pc.iceConnectionState = 'connected';
  pc.oniceconnectionstatechange();
  assert.equal(pc.northstarIceRestartAttempts, 0);

  await vm.runInContext('startStreamer()', h.sandbox);
  assert.equal(vm.runInContext('lifecycleState', h.sandbox), 'idle');
  assert.match(h.elements.get('signalStatus').textContent, /not supported/i);
});

test('Viewer playback UX: placeholder, autoplay fallback, mute, and volume', async () => {
  const h = createHarness({ rejectPlay: true });
  assert.equal(h.elements.get('stagePlaceholder').hidden, false);
  assert.match(h.elements.get('stagePlaceholder').textContent, /No stream active/);
  assert.equal(h.elements.get('viewerControls').hidden, true);
  assert.equal(h.elements.get('playFallbackBtn').hidden, true);

  vm.runInContext('enterViewerMode()', h.sandbox);
  assert.match(h.elements.get('stagePlaceholder').textContent, /Waiting for streamer/);

  const pc = vm.runInContext(`createViewerPeerConnection('s1', 'conn-1')`, h.sandbox);
  pc.ontrack({ track: { kind: 'video', id: 'v1' } });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(h.elements.get('stagePlaceholder').hidden, true);
  assert.equal(h.elements.get('viewerControls').hidden, false);
  assert.equal(h.elements.get('pipBtn').hidden, false);
  assert.equal(h.elements.get('playFallbackBtn').hidden, false);

  h.elements.get('muteBtn').dispatch('click');
  assert.equal(h.elements.get('remoteVideo').muted, true);
  assert.equal(h.elements.get('muteBtn').getAttribute('aria-pressed'), 'true');
  h.elements.get('volumeSlider').value = '0.4';
  h.elements.get('volumeSlider').dispatch('input');
  assert.equal(h.elements.get('remoteVideo').volume, 0.4);
  assert.equal(h.elements.get('remoteVideo').muted, false);
});

test('Viewer display name modal validates, saves, sends, and tags chat messages', async () => {
  const h = createHarness();
  const ws = h.sockets[0];
  const modal = h.elements.get('nameModal');
  const input = h.elements.get('viewerNameInput');
  const error = h.elements.get('viewerNameError');
  modal.classList.add('hidden');
  error.classList.add('hidden');

  await vm.runInContext('startViewer()', h.sandbox);
  assert.equal(modal.classList.contains('hidden'), false);
  assert.equal(vm.runInContext('role', h.sandbox), null);

  input.value = '   ';
  h.elements.get('nameForm').dispatch('submit', { preventDefault() {} });
  assert.equal(error.classList.contains('hidden'), false);
  assert.equal(modal.classList.contains('hidden'), false);

  input.value = '  Alex   Rivera  ';
  h.elements.get('nameForm').dispatch('submit', { preventDefault() {} });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(modal.classList.contains('hidden'), true);
  assert.equal(vm.runInContext('role', h.sandbox), 'viewer');
  assert.equal(vm.runInContext('displayName', h.sandbox), 'Alex Rivera');
  assert.equal(h.elements.get('chatIdentity').textContent, 'Alex Rivera');
  assert.ok(ws.sent.some(m => m.type === 'name' && m.name === 'Alex Rivera'));
  assert.ok(ws.sent.some(m => m.type === 'role' && m.role === 'viewer' && m.name === 'Alex Rivera'));

  h.elements.get('chatInput').value = 'Hey everyone';
  vm.runInContext('sendMessage()', h.sandbox);
  const selfRow = h.elements.get('chatMessages').children[0];
  assert.equal(selfRow.children[0].textContent, 'Alex Rivera');
  assert.equal(selfRow.children[1].textContent, 'Hey everyone');

  ws.emit('message', { data: JSON.stringify({ type: 'chat', message: 'Welcome!', sender: 'Host', senderId: 'c1' }) });
  await new Promise(r => setTimeout(r, 20));
  const hostRow = h.elements.get('chatMessages').children[1];
  assert.equal(hostRow.children[0].textContent, 'Host');
  assert.equal(hostRow.children[0].className, 'chat-author host');
  assert.equal(hostRow.children[1].textContent, 'Welcome!');
});
