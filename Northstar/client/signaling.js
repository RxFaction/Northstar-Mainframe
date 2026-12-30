// WebSocket signaling client, reconnection, and message dispatch
function sendRoleState(){
  const payload = { type: 'role', role: role || 'unknown' };
  if (displayName) payload.name = displayName;
  safeSend(payload);
}

// Let the streamer adjust resolution/bitrate while live
qualitySelect?.addEventListener('change', async ()=>{
  currentQualityProfile = QUALITY_PROFILES[qualitySelect.value] || QUALITY_PROFILES['720p60'];
  if (!localStream) return;
  const vTrack = localStream.getVideoTracks()[0];
  if (!vTrack) return;
  await applyQualityConstraints(vTrack, currentQualityProfile);
  if (role === 'streamer') {
    await Promise.allSettled([...peerConnections.values()].map(pc => {
      resetSenderAdaptation(pc, currentQualityProfile);
      return tuneSenderParams(pc, currentQualityProfile, vTrack);
    }));
  }
});

// Prompt streamer to restart if codec preference changes mid-stream
codecSelect?.addEventListener('change', ()=>{
  currentCodecPreference = codecSelect.value || 'auto';
  if (role === 'streamer') {
    alert('Codec preference updated. Stop and Go Live again to apply the new codec.');
  }
});
// Settings gear toggle + dismiss handlers
settingsToggle?.addEventListener('click', (event)=>{
  event.stopPropagation();
  if (!settingsPanel) return;
  const hidden = settingsPanel.classList.toggle('hidden');
  settingsToggle.setAttribute('aria-expanded', String(!hidden));
  if (!hidden) {
    settingsPanel.focus();
  }
});
document.addEventListener('click', (event)=>{
  if (!settingsPanel || settingsPanel.classList.contains('hidden')) return;
  if (settingsPanel.contains(event.target) || settingsToggle?.contains(event.target)) return;
  closeSettingsPanel();
});
document.addEventListener('keydown', event=>{
  if (event.key === 'Escape') {
    closeSettingsPanel();
    if (nameModal && !nameModal.classList.contains('hidden')) closeNameModal();
  }
});


// WebSocket lifecycle with automatic reconnection and signaling dispatch
function scheduleSignalingReconnect(){
  if (wsReconnectTimer) return;
  const delay = Math.min(
    WS_RECONNECT_MAX_MS,
    WS_RECONNECT_BASE_MS * (2 ** Math.min(wsReconnectAttempts, 4))
  );
  wsReconnectAttempts += 1;
  wsReconnectTimer = setTimeout(()=>{
    wsReconnectTimer = null;
    connectSignaling();
  }, delay);
}

function connectSignaling(){
  if (wsReconnectTimer) {
    clearTimeout(wsReconnectTimer);
    wsReconnectTimer = null;
  }
  let nextSocket;
  try {
    nextSocket = new WebSocket(wsUrl);
  } catch (error) {
    console.warn('Failed to open signaling WebSocket', error);
    setSignalStatus('Signaling disconnected. Reconnecting…');
    scheduleSignalingReconnect();
    return;
  }
  socket = nextSocket;
  nextSocket.addEventListener('open', () => {
    if (socket !== nextSocket) return;
    const wasReconnect = wsReconnectAttempts > 0;
    wsReconnectAttempts = 0;
    setSignalStatus('');
    console.log('WebSocket connected');
    sendRoleState();
    if (
      wasReconnect
      && role === 'viewer'
      && (!peerConnection || !['connected', 'completed'].includes(peerConnection.iceConnectionState))
    ) {
      requestedViewerConnectionId = null;
      requestOfferFromStreamer();
    }
  });
  nextSocket.addEventListener('message', onSocketMessage);
  nextSocket.addEventListener('error', () => {
    if (socket !== nextSocket) return;
    console.warn('WebSocket error encountered');
  });
  nextSocket.addEventListener('close', () => {
    if (socket !== nextSocket) return;
    streamerActive = false;
    setSignalStatus('Signaling disconnected. Reconnecting…');
    scheduleSignalingReconnect();
  });
}
connectSignaling();

/*
 * The server owns client IDs and stamps `from`/`to`; the browser owns SDP,
 * connection IDs, and negotiation IDs. Routing guards below deliberately
 * discard signaling that does not belong to the current role or peer.
 */
