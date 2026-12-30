// UI elements, viewport helpers, playback controls, settings, and chat UI
/*
 * Runtime model
 * -------------
 * Northstar is one global broadcast, not a room-based service. The streamer
 * owns one RTCPeerConnection per viewer; a viewer owns one connection to the
 * active streamer. Media remains peer-to-peer and never passes through the
 * signaling server.
 *
 * connectionId identifies one RTCPeerConnection lifetime. negotiationId
 * identifies one offer/answer exchange inside that lifetime. Carrying both
 * through signaling prevents delayed answers or ICE candidates from being
 * applied to a replacement connection or the wrong ICE generation.
 */

// DOM references and UI state
const videoShell = document.getElementById('videoShell');
const localEl  = document.getElementById('localVideo');
const remoteEl = document.getElementById('remoteVideo');
const stagePlaceholder = document.getElementById('stagePlaceholder');
const playFallbackBtn = document.getElementById('playFallbackBtn');
const viewerControls = document.getElementById('viewerControls');
const muteBtn = document.getElementById('muteBtn');
const muteIconOn = document.getElementById('muteIconOn');
const muteIconOff = document.getElementById('muteIconOff');
const volumeSlider = document.getElementById('volumeSlider');
const pipBtn = document.getElementById('pipBtn');
const fullscreenBtn = document.getElementById('fullscreenBtn');
const liveBadge = document.getElementById('liveBadge');
const viewerCountEl = document.getElementById('viewerCount');
const contentHintSelect = document.getElementById('contentHint');
const settingsToggle = document.getElementById('settingsToggle');
const settingsPanel = document.getElementById('streamSettings');
const codecSelect = document.getElementById('codecProfile');
const qualitySelect = document.getElementById('qualityProfile');

const chatForm  = document.getElementById('chatForm');
const chatInput = document.getElementById('chatInput');
const chatMessages = document.getElementById('chatMessages');
const chatIdentity = document.getElementById('chatIdentity');
const nameModal = document.getElementById('nameModal');
const nameForm = document.getElementById('nameForm');
const viewerNameInput = document.getElementById('viewerNameInput');
const viewerNameError = document.getElementById('viewerNameError');
const nameCancelBtn = document.getElementById('nameCancelBtn');
const secureWarning = document.getElementById('secureWarning');
const signalStatus = document.getElementById('signalStatus');
const footerNote = document.querySelector('.footer-note');
const chatPanel = document.querySelector('.chat');

// Mobile UI detection (class-based styling)
const bodyEl = document.body;
function updateViewportClasses(){
  const isCoarse = window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
  const isNarrow = window.innerWidth <= 980;
  const isMobile = isCoarse || isNarrow;
  const isLandscape = window.matchMedia && window.matchMedia('(orientation: landscape)').matches && window.innerHeight <= 520;
  if (isMobile) bodyEl.classList.add('mobile'); else bodyEl.classList.remove('mobile');
  if (isMobile && isLandscape) bodyEl.classList.add('landscape'); else bodyEl.classList.remove('landscape');
  if (footerNote && chatPanel) {
    if (isMobile && footerNote.parentElement !== chatPanel) {
      chatPanel.appendChild(footerNote);
    } else if (!isMobile && footerNote.parentElement !== bodyEl) {
      bodyEl.appendChild(footerNote);
    }
  }
}
updateViewportClasses();
window.addEventListener('resize', updateViewportClasses);
window.addEventListener('orientationchange', updateViewportClasses);

// Mobile keyboard handling (iOS Chrome/Safari)
function updateKeyboardClass(){
  if (!bodyEl.classList.contains('mobile')) {
    bodyEl.classList.remove('keyboard-open');
    return;
  }
  const vv = window.visualViewport;
  if (vv) {
    const delta = window.innerHeight - vv.height;
    if (delta > 120) bodyEl.classList.add('keyboard-open');
    else bodyEl.classList.remove('keyboard-open');
  }
}
if (window.visualViewport) {
  window.visualViewport.addEventListener('resize', updateKeyboardClass);
  window.visualViewport.addEventListener('scroll', updateKeyboardClass);
}
chatInput?.addEventListener('focus', () => bodyEl.classList.add('keyboard-open'));
chatInput?.addEventListener('blur', () => bodyEl.classList.remove('keyboard-open'));

