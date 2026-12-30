// Video constraints, codec preferences, and per-viewer adaptive quality
function buildQualityConstraints(profile){
  return {
    video: {
      frameRate: profile?.frameRate ? { ideal: profile.frameRate, max: profile.frameRate } : undefined,
      width: profile?.width ? { ideal: profile.width, max: profile.width } : undefined,
      height: profile?.height ? { ideal: profile.height, max: profile.height } : undefined
    }
  };
}

async function applyQualityConstraints(track, profile){
  if (!track || typeof track.applyConstraints !== 'function') return;
  const constraints = {};
  if (profile?.width) constraints.width = profile.width;
  if (profile?.height) constraints.height = profile.height;
  if (profile?.frameRate) constraints.frameRate = { ideal: profile.frameRate, max: profile.frameRate };
  try{
    await track.applyConstraints(constraints);
  }catch(e){
    console.warn('applyConstraints failed, stream may exceed target profile', e);
  }
}

async function applyCodecPreference(pc, codecKey){
  if (!pc || typeof RTCRtpSender === 'undefined' || !RTCRtpSender.getCapabilities) return;
  const mime = CODEC_PREFERENCES[codecKey];
  if (!mime) return;
  const capabilities = RTCRtpSender.getCapabilities('video');
  if (!capabilities || !capabilities.codecs || !capabilities.codecs.length) return;
  const lowerMime = mime.toLowerCase();
  const preferred = capabilities.codecs.filter(c => c.mimeType.toLowerCase() === lowerMime);
  if (!preferred.length) {
    console.warn(`Codec ${mime} not supported on this browser`);
    return;
  }
  const others = capabilities.codecs.filter(c => c.mimeType.toLowerCase() !== lowerMime);
  const order = [...preferred, ...others];
  pc.getTransceivers().forEach(trans => {
    if (trans.sender?.track?.kind === 'video' && typeof trans.setCodecPreferences === 'function') {
      try {
        trans.setCodecPreferences(order);
      } catch (e) {
        console.warn('Failed to apply codec preferences', e);
      }
    }
  });
}

/*
 * Offer creation
 * --------------
 * A new viewer connection gets a fresh connectionId and its first
 * negotiationId. Every await is followed by an ownership check so work from
 * a closed/replaced peer cannot send a stale offer.
 */

function getDegradationPreference(profile){
  if (contentHintSelect?.value === 'motion') return 'maintain-framerate';
  if (contentHintSelect?.value === 'detail') return 'maintain-resolution';
  return profile?.degradationPreference || 'balanced';
}

function getBaseResolutionScale(track, profile){
  if (!track || typeof track.getSettings !== 'function' || !profile?.width) return 1;
  const sourceWidth = track.getSettings()?.width;
  if (!sourceWidth || sourceWidth <= profile.width) return 1;
  return Math.max(1, sourceWidth / profile.width);
}

function getAdaptiveResolutionScale(profile, track, maxBitrate){
  const baseScale = getBaseResolutionScale(track, profile);
  const ceiling = profile?.maxBitrate || maxBitrate;
  if (!ceiling || !maxBitrate) return baseScale;
  const bitrateRatio = maxBitrate / ceiling;
  const preference = getDegradationPreference(profile);
  let adaptiveScale = 1;

  if (preference === 'maintain-framerate') {
    if (bitrateRatio < 0.45) adaptiveScale = 2;
    else if (bitrateRatio < 0.7) adaptiveScale = 1.5;
  } else if (preference === 'balanced' && bitrateRatio < 0.4) {
    adaptiveScale = 1.5;
  }
  return Math.max(1, Math.min(4, baseScale * adaptiveScale));
}

// RTCRtpSender.setParameters() calls must not overlap for the same sender.
function queueSenderParameterUpdate(sender, update){
  const previousTask = senderParameterTasks.get(sender) || Promise.resolve();
  const task = previousTask.catch(()=>{}).then(async ()=>{
    const params = sender.getParameters();
    if (!params.encodings?.length) {
      console.warn('Cannot tune sender before an RTP encoding is available');
      return false;
    }
    update(params, params.encodings[0]);
    await sender.setParameters(params);
    return true;
  });
  senderParameterTasks.set(sender, task);
  const clearTask = ()=>{
    if (senderParameterTasks.get(sender) === task) senderParameterTasks.delete(sender);
  };
  task.then(clearTask, clearTask);
  return task;
}

async function tuneSenderParams(
  pc,
  profile,
  track,
  { maxBitrate = profile?.maxBitrate } = {}
){
  const sender = pc?.getSenders().find(candidate => candidate.track?.kind === 'video');
  if (!sender || !maxBitrate) return false;
  const resolutionScale = getAdaptiveResolutionScale(profile, track, maxBitrate);

  try {
    const applied = await queueSenderParameterUpdate(sender, (params, encoding)=>{
      encoding.maxBitrate = Math.max(1, Math.round(maxBitrate));
      if (profile?.frameRate) encoding.maxFramerate = profile.frameRate;
      encoding.scaleResolutionDownBy = resolutionScale;
      params.degradationPreference = getDegradationPreference(profile);
      encoding.priority = 'high';
      encoding.networkPriority = 'high';
    });
    const adaptationState = senderAdaptationStates.get(pc);
    if (applied && adaptationState?.profile === profile) {
      adaptationState.parametersApplied = true;
    }
    return applied;
  } catch (error) {
    console.warn('setParameters failed', error);
    return false;
  }
}

