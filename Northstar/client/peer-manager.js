// WebRTC peer connections, offer/answer serialization, and ICE recovery
function nextIceRetryDelay(pc){
  const attempt = pc.northstarIceRestartAttempts || 0;
  if (attempt >= MAX_ICE_RESTART_ATTEMPTS) return null;
  pc.northstarIceRestartAttempts = attempt + 1;
  return ICE_RETRY_BACKOFF_MS[Math.min(attempt, ICE_RETRY_BACKOFF_MS.length - 1)];
}

// Viewer peer: receives tracks and answers offers from the active streamer.
function createViewerPeerConnection(targetId, connectionId){
  const pc = new RTCPeerConnection({
    iceServers: DEFAULT_ICE_SERVERS
  });
  pc.northstarConnectionId = normalizeConnectionId(connectionId);
  pc.northstarIceRestartAttempts = 0;
  pc.onicecandidate = (event)=>{
    if(event.candidate && targetId){
      safeSend({
        type:'candidate',
        candidate:event.candidate,
        negotiationId: pc.northstarNegotiationId,
        connectionId: pc.northstarConnectionId,
        to: targetId,
        from: clientId
      });
    }
  };
  pc.ontrack = (event)=>{
    let inboundStream = remoteEl.srcObject;
    if (!(inboundStream instanceof MediaStream)) {
      inboundStream = new MediaStream();
    }
    if (!inboundStream.getTracks().includes(event.track)) {
      inboundStream.addTrack(event.track);
    }
    remoteEl.srcObject = inboundStream;
    remoteEl.classList.remove('hidden');
    localEl.classList.add('hidden');
    liveBadge.hidden = (role !== 'viewer');
    updateStagePlaceholder();
    updateViewerControlsVisibility();
    const playPromise = remoteEl.play?.();
    if (playPromise && typeof playPromise.then === 'function') {
      playPromise
        .then(()=>{
          if (playFallbackBtn) playFallbackBtn.hidden = true;
        })
        .catch(()=>{
          if (playFallbackBtn && role === 'viewer') playFallbackBtn.hidden = false;
        });
    }
  };
  pc.oniceconnectionstatechange = ()=>{
    const state = pc.iceConnectionState;
    if (state === 'connected' || state === 'completed') {
      pc.northstarIceRestartAttempts = 0;
      clearViewerRecovery();
      setSignalStatus('');
    } else if (state === 'disconnected') {
      scheduleViewerRecovery(pc, ICE_DISCONNECT_GRACE_MS);
    } else if (state === 'failed') {
      const retryDelay = nextIceRetryDelay(pc);
      if (retryDelay === null) {
        clearViewerRecovery();
        setSignalStatus('Video connection failed. Check your network or firewall (TURN may be required over WAN).');
      } else {
        scheduleViewerRecovery(pc, retryDelay);
      }
    } else if (state === 'closed' && peerConnection === pc) {
      clearViewerRecovery();
    }
  };
  adoptPendingCandidates(pendingViewerCandidates, targetId, pc);
  return pc;
}

// Streamer peer: sends the capture to exactly one viewer.
function createStreamerPeerConnection(viewerId, connectionId){
  const pc = new RTCPeerConnection({
    iceServers: DEFAULT_ICE_SERVERS
  });
  pc.northstarConnectionId = normalizeConnectionId(connectionId);
  pc.northstarIceRestartAttempts = 0;
  pc.onicecandidate = (event)=>{
    if(event.candidate && viewerId){
      safeSend({
        type:'candidate',
        candidate:event.candidate,
        negotiationId: pc.northstarNegotiationId,
        connectionId: pc.northstarConnectionId,
        to: viewerId,
        from: clientId
      });
    }
  };
  pc.oniceconnectionstatechange = ()=>{
    const state = pc.iceConnectionState;
    if (state === 'connected' || state === 'completed') {
      pc.northstarIceRestartAttempts = 0;
      clearStreamerRecovery(viewerId);
      startAdaptiveQuality(viewerId, pc);
    } else if (state === 'disconnected') {
      stopAdaptiveQuality(viewerId, pc);
      scheduleStreamerRecovery(viewerId, pc, ICE_DISCONNECT_GRACE_MS);
    } else if (state === 'failed') {
      stopAdaptiveQuality(viewerId, pc);
      const retryDelay = nextIceRetryDelay(pc);
      if (retryDelay === null) {
        clearStreamerRecovery(viewerId);
        console.warn(`Viewer ${viewerId} exceeded max ICE restart attempts`);
      } else {
        scheduleStreamerRecovery(viewerId, pc, retryDelay);
      }
    } else if (state === 'closed') {
      closeStreamerPeer(viewerId, pc);
    }
  };
  adoptPendingCandidates(pendingStreamerCandidates, viewerId, pc);
  return pc;
}