// Presets are upper bounds. Each viewer may adapt below its selected ceiling.
const QUALITY_PROFILES = {
  '1080p60': { width: 1920, height: 1080, frameRate: 60, maxBitrate: 12_000_000, adaptiveFloor: 1_500_000, degradationPreference: 'balanced' },
  '720p60':  { width: 1280, height: 720, frameRate: 60, maxBitrate: 7_000_000,  adaptiveFloor: 1_000_000, degradationPreference: 'balanced' },
  '720p30':  { width: 1280, height: 720, frameRate: 30, maxBitrate: 4_000_000,  adaptiveFloor: 750_000,   degradationPreference: 'balanced' }
};
// Optional codec overrides (auto falls back to browser defaults)
const CODEC_PREFERENCES = {
  auto: null,
  vp9: 'video/VP9',
  h264: 'video/H264'
};

// Screen capture is only allowed on HTTPS (or localhost) so warn early
const SECURE_CONTEXT_OK = window.isSecureContext || ['localhost','127.0.0.1','::1'].includes(window.location.hostname);
if (!SECURE_CONTEXT_OK && secureWarning) {
  secureWarning.classList.remove('hidden');
}

function closeSettingsPanel(){
  if (!settingsPanel || settingsPanel.classList.contains('hidden')) return;
  settingsPanel.classList.add('hidden');
  settingsToggle?.setAttribute('aria-expanded','false');
}

// Hide both videos on load
localEl.classList.add('hidden');
remoteEl.classList.add('hidden');

const wsProtocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
const wsUrl = `${wsProtocol}://${window.location.host}`;
const WS_RECONNECT_BASE_MS = 1_000;
const WS_RECONNECT_MAX_MS = 15_000;
const MAX_CHAT_LENGTH = 1_000;
const MAX_DISPLAY_NAME_LENGTH = 24;
const AUTHOR_COLORS = ['#a78bfa', '#22d3ee', '#34d399', '#fbbf24', '#f472b6', '#60a5fa', '#fb923c', '#c084fc'];
let displayName = '';
let pendingViewerJoin = false;
try {
  const savedName = window.localStorage?.getItem('northstar.displayName') || '';
  if (savedName.trim()) displayName = sanitizeDisplayName(savedName);
} catch {}
let socket = null;
let wsReconnectAttempts = 0;
let wsReconnectTimer = null;
let stickySignalNotice = null;
const ICE_DISCONNECT_GRACE_MS = 8_000;
const ICE_RESTART_RETRY_MS = 15_000;
const ICE_RETRY_BACKOFF_MS = [500, 2_000, 5_000, 10_000, 15_000];
const MAX_ICE_RESTART_ATTEMPTS = ICE_RETRY_BACKOFF_MS.length;
const DEFAULT_ICE_SERVERS = [{ urls: ['stun:stun.l.google.com:19302'] }];
const QUALITY_ADAPTATION_INTERVAL_MS = 3_000;
const QUALITY_ADAPTATION_HEADROOM = 0.85;
const MAX_PENDING_ICE_CANDIDATES = 128;
const LEGACY_NEGOTIATION_ID = 'legacy';
const LEGACY_CONNECTION_ID = 'legacy-connection';
const LIFECYCLE_STATES = Object.freeze({
  IDLE: 'idle',
  CAPTURING: 'capturing',
  PUBLISHING: 'publishing',
  VIEWING: 'viewing',
  STOPPING: 'stopping'
});
const LIFECYCLE_MODES = Object.freeze({
  IDLE: 'idle',
  STREAMER: 'streamer',
  VIEWER: 'viewer'
});
// Streamer-owned peer state is keyed by the server-issued viewer ID.
const peerConnections = new Map();
const streamerRecoveryTimers = new Map();
const streamerQualityTimers = new Map();
// At most one offer-building or ICE-restart task may run per viewer.
const streamerNegotiationTasks = new Map();
const pendingStreamerIceRestarts = new Set();
// Candidate and sender state follows RTCPeerConnection/RTCRtpSender lifetimes.
const candidateStates = new WeakMap();
const senderParameterTasks = new WeakMap();
const senderAdaptationStates = new WeakMap();
// These maps retain candidates that arrive before their peer object exists.
const pendingStreamerCandidates = new Map();
const pendingViewerCandidates = new Map();
// A small retired-ID history rejects delayed signaling from replaced peers.
const retiredStreamerConnectionIds = new Map();
const retiredViewerConnectionIds = new Set();
let peerConnection;
let viewerOfferChain = Promise.resolve();
let viewerOfferEpoch = 0;
let viewerRecoveryTimer = null;
let localStream;
let micStream;
let mixedAudioContext = null;
let mixedAudioStream = null;
let role = null;
let lifecycleState = LIFECYCLE_STATES.IDLE;
let requestedLifecycleMode = LIFECYCLE_MODES.IDLE;
let lifecycleTask = null;
let captureGeneration = 0;
let activeCaptureGeneration = 0;
let clientId = null;
let streamerId = null;
let streamerActive = false;
let requestedViewerConnectionId = null;
let negotiationCounter = 0;
let connectionCounter = 0;
let currentQualityProfile = QUALITY_PROFILES[qualitySelect?.value] || QUALITY_PROFILES['720p60'];
let currentCodecPreference = codecSelect?.value || 'auto';
bodyEl.dataset.lifecycleState = lifecycleState;