function resetSenderAdaptation(pc, profile){
  if (!pc || !profile) return;
  senderAdaptationStates.set(pc, {
    profile,
    currentBitrate: profile.maxBitrate,
    healthySamples: 0,
    adapting: false,
    parametersApplied: false
  });
}

// Normalize browser stats into the three signals used by the controller.
function readNetworkQuality(stats){
  let selectedPairId = null;
  let fallbackPair = null;
  let fractionLost = null;
  let roundTripTime = null;

  stats.forEach(report => {
    if (report.type === 'transport' && report.selectedCandidatePairId) {
      selectedPairId = report.selectedCandidatePairId;
    }
    if (
      report.type === 'candidate-pair'
      && report.state === 'succeeded'
      && report.nominated
    ) {
      fallbackPair = report;
    }
    if (
      report.type === 'remote-inbound-rtp'
      && (report.kind === 'video' || report.mediaType === 'video')
    ) {
      if (Number.isFinite(report.fractionLost)) {
        fractionLost = Math.max(fractionLost || 0, report.fractionLost);
      }
      if (Number.isFinite(report.roundTripTime)) {
        roundTripTime = Math.max(roundTripTime || 0, report.roundTripTime);
      }
    }
  });

  const selectedPair = (selectedPairId && stats.get?.(selectedPairId)) || fallbackPair;
  const availableOutgoingBitrate = Number.isFinite(selectedPair?.availableOutgoingBitrate)
    ? selectedPair.availableOutgoingBitrate
    : null;
  return { availableOutgoingBitrate, fractionLost, roundTripTime };
}

// Multiplicative decrease plus conservative additive recovery avoids oscillation.
function chooseAdaptiveBitrate(profile, state, networkQuality){
  const ceiling = profile.maxBitrate;
  const floor = Math.min(ceiling, profile.adaptiveFloor || 500_000);
  const current = Math.max(floor, Math.min(ceiling, state.currentBitrate || ceiling));
  const { availableOutgoingBitrate, fractionLost, roundTripTime } = networkQuality;
  const capacityCeiling = availableOutgoingBitrate !== null
    ? Math.max(floor, availableOutgoingBitrate * QUALITY_ADAPTATION_HEADROOM)
    : null;
  const severePressure = (fractionLost !== null && fractionLost >= 0.08)
    || (roundTripTime !== null && roundTripTime >= 0.45);
  const moderatePressure = (fractionLost !== null && fractionLost >= 0.03)
    || (roundTripTime !== null && roundTripTime >= 0.3)
    || (capacityCeiling !== null && capacityCeiling < current * 0.9);

  if (severePressure || moderatePressure) {
    state.healthySamples = 0;
    const reduction = severePressure ? 0.7 : 0.85;
    const reduced = current * reduction;
    return Math.round(Math.max(floor, Math.min(reduced, capacityCeiling || ceiling)));
  }

  state.healthySamples += 1;
  if (state.healthySamples < 2 || current >= ceiling) return Math.round(current);
  state.healthySamples = 0;
  const increase = Math.max(250_000, current * 0.12);
  return Math.round(Math.min(ceiling, current + increase));
}

async function adaptSenderQuality(viewerId, pc){
  if (
    peerConnections.get(viewerId) !== pc
    || !['connected', 'completed'].includes(pc.iceConnectionState)
  ) return;
  const state = senderAdaptationStates.get(pc);
  if (!state || state.adapting || typeof pc.getStats !== 'function') return;
  state.adapting = true;

  try {
    const stats = await pc.getStats();
    if (
      peerConnections.get(viewerId) !== pc
      || senderAdaptationStates.get(pc) !== state
    ) return;
    const nextBitrate = chooseAdaptiveBitrate(state.profile, state, readNetworkQuality(stats));
    if (
      state.parametersApplied
      && Math.abs(nextBitrate - state.currentBitrate) < 100_000
    ) return;
    const track = localStream?.getVideoTracks()[0] || null;
    const applied = await tuneSenderParams(pc, state.profile, track, { maxBitrate: nextBitrate });
    if (applied) state.currentBitrate = nextBitrate;
  } catch (error) {
    console.warn(`Quality adaptation failed for viewer ${viewerId}`, error);
  } finally {
    state.adapting = false;
  }
}

function startAdaptiveQuality(viewerId, pc){
  const activeTimer = streamerQualityTimers.get(viewerId);
  if (activeTimer?.pc === pc) return;
  stopAdaptiveQuality(viewerId);
  const timer = setInterval(()=>{
    void adaptSenderQuality(viewerId, pc);
  }, QUALITY_ADAPTATION_INTERVAL_MS);
  streamerQualityTimers.set(viewerId, { pc, timer });
}

function stopAdaptiveQuality(viewerId, expectedPc = null){
  const activeTimer = streamerQualityTimers.get(viewerId);
  if (!activeTimer || (expectedPc && activeTimer.pc !== expectedPc)) return;
  clearInterval(activeTimer.timer);
  streamerQualityTimers.delete(viewerId);
}

// Combine screen audio and mic commentary into a single outbound audio track when both exist.
