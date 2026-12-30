// Media capture, role transitions, and unified teardown lifecycle
function setLifecycleState(nextState){
  const allowedTransitions = {
    [LIFECYCLE_STATES.IDLE]: [LIFECYCLE_STATES.CAPTURING, LIFECYCLE_STATES.VIEWING],
    [LIFECYCLE_STATES.CAPTURING]: [LIFECYCLE_STATES.PUBLISHING, LIFECYCLE_STATES.STOPPING],
    [LIFECYCLE_STATES.PUBLISHING]: [LIFECYCLE_STATES.STOPPING],
    [LIFECYCLE_STATES.VIEWING]: [LIFECYCLE_STATES.STOPPING],
    [LIFECYCLE_STATES.STOPPING]: [LIFECYCLE_STATES.IDLE]
  };
  if (
    nextState !== lifecycleState
    && !allowedTransitions[lifecycleState]?.includes(nextState)
  ) {
    throw new Error(`Invalid lifecycle transition: ${lifecycleState} -> ${nextState}`);
  }
  lifecycleState = nextState;
  bodyEl.dataset.lifecycleState = nextState;
  updateStagePlaceholder();
}

function lifecycleMatchesRequestedMode(){
  return (
    (requestedLifecycleMode === LIFECYCLE_MODES.IDLE && lifecycleState === LIFECYCLE_STATES.IDLE)
    || (requestedLifecycleMode === LIFECYCLE_MODES.STREAMER && lifecycleState === LIFECYCLE_STATES.PUBLISHING)
    || (requestedLifecycleMode === LIFECYCLE_MODES.VIEWER && lifecycleState === LIFECYCLE_STATES.VIEWING)
  );
}

// Stop every owned track once, even if two MediaStreams reference the same track.
function stopMediaTracks(...streams){
  const stoppedTracks = new Set();
  for (const stream of streams) {
    if (!stream || typeof stream.getTracks !== 'function') continue;
    for (const track of stream.getTracks()) {
      if (stoppedTracks.has(track)) continue;
      stoppedTracks.add(track);
      try { track.stop(); } catch (error) {
        console.warn('Failed to stop media track', error);
      }
    }
  }
}

// This is the single teardown path for peers, timers, UI, and capture tracks.
async function stopLifecycleResources(){
  if (lifecycleState === LIFECYCLE_STATES.IDLE) return;
  setLifecycleState(LIFECYCLE_STATES.STOPPING);
  activeCaptureGeneration = 0;

  role = null;
  sendRoleState();
  updateChatIdentity();
  closeAllStreamerPeers();
  cleanupViewerConnection();

  const displayStream = localStream;
  const microphoneStream = micStream;
  const activeMixedStream = mixedAudioStream;
  const activeAudioContext = mixedAudioContext;
  localStream = null;
  micStream = null;
  mixedAudioStream = null;
  mixedAudioContext = null;
  localEl.srcObject = null;
  stopMediaTracks(displayStream, microphoneStream, activeMixedStream);
  if (activeAudioContext && typeof activeAudioContext.close === 'function') {
    try { await activeAudioContext.close(); } catch {}
  }

  localEl.classList.add('hidden');
  remoteEl.classList.add('hidden');
  liveBadge.hidden = true;
  if (playFallbackBtn) playFallbackBtn.hidden = true;
  updateViewerControlsVisibility();
  streamerId = null;
  setLifecycleState(LIFECYCLE_STATES.IDLE);
}

function enterViewerMode(){
  setLifecycleState(LIFECYCLE_STATES.VIEWING);
  role = 'viewer';
  streamerId = null;
  sendRoleState();
  updateChatIdentity();
  localEl.srcObject = null;
  localEl.classList.add('hidden');
  remoteEl.classList.add('hidden');
  liveBadge.hidden = true;
  requestOfferFromStreamer();
}

async function captureAndPublish(){
  setLifecycleState(LIFECYCLE_STATES.CAPTURING);
  closeSettingsPanel();
  currentQualityProfile = QUALITY_PROFILES[qualitySelect?.value] || QUALITY_PROFILES['720p60'];
  currentCodecPreference = codecSelect?.value || 'auto';
  const qualityConstraints = buildQualityConstraints(currentQualityProfile);
  const thisCaptureGeneration = ++captureGeneration;
  activeCaptureGeneration = thisCaptureGeneration;
  let displayStream = null;
  let microphoneStream = null;

  try {
    displayStream = await navigator.mediaDevices.getDisplayMedia({
      video: { ...qualityConstraints.video, cursor: 'always' },
      audio: true
    });

    for (const track of displayStream.getVideoTracks()) {
      // Browser chrome's "Stop sharing" must follow the same teardown path.
      track.addEventListener('ended', ()=>{
        if (activeCaptureGeneration !== thisCaptureGeneration) return;
        requestLifecycleMode(LIFECYCLE_MODES.IDLE);
      }, { once: true });
    }

    if (
      requestedLifecycleMode !== LIFECYCLE_MODES.STREAMER
      || activeCaptureGeneration !== thisCaptureGeneration
    ) {
      stopMediaTracks(displayStream);
      return;
    }

    try {
      // Request mic audio so viewers hear commentary in addition to the screen share.
      microphoneStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          sampleRate: 48000
        }
      });
    } catch (error) {
      console.warn('Microphone capture failed or was denied', error);
    }

    if (
      requestedLifecycleMode !== LIFECYCLE_MODES.STREAMER
      || activeCaptureGeneration !== thisCaptureGeneration
    ) {
      stopMediaTracks(displayStream, microphoneStream);
      return;
    }

    const videoTrack = displayStream.getVideoTracks()[0] || null;
    if (videoTrack) {
      if ('contentHint' in videoTrack) {
        videoTrack.contentHint = contentHintSelect.value; // 'motion' | 'detail'
      }
      await applyQualityConstraints(videoTrack, currentQualityProfile);
    }

    if (
      requestedLifecycleMode !== LIFECYCLE_MODES.STREAMER
      || activeCaptureGeneration !== thisCaptureGeneration
      || videoTrack?.readyState === 'ended'
    ) {
      stopMediaTracks(displayStream, microphoneStream);
      return;
    }

    localStream = displayStream;
    micStream = microphoneStream;
    const mixed = createMixedAudioStream(localStream, micStream);
    mixedAudioContext = mixed.audioContext;
    mixedAudioStream = mixed.stream;
    role = 'streamer';
    streamerId = null;
    setLifecycleState(LIFECYCLE_STATES.PUBLISHING);
    sendRoleState();
    updateChatIdentity();

    localEl.srcObject = localStream;
    localEl.classList.remove('hidden');
    remoteEl.classList.add('hidden');
    liveBadge.hidden = false;
    updateViewerControlsVisibility();
    updateStagePlaceholder();
  } catch (error) {
    stopMediaTracks(displayStream, microphoneStream);
    if (activeCaptureGeneration === thisCaptureGeneration) {
      activeCaptureGeneration = 0;
    }
    if (requestedLifecycleMode === LIFECYCLE_MODES.STREAMER) {
      requestedLifecycleMode = LIFECYCLE_MODES.IDLE;
      console.error('Failed to start streaming', error);
      const message = error?.name === 'NotAllowedError'
        ? 'Screen share permission was denied. Please allow access and try again.'
        : 'Unable to start screen sharing. Verify HTTPS is enabled and browser permissions are granted.';
      alert(message);
    }
  }
}