function updateStagePlaceholder(){
  if (!stagePlaceholder) return;
  const hasLocal = Boolean(localEl?.srcObject) && !localEl.classList.contains('hidden');
  const hasRemote = Boolean(remoteEl?.srcObject) && !remoteEl.classList.contains('hidden');
  if (hasLocal || hasRemote) {
    stagePlaceholder.hidden = true;
    return;
  }
  if (lifecycleState === LIFECYCLE_STATES.VIEWING) {
    stagePlaceholder.textContent = 'Waiting for streamer to go live…';
  } else if (lifecycleState === LIFECYCLE_STATES.CAPTURING) {
    stagePlaceholder.textContent = 'Starting screen capture…';
  } else {
    stagePlaceholder.textContent = 'No stream active: click Go Live or Join as Viewer';
  }
  stagePlaceholder.hidden = false;
}

function updateViewerControlsVisibility(){
  const show = role === 'viewer' && Boolean(remoteEl?.srcObject) && !remoteEl.classList.contains('hidden');
  if (viewerControls) viewerControls.hidden = !show;
  if (pipBtn) {
    pipBtn.hidden = !show || !document.pictureInPictureEnabled;
  }
}

function syncMuteUi(){
  const isMuted = Boolean(remoteEl?.muted || remoteEl?.volume === 0);
  if (muteIconOn) muteIconOn.hidden = isMuted;
  if (muteIconOff) muteIconOff.hidden = !isMuted;
  muteBtn?.setAttribute('aria-pressed', String(isMuted));
  muteBtn?.setAttribute('aria-label', isMuted ? 'Unmute stream' : 'Mute stream');
}

playFallbackBtn?.addEventListener('click', ()=>{
  const playPromise = remoteEl?.play?.();
  if (playPromise && typeof playPromise.then === 'function') {
    playPromise.then(()=>{
      if (playFallbackBtn) playFallbackBtn.hidden = true;
    }).catch(err => {
      console.warn('Manual playback attempt failed', err);
    });
  } else if (playFallbackBtn) {
    playFallbackBtn.hidden = true;
  }
});