/*
 * Remote ICE candidate queue
 * --------------------------
 * Trickle ICE may reach the browser before its peer exists or while
 * setRemoteDescription() is still pending. Candidates stay ordered and are
 * drained only when both their connection and negotiation generations match.
 */

function clearStreamerRecovery(viewerId){
  const timer = streamerRecoveryTimers.get(viewerId);
  if (timer) clearTimeout(timer);
  streamerRecoveryTimers.delete(viewerId);
}

function scheduleStreamerRecovery(
  viewerId,
  pc,
  delay,
  { replaceOutstanding = false } = {}
){
  if (peerConnections.get(viewerId) !== pc || pc.signalingState === 'closed') return;
  const existingTimer = streamerRecoveryTimers.get(viewerId);
  if (existingTimer) clearTimeout(existingTimer);

  const timer = setTimeout(async ()=>{
    streamerRecoveryTimers.delete(viewerId);
    if (peerConnections.get(viewerId) !== pc || pc.signalingState === 'closed') return;
    if (['connected', 'completed'].includes(pc.iceConnectionState)) return;
    await restartStreamerIce(viewerId, pc, { replaceOutstanding });
  }, delay);
  streamerRecoveryTimers.set(viewerId, timer);
}

// Duplicate requests join the active promise instead of racing createOffer().
function runStreamerNegotiation(viewerId, kind, operation){
  const active = streamerNegotiationTasks.get(viewerId);
  if (active) {
    if (kind === 'ice-restart' && active.kind !== 'ice-restart') {
      pendingStreamerIceRestarts.add(viewerId);
    }
    return active.promise;
  }

  const task = { kind, promise: null };
  task.promise = Promise.resolve().then(operation);
  streamerNegotiationTasks.set(viewerId, task);

  const finish = ()=>{
    if (streamerNegotiationTasks.get(viewerId) !== task) return;
    streamerNegotiationTasks.delete(viewerId);
    const currentPc = peerConnections.get(viewerId);
    if (
      pendingStreamerIceRestarts.has(viewerId)
      && currentPc
      && currentPc.signalingState === 'stable'
      && !currentPc.northstarNegotiationInProgress
    ) {
      pendingStreamerIceRestarts.delete(viewerId);
      void restartStreamerIce(viewerId, currentPc);
    }
  };
  task.promise.then(finish, finish);
  return task.promise;
}

function restartStreamerIce(viewerId, pc, options = {}){
  if (peerConnections.get(viewerId) !== pc || pc.signalingState === 'closed') return;
  return runStreamerNegotiation(
    viewerId,
    'ice-restart',
    () => restartStreamerIceUnlocked(viewerId, pc, options)
  );
}