// Move through stopping/idle as needed until actual state equals desired mode.
async function reconcileLifecycle(){
  while (!lifecycleMatchesRequestedMode()) {
    if (lifecycleState !== LIFECYCLE_STATES.IDLE) {
      await stopLifecycleResources();
      continue;
    }
    if (requestedLifecycleMode === LIFECYCLE_MODES.VIEWER) {
      enterViewerMode();
      continue;
    }
    if (requestedLifecycleMode === LIFECYCLE_MODES.STREAMER) {
      await captureAndPublish();
      continue;
    }
  }
}

function requestLifecycleMode(mode){
  requestedLifecycleMode = mode;
  if (!lifecycleTask) {
    lifecycleTask = reconcileLifecycle()
      .catch(async error => {
        console.error('Lifecycle transition failed', error);
        requestedLifecycleMode = LIFECYCLE_MODES.IDLE;
        try { await stopLifecycleResources(); } catch {}
      })
      .finally(()=>{
        lifecycleTask = null;
        if (!lifecycleMatchesRequestedMode()) {
          requestLifecycleMode(requestedLifecycleMode);
        }
      });
  }
  return lifecycleTask;
}

function startStreamer(){
  if (!SECURE_CONTEXT_OK) {
    setSignalStatus('Screen sharing requires a secure context (HTTPS or localhost). Enable HTTPS on the host and reload.');
    return Promise.resolve();
  }
  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getDisplayMedia !== 'function') {
    setSignalStatus('Screen sharing is not supported on this browser or device (for example, iOS Safari/Chrome).');
    return Promise.resolve();
  }
  if (streamerActive && role !== 'streamer') {
    setSignalStatus('Another streamer is already live. Try again once they stop.');
    return Promise.resolve();
  }
  setSignalStatus('', { sticky: true });
  return requestLifecycleMode(LIFECYCLE_MODES.STREAMER);
}

function startViewer(){
  openNameModal({ joinAfter: true });
  return Promise.resolve();
}

function stopAll(){
  return requestLifecycleMode(LIFECYCLE_MODES.IDLE);
}


function createMixedAudioStream(displayStream, microphoneStream){
  const screenAudio = displayStream?.getAudioTracks?.()[0] || null;
  const micAudio = microphoneStream?.getAudioTracks?.()[0] || null;
  if (!screenAudio || !micAudio) {
    return { audioContext: null, stream: null };
  }
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) {
    return { audioContext: null, stream: null };
  }
  let audioContext = null;
  try {
    audioContext = new AudioCtx({ sampleRate: 48000 });
    if (audioContext.state === 'suspended' && typeof audioContext.resume === 'function') {
      audioContext.resume().catch(()=>{});
    }
    const destination = audioContext.createMediaStreamDestination();
    audioContext.createMediaStreamSource(new MediaStream([screenAudio])).connect(destination);
    audioContext.createMediaStreamSource(new MediaStream([micAudio])).connect(destination);
    return { audioContext, stream: destination.stream };
  } catch (error) {
    console.warn('Audio mixing unavailable; falling back to separate tracks', error);
    if (audioContext && typeof audioContext.close === 'function') {
      try { audioContext.close(); } catch {}
    }
    return { audioContext: null, stream: null };
  }
}

function getOutboundTracks(){
  const tracks = [];
  if (localStream) {
    if (mixedAudioStream && mixedAudioStream.getAudioTracks().length) {
      localStream.getVideoTracks().forEach(track => tracks.push({ track, stream: localStream }));
      mixedAudioStream.getAudioTracks().forEach(track => tracks.push({ track, stream: localStream }));
      return tracks;
    }
    localStream.getTracks().forEach(track => tracks.push({ track, stream: localStream }));
  }
  if (micStream) {
    micStream.getAudioTracks().forEach(track => tracks.push({ track, stream: micStream }));
  }
  return tracks;
}