muteBtn?.addEventListener('click', ()=>{
  if (!remoteEl) return;
  if (remoteEl.muted || remoteEl.volume === 0) {
    remoteEl.muted = false;
    if (remoteEl.volume === 0) remoteEl.volume = 1;
    if (volumeSlider) volumeSlider.value = String(remoteEl.volume);
  } else {
    remoteEl.muted = true;
  }
  syncMuteUi();
});

volumeSlider?.addEventListener('input', ()=>{
  if (!remoteEl) return;
  const vol = Number(volumeSlider.value);
  if (!Number.isFinite(vol)) return;
  remoteEl.volume = Math.max(0, Math.min(1, vol));
  remoteEl.muted = remoteEl.volume === 0;
  syncMuteUi();
});

pipBtn?.addEventListener('click', async ()=>{
  if (!remoteEl || !document.pictureInPictureEnabled) return;
  try {
    if (document.pictureInPictureElement === remoteEl) {
      await document.exitPictureInPicture();
    } else if (typeof remoteEl.requestPictureInPicture === 'function') {
      await remoteEl.requestPictureInPicture();
    }
  } catch (err) {
    console.warn('Picture-in-Picture toggle failed', err);
  }
});

fullscreenBtn?.addEventListener('click', async ()=>{
  try {
    if (document.fullscreenElement) {
      await document.exitFullscreen();
    } else if (videoShell && typeof videoShell.requestFullscreen === 'function') {
      await videoShell.requestFullscreen();
    } else if (remoteEl && typeof remoteEl.webkitEnterFullscreen === 'function') {
      remoteEl.webkitEnterFullscreen();
    }
  } catch (err) {
    console.warn('Fullscreen toggle failed', err);
  }
});

updateStagePlaceholder();
updateViewerControlsVisibility();
syncMuteUi();

function renderViewerCount(total){
  if (!viewerCountEl) return;
  const count = Number.isFinite(total) ? total : 0;
  viewerCountEl.textContent = count === 1 ? '1 viewer' : `${count} viewers`;
}

function setSignalStatus(message, { sticky = false } = {}){
  if (sticky) stickySignalNotice = message || null;
  if (!signalStatus) return;
  if (!message) {
    if (stickySignalNotice) {
      signalStatus.textContent = stickySignalNotice;
      signalStatus.classList.remove('hidden');
    } else {
      signalStatus.textContent = '';
      signalStatus.classList.add('hidden');
    }
    return;
  }
  signalStatus.textContent = message;
  signalStatus.classList.remove('hidden');
}

function safeSend(payload){
  if (!socket || socket.readyState !== WebSocket.OPEN) return false;
  try {
    socket.send(typeof payload === 'string' ? payload : JSON.stringify(payload));
    return true;
  } catch (error) {
    console.warn('WebSocket send failed', error);
    return false;
  }
}

function sanitizeDisplayName(raw){
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\u0000-\u001F\u007F]/g, '').replace(/\s+/g, ' ').trim().slice(0, MAX_DISPLAY_NAME_LENGTH);
}

function updateChatIdentity(){
  if (!chatIdentity) return;
  if (role === 'viewer' && displayName) {
    chatIdentity.textContent = displayName;
    chatIdentity.hidden = false;
  } else if (role === 'streamer') {
    chatIdentity.textContent = displayName || 'Host';
    chatIdentity.hidden = false;
  } else {
    chatIdentity.hidden = true;
  }
}

function getAuthorColor(seed){
  if (!seed) return AUTHOR_COLORS[0];
  let hash = 0;
  const str = String(seed);
  for (let i = 0; i < str.length; i += 1) {
    hash = ((hash << 5) - hash) + str.charCodeAt(i);
    hash |= 0;
  }
  return AUTHOR_COLORS[Math.abs(hash) % AUTHOR_COLORS.length];
}