async function restartStreamerIceUnlocked(
  viewerId,
  pc,
  { replaceOutstanding = false } = {}
){
  if (peerConnections.get(viewerId) !== pc || pc.signalingState === 'closed') return;
  try {
    if (pc.northstarNegotiationInProgress) {
      if (replaceOutstanding) {
        console.warn(`Peer ${viewerId} did not answer the ICE restart; rebuilding connection`);
        await buildAndSendOfferForViewerUnlocked(viewerId, { replaceInProgress: true });
        return;
      }
      if (pc.northstarNegotiationKind !== 'ice-restart') {
        pendingStreamerIceRestarts.add(viewerId);
      }
      return;
    }
    if (pc.signalingState !== 'stable') {
      console.warn(`Peer ${viewerId} cannot restart ICE from ${pc.signalingState}; rebuilding connection`);
      await buildAndSendOfferForViewerUnlocked(viewerId, { replaceInProgress: true });
      return;
    }

    if (typeof pc.restartIce === 'function') pc.restartIce();
    const negotiationId = createNegotiationId();
    pc.northstarNegotiationId = negotiationId;
    pc.northstarNegotiationInProgress = true;
    pc.northstarNegotiationKind = 'ice-restart';
    markAwaitingRemoteDescription(pc, negotiationId, pc.northstarConnectionId);
    const offer = await pc.createOffer({ iceRestart: true });
    if (peerConnections.get(viewerId) !== pc || pc.signalingState === 'closed') return;
    await pc.setLocalDescription(offer);
    if (peerConnections.get(viewerId) !== pc) return;

    safeSend({
      type: 'offer',
      offer: pc.localDescription || offer,
      iceRestart: true,
      negotiationId,
      connectionId: pc.northstarConnectionId,
      to: viewerId,
      from: clientId
    });
    scheduleStreamerRecovery(
      viewerId,
      pc,
      ICE_RESTART_RETRY_MS,
      { replaceOutstanding: true }
    );
  } catch (error) {
    console.warn(`ICE restart failed for peer ${viewerId}; rebuilding connection`, error);
    if (peerConnections.get(viewerId) === pc && localStream) {
      try {
        await buildAndSendOfferForViewerUnlocked(viewerId, { replaceInProgress: true });
      } catch (rebuildError) {
        console.warn(`Failed to rebuild connection for peer ${viewerId}`, rebuildError);
      }
    }
  }
}

function closeStreamerPeer(
  viewerId,
  expectedPc = null,
  { retireConnection = true } = {}
){
  const pc = peerConnections.get(viewerId);
  if (expectedPc && pc !== expectedPc) return;
  clearStreamerRecovery(viewerId);
  stopAdaptiveQuality(viewerId, pc);
  pendingStreamerIceRestarts.delete(viewerId);
  pendingStreamerCandidates.delete(viewerId);
  if (!pc) return;
  if (retireConnection) {
    rememberRetiredStreamerConnection(viewerId, pc.northstarConnectionId);
  }
  peerConnections.delete(viewerId);
  clearCandidateState(pc);
  senderAdaptationStates.delete(pc);
  try { pc.close(); } catch {}
}

function closeAllStreamerPeers(){
  for (const viewerId of Array.from(peerConnections.keys())) {
    closeStreamerPeer(viewerId);
  }
  pendingStreamerCandidates.clear();
  pendingStreamerIceRestarts.clear();
  retiredStreamerConnectionIds.clear();
}

// Invalidate queued viewer offers before releasing the current viewer peer.
function cleanupViewerConnection(){
  viewerOfferEpoch += 1;
  requestedViewerConnectionId = null;
  clearViewerRecovery();
  if (peerConnection) {
    clearCandidateState(peerConnection);
    try { peerConnection.close(); } catch {}
    peerConnection = null;
  }
  pendingViewerCandidates.clear();
  retiredViewerConnectionIds.clear();
  remoteEl.srcObject = null;
  remoteEl.classList.add('hidden');
  liveBadge.hidden = true;
  if (playFallbackBtn) playFallbackBtn.hidden = true;
  updateViewerControlsVisibility();
  updateStagePlaceholder();
  streamerId = null;
}

function clearViewerRecovery(){
  if (viewerRecoveryTimer) clearTimeout(viewerRecoveryTimer);
  viewerRecoveryTimer = null;
}

function scheduleViewerRecovery(pc, delay){
  if (peerConnection !== pc || pc.signalingState === 'closed') return;
  clearViewerRecovery();
  viewerRecoveryTimer = setTimeout(()=>{
    viewerRecoveryTimer = null;
    if (peerConnection !== pc || pc.signalingState === 'closed') return;
    if (['connected', 'completed'].includes(pc.iceConnectionState)) return;
    requestOfferFromStreamer({ iceRestart: true });
    scheduleViewerRecovery(pc, ICE_RESTART_RETRY_MS);
  }, delay);
}

// Viewer-side SDP operations are chained so two offers cannot overlap.
function queueViewerOffer(offer, options){
  const queuedEpoch = viewerOfferEpoch;
  const queuedOffer = viewerOfferChain.then(() => {
    if (queuedEpoch !== viewerOfferEpoch || role !== 'viewer') return;
    return handleViewerOffer(offer, options);
  });
  viewerOfferChain = queuedOffer.catch(error => {
    console.warn('Failed to process queued offer', error);
  });
  return viewerOfferChain;
}

