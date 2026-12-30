// Trickle ICE candidate buffering, generation tracking, and draining
function getCandidateState(pc){
  let state = candidateStates.get(pc);
  if (!state) {
    state = {
      activeNegotiationId: LEGACY_NEGOTIATION_ID,
      activeConnectionId: LEGACY_CONNECTION_ID,
      retiredNegotiationIds: new Set(),
      awaitingRemoteDescription: false,
      draining: false,
      queue: []
    };
    candidateStates.set(pc, state);
  }
  return state;
}

function retireNegotiationId(state, negotiationId){
  if (!negotiationId || negotiationId === LEGACY_NEGOTIATION_ID) return;
  state.retiredNegotiationIds.add(negotiationId);
  if (state.retiredNegotiationIds.size > 32) {
    state.retiredNegotiationIds.delete(state.retiredNegotiationIds.values().next().value);
  }
}

function pruneStaleCandidates(state){
  state.queue = state.queue.filter(candidateRecord => {
    if (state.retiredNegotiationIds.has(candidateRecord.negotiationId)) return false;
    if (
      state.activeConnectionId !== LEGACY_CONNECTION_ID
      && candidateRecord.connectionId !== LEGACY_CONNECTION_ID
      && candidateRecord.connectionId !== state.activeConnectionId
    ) return false;
    return true;
  });
}

function normalizeNegotiationId(negotiationId){
  return typeof negotiationId === 'string' && negotiationId.length > 0 && negotiationId.length <= 128
    ? negotiationId
    : LEGACY_NEGOTIATION_ID;
}

function normalizeConnectionId(connectionId){
  return typeof connectionId === 'string' && connectionId.length > 0 && connectionId.length <= 128
    ? connectionId
    : LEGACY_CONNECTION_ID;
}

function createNegotiationId(){
  negotiationCounter += 1;
  return `${clientId || 'streamer'}-${Date.now().toString(36)}-${negotiationCounter.toString(36)}`;
}

function createConnectionId(){
  connectionCounter += 1;
  return `${clientId || 'client'}-pc-${Date.now().toString(36)}-${connectionCounter.toString(36)}`;
}

function candidateBelongsToConnection(connectionId, pc){
  if (!pc || !connectionId || !pc.northstarConnectionId) return true;
  return normalizeConnectionId(connectionId) === pc.northstarConnectionId;
}

function candidateMatchesNegotiation(candidateRecord, negotiationId){
  return candidateRecord.negotiationId === negotiationId
    || candidateRecord.negotiationId === LEGACY_NEGOTIATION_ID
    || negotiationId === LEGACY_NEGOTIATION_ID;
}

function candidateMatchesConnection(candidateRecord, connectionId){
  return candidateRecord.connectionId === connectionId
    || candidateRecord.connectionId === LEGACY_CONNECTION_ID
    || connectionId === LEGACY_CONNECTION_ID;
}

function appendCandidate(queue, candidateRecord, label){
  if (queue.length >= MAX_PENDING_ICE_CANDIDATES) {
    console.warn(`Evicting oldest ICE candidate from ${label} to accept newer candidate`);
    queue.shift();
  }
  queue.push(candidateRecord);
  return true;
}

function adoptPendingCandidates(pendingCandidates, peerId, pc){
  if (!peerId) return;
  const queued = pendingCandidates.get(peerId);
  if (!queued || !queued.length) return;
  pendingCandidates.delete(peerId);
  const state = getCandidateState(pc);
  for (const candidateRecord of queued) {
    appendCandidate(state.queue, candidateRecord, peerId);
  }
}

function takeCandidatesForNegotiation(pc, negotiationId, connectionId){
  if (!pc) return [];
  const state = getCandidateState(pc);
  const normalizedId = normalizeNegotiationId(negotiationId);
  const normalizedConnectionId = normalizeConnectionId(connectionId);
  const selected = [];
  state.queue = state.queue.filter(candidateRecord => {
    if (
      !candidateMatchesNegotiation(candidateRecord, normalizedId)
      || !candidateMatchesConnection(candidateRecord, normalizedConnectionId)
    ) return true;
    selected.push(candidateRecord);
    return false;
  });
  return selected;
}

function appendCandidatesToConnection(pc, candidateRecords, label){
  if (!candidateRecords.length) return;
  const state = getCandidateState(pc);
  for (const candidateRecord of candidateRecords) {
    appendCandidate(state.queue, candidateRecord, label);
  }
}