function openNameModal({ joinAfter = false } = {}){
  if (!nameModal) {
    if (joinAfter) requestLifecycleMode(LIFECYCLE_MODES.VIEWER);
    return;
  }
  pendingViewerJoin = joinAfter;
  if (viewerNameInput) viewerNameInput.value = displayName || '';
  if (viewerNameError) {
    viewerNameError.textContent = '';
    viewerNameError.classList.add('hidden');
  }
  nameModal.classList.remove('hidden');
  viewerNameInput?.focus();
  viewerNameInput?.select?.();
}

function closeNameModal(){
  pendingViewerJoin = false;
  nameModal?.classList.add('hidden');
  if (viewerNameError) {
    viewerNameError.textContent = '';
    viewerNameError.classList.add('hidden');
  }
}

nameCancelBtn?.addEventListener('click', closeNameModal);
nameModal?.addEventListener('click', (event)=>{
  if (event.target === nameModal) closeNameModal();
});
nameForm?.addEventListener('submit', (event)=>{
  event.preventDefault();
  const cleaned = sanitizeDisplayName(viewerNameInput?.value || '');
  if (!cleaned) {
    if (viewerNameError) {
      viewerNameError.textContent = 'Please enter a display name.';
      viewerNameError.classList.remove('hidden');
    }
    viewerNameInput?.focus();
    return;
  }
  displayName = cleaned;
  try { window.localStorage?.setItem('northstar.displayName', displayName); } catch {}
  const shouldJoin = pendingViewerJoin;
  closeNameModal();
  updateChatIdentity();
  safeSend({ type: 'name', name: displayName });
  if (shouldJoin) {
    requestLifecycleMode(LIFECYCLE_MODES.VIEWER);
  }
});
chatIdentity?.addEventListener('click', ()=>{
  openNameModal({ joinAfter: false });
});


function appendMessage(msg, { sender = null, senderId = null, isHost = false } = {}){
  const p = document.createElement('p');
  if (sender) {
    const author = document.createElement('span');
    author.className = isHost || sender === 'Host' ? 'chat-author host' : 'chat-author';
    author.textContent = sender;
    if (author.style) author.style.color = getAuthorColor(senderId || sender);
    const text = document.createElement('span');
    text.className = 'chat-text';
    text.textContent = msg;
    p.appendChild(author);
    p.appendChild(text);
  } else {
    p.textContent = msg;
  }
  chatMessages.appendChild(p); chatMessages.scrollTop = chatMessages.scrollHeight;
}

// Enter-to-send via form submit
if (chatForm && chatInput) {
  chatForm.addEventListener('submit', (e)=>{ e.preventDefault(); sendMessage(); });
}

function sendMessage(){
  const message = chatInput.value.trim();
  if (!message) return;
  if (message.length > MAX_CHAT_LENGTH) {
    setSignalStatus(`Chat messages must be ${MAX_CHAT_LENGTH} characters or fewer.`);
    return;
  }
  if (!safeSend({ type:'chat', message })) {
    setSignalStatus('Unable to send chat while signaling is disconnected.');
    return;
  }
  const selfName = displayName || (role === 'streamer' ? 'Host' : (role === 'viewer' ? 'Viewer' : 'You'));
  appendMessage(message, {
    sender: selfName,
    senderId: clientId || selfName,
    isHost: role === 'streamer'
  });
  chatInput.value = '';
}

// Allow live switching of contentHint while streaming
contentHintSelect.addEventListener('change', async ()=>{
  if(!localStream) return;
  const vTrack = localStream.getVideoTracks()[0];
  if(vTrack && 'contentHint' in vTrack) vTrack.contentHint = contentHintSelect.value;
  if (role === 'streamer') {
    await Promise.allSettled([...peerConnections.values()].map(pc => {
      const state = senderAdaptationStates.get(pc);
      if (state) state.healthySamples = 0;
      return tuneSenderParams(pc, currentQualityProfile, vTrack, {
        maxBitrate: state?.currentBitrate || currentQualityProfile.maxBitrate
      });
    }));
  }
});