// Retired histories are bounded: enough for delayed packets, not unbounded state.
function rememberRetiredViewerConnection(connectionId){
  if (!connectionId || connectionId === LEGACY_CONNECTION_ID) return;
  retiredViewerConnectionIds.add(connectionId);
  if (retiredViewerConnectionIds.size > 32) {
    retiredViewerConnectionIds.delete(retiredViewerConnectionIds.values().next().value);
  }
}

function rememberRetiredStreamerConnection(viewerId, connectionId){
  if (!viewerId || !connectionId || connectionId === LEGACY_CONNECTION_ID) return;
  let retiredIds = retiredStreamerConnectionIds.get(viewerId);
  if (!retiredIds) {
    retiredIds = new Set();
    retiredStreamerConnectionIds.set(viewerId, retiredIds);
  }
  retiredIds.add(connectionId);
  if (retiredIds.size > 32) {
    retiredIds.delete(retiredIds.values().next().value);
  }
}

function isRetiredStreamerConnection(viewerId, connectionId){
  return Boolean(connectionId && retiredStreamerConnectionIds.get(viewerId)?.has(connectionId));
}

async function handleViewerOffer(
  offer,
  { iceRestart = false, negotiationId, connectionId } = {}
){
  clearViewerRecovery();
  const normalizedNegotiationId = normalizeNegotiationId(negotiationId);
  const normalizedConnectionId = normalizeConnectionId(connectionId);
  if (retiredViewerConnectionIds.has(normalizedConnectionId)) {
    console.warn('Ignoring offer for a retired connection');
    return;
  }
  requestedViewerConnectionId = normalizedConnectionId;
  if (
    peerConnection
    && peerConnection.northstarConnectionId === normalizedConnectionId
    && peerConnection.northstarNegotiationId === normalizedNegotiationId
  ) {
    console.warn('Ignoring duplicate offer for the active negotiation');
    return;
  }
  const canReuseConnection = iceRestart
    && peerConnection
    && peerConnection.northstarConnectionId === normalizedConnectionId
    && peerConnection.signalingState === 'stable';

  if (!canReuseConnection) {
    const carriedCandidates = takeCandidatesForNegotiation(
      peerConnection,
      normalizedNegotiationId,
      normalizedConnectionId
    );
    if (peerConnection) {
      rememberRetiredViewerConnection(peerConnection.northstarConnectionId);
    }
    if (peerConnection && peerConnection.signalingState !== 'closed') {
      clearCandidateState(peerConnection);
      try { peerConnection.close(); } catch {}
    }
    for (const pendingId of pendingViewerCandidates.keys()) {
      if (pendingId !== streamerId) pendingViewerCandidates.delete(pendingId);
    }
    peerConnection = createViewerPeerConnection(streamerId, normalizedConnectionId);
    appendCandidatesToConnection(
      peerConnection,
      carriedCandidates,
      `streamer ${streamerId || 'unknown'}`
    );
  }
  peerConnection.northstarConnectionId = normalizedConnectionId;
  peerConnection.northstarNegotiationId = normalizedNegotiationId;
  const pc = peerConnection;
  await setRemoteDescriptionAndDrainCandidates(
    pc,
    new RTCSessionDescription(offer),
    `streamer ${streamerId || 'unknown'}`,
    normalizedNegotiationId,
    normalizedConnectionId
  );
  if (peerConnection !== pc || pc.signalingState === 'closed') return;
  const answer = await pc.createAnswer();
  if (peerConnection !== pc || pc.signalingState === 'closed') return;
  await pc.setLocalDescription(answer);
  if (peerConnection !== pc || pc.signalingState === 'closed') return;
  const payload = {
    type: 'answer',
    answer: pc.localDescription || answer,
    negotiationId: normalizedNegotiationId,
    connectionId: normalizedConnectionId,
    from: clientId
  };
  if (streamerId) payload.to = streamerId;
  safeSend(payload);
}

/*
 * Media/role lifecycle
 * --------------------
 * Valid paths are:
 *   idle -> capturing -> publishing -> stopping -> idle
 *   idle -> viewing -----------------> stopping -> idle
 *
 * Button presses set a desired mode. The reconciler serializes transitions,
 * which also handles a user changing modes while a permission prompt is open.
 */