function clearCandidateState(pc){
  if (!pc) return;
  const state = candidateStates.get(pc);
  if (state) state.queue.length = 0;
  candidateStates.delete(pc);
}

function markAwaitingRemoteDescription(pc, negotiationId, connectionId){
  const state = getCandidateState(pc);
  state.activeNegotiationId = normalizeNegotiationId(negotiationId);
  state.activeConnectionId = normalizeConnectionId(connectionId);
  state.awaitingRemoteDescription = true;
}

// Accept, validate, and queue a remote candidate; never apply it early.
async function receiveRemoteCandidate({
  candidateInit,
  label,
  negotiationId,
  connectionId,
  pc,
  pendingCandidates,
  peerId
}){
  let candidate;
  try {
    candidate = new RTCIceCandidate(candidateInit);
  } catch (error) {
    console.warn(`Ignoring invalid ICE candidate from ${label}`, error);
    return;
  }
  const candidateRecord = {
    candidate,
    negotiationId: normalizeNegotiationId(negotiationId),
    connectionId: normalizeConnectionId(connectionId)
  };

  if (!pc || pc.signalingState === 'closed') {
    let queue = pendingCandidates.get(peerId);
    if (!queue) {
      queue = [];
      pendingCandidates.set(peerId, queue);
    }
    appendCandidate(queue, candidateRecord, label);
    return;
  }

  const state = getCandidateState(pc);
  if (state.retiredNegotiationIds.has(candidateRecord.negotiationId)) {
    return;
  }
  if (
    state.activeConnectionId !== LEGACY_CONNECTION_ID
    && candidateRecord.connectionId !== LEGACY_CONNECTION_ID
    && candidateRecord.connectionId !== state.activeConnectionId
  ) {
    return;
  }
  pruneStaleCandidates(state);
  if (!appendCandidate(state.queue, candidateRecord, label)) return;
  await drainRemoteCandidates(pc, label);
}

// Serialize addIceCandidate() calls to preserve signaling arrival order.
async function drainRemoteCandidates(pc, label){
  const state = getCandidateState(pc);
  if (
    state.draining
    || state.awaitingRemoteDescription
    || !pc.remoteDescription
    || pc.signalingState === 'closed'
  ) return;

  state.draining = true;
  try {
    while (
      state.queue.length
      && !state.awaitingRemoteDescription
      && pc.remoteDescription
      && pc.signalingState !== 'closed'
    ) {
      const candidateIndex = state.queue.findIndex(candidateRecord => (
        candidateMatchesNegotiation(candidateRecord, state.activeNegotiationId)
        && candidateMatchesConnection(candidateRecord, state.activeConnectionId)
      ));
      if (candidateIndex < 0) break;
      const [{ candidate }] = state.queue.splice(candidateIndex, 1);
      try {
        await pc.addIceCandidate(candidate);
      } catch (error) {
        console.warn(`Ignoring ICE candidate that could not be applied for ${label}`, error);
      }
    }
  } finally {
    state.draining = false;
  }
}

// Installing the SDP and draining its candidates is one ordered operation.
async function setRemoteDescriptionAndDrainCandidates(
  pc,
  description,
  label,
  negotiationId,
  connectionId
){
  const state = getCandidateState(pc);
  const nextNegotiationId = normalizeNegotiationId(negotiationId);
  const nextConnectionId = normalizeConnectionId(connectionId);
  if (
    state.activeNegotiationId !== LEGACY_NEGOTIATION_ID
    && state.activeNegotiationId !== nextNegotiationId
  ) {
    retireNegotiationId(state, state.activeNegotiationId);
  }
  state.activeNegotiationId = nextNegotiationId;
  state.activeConnectionId = nextConnectionId;
  pruneStaleCandidates(state);
  state.awaitingRemoteDescription = true;
  try {
    await pc.setRemoteDescription(description);
  } catch (error) {
    // Retain queued candidates for the next valid description rather than
    // applying them against an older ICE generation.
    throw error;
  }
  state.awaitingRemoteDescription = false;
  await drainRemoteCandidates(pc, label);
}

/*
 * Connection recovery and offer serialization
 * -------------------------------------------
 * `disconnected` gets a grace period because it may recover on its own.
 * `failed` restarts ICE immediately. If restart negotiation cannot settle,
 * Northstar replaces only that viewer's connection.
 */