async function onSocketMessage(event){
  let raw = event.data;
  if (raw instanceof Blob) raw = await raw.text();
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    console.warn('Dropped malformed signaling message');
    return;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data) || typeof data.type !== 'string') {
    console.warn('Dropped invalid signaling message');
    return;
  }
  if (data.type === 'hello') {
    clientId = data.id || clientId;
    streamerActive = data.streamerActive === true;
    return;
  }
  if (data.type === 'viewerCount') {
    renderViewerCount(data.count);
    return;
  }
  if (data.type === 'streamer-ready') {
    if (data.id) streamerId = data.id;
    streamerActive = true;
    if (role === 'viewer') requestOfferFromStreamer();
    return;
  }
  if (data.type === 'streamer-left') {
    streamerActive = false;
    setSignalStatus('', { sticky: true });
    if (role === 'viewer') cleanupViewerConnection();
    return;
  }
  if (data.type === 'streamer-busy') {
    streamerActive = true;
    if (role === 'streamer' || lifecycleState === LIFECYCLE_STATES.PUBLISHING || lifecycleState === LIFECYCLE_STATES.CAPTURING) {
      setSignalStatus('Another streamer is already live. Try again once they stop.', { sticky: true });
      void stopAll();
    } else {
      setSignalStatus('Another streamer is already live. Try again once they stop.');
    }
    return;
  }
  if (data.type === 'peer-left') {
    if (role === 'streamer') {
      const viewerId = data.viewerId || data.id;
      if (viewerId) {
        closeStreamerPeer(viewerId);
        retiredStreamerConnectionIds.delete(viewerId);
      }
    }
    return;
  }
  if (data.type === 'streamer-offline') {
    return;
  }

  if (data.type === 'offer') {
    if (role !== 'viewer') return;
    if (data.to && clientId && data.to !== clientId) return;
    if (!data.offer || typeof data.offer !== 'object' || typeof data.offer.sdp !== 'string') {
      console.warn('Ignoring malformed offer payload');
      return;
    }
    streamerId = data.from || streamerId;
    await queueViewerOffer(data.offer, {
      iceRestart: data.iceRestart === true,
      negotiationId: data.negotiationId,
      connectionId: data.connectionId
    });
    return;
  }
  if (data.type === 'answer') {
    if (role !== 'streamer') return;
    const viewerId = data.from || data.viewerId;
    if (!viewerId) return;
    if (!data.answer || typeof data.answer !== 'object' || typeof data.answer.sdp !== 'string') {
      console.warn(`Ignoring malformed answer payload for viewer ${viewerId}`);
      return;
    }
    const pc = peerConnections.get(viewerId);
    if (!pc) return;
    const connectionId = normalizeConnectionId(
      data.connectionId || pc.northstarConnectionId
    );
    if (
      data.connectionId
      && pc.northstarConnectionId
      && connectionId !== pc.northstarConnectionId
    ) {
      console.warn(`Ignoring answer from an old connection for viewer ${viewerId}`);
      return;
    }
    const negotiationId = normalizeNegotiationId(
      data.negotiationId || pc.northstarNegotiationId
    );
    if (
      data.negotiationId
      && pc.northstarNegotiationId
      && negotiationId !== pc.northstarNegotiationId
    ) {
      console.warn(`Ignoring stale answer for viewer ${viewerId}`);
      return;
    }
    if (pc.signalingState !== 'have-local-offer') {
      console.warn('Ignoring unexpected answer in state', pc.signalingState);
      return;
    }
    try {
      await setRemoteDescriptionAndDrainCandidates(
        pc,
        new RTCSessionDescription(data.answer),
        `viewer ${viewerId}`,
        negotiationId,
        connectionId
      );
      if (peerConnections.get(viewerId) !== pc || pc.signalingState === 'closed') return;
      pc.northstarNegotiationInProgress = false;
      pc.northstarNegotiationKind = null;
      if (pendingStreamerIceRestarts.delete(viewerId)) {
        await restartStreamerIce(viewerId, pc);
      }
    } catch (err) {
      if (peerConnections.get(viewerId) === pc && pc.signalingState !== 'closed') {
        pc.northstarNegotiationInProgress = false;
        pc.northstarNegotiationKind = null;
      }
      console.warn('Failed to apply remote answer', err);
    }
    return;
  }
  if (data.type === 'request-offer') {
    if (role === 'streamer' && localStream) {
      const viewerId = data.viewerId || data.from;
      if (!viewerId) return;
      const pc = peerConnections.get(viewerId);
      if (data.iceRestart === true && pc && pc.signalingState !== 'closed') {
        if (!candidateBelongsToConnection(data.connectionId, pc)) {
          console.warn(`Ignoring ICE restart request from an old connection for viewer ${viewerId}`);
          return;
        }
        await restartStreamerIce(viewerId, pc);
      } else {
        await buildAndSendOfferForViewer(viewerId, {
          requestedConnectionId: data.connectionId
        });
      }
    }
    return;
  }
  if (data.type === 'candidate') {
    if (role === 'streamer') {
      const viewerId = data.from || data.viewerId;
      if (!viewerId) return;
      const pc = peerConnections.get(viewerId);
      if (!candidateBelongsToConnection(data.connectionId, pc)) {
        console.warn(`Ignoring ICE candidate from an old connection for viewer ${viewerId}`);
        return;
      }
      await receiveRemoteCandidate({
        candidateInit: data.candidate,
        label: `viewer ${viewerId}`,
        pc,
        pendingCandidates: pendingStreamerCandidates,
        peerId: viewerId,
        negotiationId: data.negotiationId,
        connectionId: data.connectionId
      });
      return;
    }
    if (role === 'viewer') {
      if (data.to && clientId && data.to !== clientId) return;
      if (streamerId && data.from && data.from !== streamerId) return;
      const sourceId = data.from || streamerId;
      if (!sourceId) return;
      if (!candidateBelongsToConnection(data.connectionId, peerConnection)) {
        console.warn(`Ignoring ICE candidate from an old connection for streamer ${sourceId}`);
        return;
      }
      await receiveRemoteCandidate({
        candidateInit: data.candidate,
        label: `streamer ${sourceId}`,
        pc: peerConnection,
        pendingCandidates: pendingViewerCandidates,
        peerId: sourceId,
        negotiationId: data.negotiationId,
        connectionId: data.connectionId
      });
      return;
    }
  }
  if (data.type === 'chat') {
    if (typeof data.message === 'string') {
      appendMessage(data.message, {
        sender: typeof data.sender === 'string' ? data.sender : null,
        senderId: typeof data.senderId === 'string' ? data.senderId : null
      });
    }
  }
}