function buildAndSendOfferForViewer(viewerId, options = {}){
  if (!localStream || !viewerId) return;
  return runStreamerNegotiation(
    viewerId,
    'new-connection',
    () => buildAndSendOfferForViewerUnlocked(viewerId, options)
  );
}

async function buildAndSendOfferForViewerUnlocked(
  viewerId,
  { replaceInProgress = false, requestedConnectionId = null } = {}
){
  if (!localStream || !viewerId) return;
  const videoTrack = localStream.getVideoTracks()[0] || null;

  const existing = peerConnections.get(viewerId);
  const normalizedRequestedConnectionId = requestedConnectionId
    ? normalizeConnectionId(requestedConnectionId)
    : null;
  if (isRetiredStreamerConnection(viewerId, normalizedRequestedConnectionId)) {
    console.warn(`Ignoring request for a retired connection from viewer ${viewerId}`);
    return;
  }
  if (
    existing
    && normalizedRequestedConnectionId
    && existing.northstarConnectionId === normalizedRequestedConnectionId
    && !replaceInProgress
  ) {
    return;
  }
  if (existing?.northstarNegotiationInProgress && !replaceInProgress) {
    return;
  }
  if (existing) {
    closeStreamerPeer(viewerId, existing);
  }

  const connectionId = normalizedRequestedConnectionId || createConnectionId();
  const pc = createStreamerPeerConnection(viewerId, connectionId);
  peerConnections.set(viewerId, pc);
  try {
    getOutboundTracks().forEach(({ track, stream }) => pc.addTrack(track, stream));
    await applyCodecPreference(pc, currentCodecPreference);
    resetSenderAdaptation(pc, currentQualityProfile);
    await tuneSenderParams(pc, currentQualityProfile, videoTrack);
    if (peerConnections.get(viewerId) !== pc || pc.signalingState === 'closed') return;

    const negotiationId = createNegotiationId();
    pc.northstarNegotiationId = negotiationId;
    pc.northstarNegotiationInProgress = true;
    pc.northstarNegotiationKind = 'new-connection';
    markAwaitingRemoteDescription(pc, negotiationId, connectionId);
    const offer = await pc.createOffer();
    if (peerConnections.get(viewerId) !== pc || pc.signalingState === 'closed') return;
    await pc.setLocalDescription(offer);
    if (peerConnections.get(viewerId) !== pc || pc.signalingState === 'closed') return;
    safeSend({
      type:'offer',
      offer: pc.localDescription || offer,
      iceRestart: false,
      negotiationId,
      connectionId,
      to: viewerId,
      from: clientId
    });
  } catch (error) {
    if (peerConnections.get(viewerId) === pc) {
      closeStreamerPeer(viewerId, pc, { retireConnection: false });
    }
    console.warn(`Failed to create offer for viewer ${viewerId}`, error);
  }
}

// Ask the active streamer for an initial offer or an in-place ICE restart.
function requestOfferFromStreamer({ iceRestart = false } = {}){
  const payload = { type: 'request-offer', iceRestart };
  if (iceRestart) {
    if (peerConnection?.northstarConnectionId) {
      payload.connectionId = peerConnection.northstarConnectionId;
    }
  } else {
    if (!requestedViewerConnectionId) {
      requestedViewerConnectionId = createConnectionId();
    }
    payload.connectionId = requestedViewerConnectionId;
  }
  if (clientId) payload.viewerId = clientId;
  if (!socket) return;
  if (socket.readyState === WebSocket.OPEN) {
    safeSend(payload);
  } else if (socket.readyState === WebSocket.CONNECTING) {
    const activeSocket = socket;
    const once = () => {
      if (socket === activeSocket) safeSend(payload);
    };
    activeSocket.addEventListener('open', once, { once: true });
  } else if (iceRestart) {
    console.warn('Cannot request ICE restart because signaling is disconnected');
  }
}

/*
 * Per-viewer quality adaptation
 * -----------------------------
 * The selected profile is a ceiling, not a promised bitrate. Every three
 * seconds, each connected peer samples WebRTC stats. Loss, high RTT, or a
 * low available-outgoing-bitrate estimate lowers that peer's maxBitrate;
 * two healthy samples are required before a gradual increase.
 *
 * Motion mode protects frame rate and may scale resolution down. Detail mode
 * protects resolution and lets the browser reduce frame rate under pressure.
 */
