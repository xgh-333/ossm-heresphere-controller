export function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

export class StabilizedHereSphereClock {
  constructor({
    softDeadbandMs = 80,
    softGain = 0.15,
    maxCorrectionMs = 20,
    seekConfirmMs = 800,
    seekCandidateWindowMs = 1500,
    seekCoherenceMs = 500,
    requiredSessionSamples = 2
  } = {}) {
    this.softDeadbandMs = softDeadbandMs;
    this.softGain = softGain;
    this.maxCorrectionMs = maxCorrectionMs;
    this.seekConfirmMs = seekConfirmMs;
    this.seekCandidateWindowMs = seekCandidateWindowMs;
    this.seekCoherenceMs = seekCoherenceMs;
    this.requiredSessionSamples = Math.max(1, Math.round(requiredSessionSamples));
    this.reset();
  }

  reset() {
    this.timestamp = null;
    this.videoKey = '';
    this.anchorSeconds = 0;
    this.anchorPerf = 0;
    this.playerState = 1;
    this.playbackSpeed = 1;
    this.lastReceivedPerf = 0;
    this.lastErrorMs = 0;
    this.lastCorrectionMs = 0;
    this.seekCandidate = null;
    this.sessionSamples = 0;
    this.ready = false;
  }

  hardAnchor(seconds, now, state, speed) {
    this.anchorSeconds = seconds;
    this.anchorPerf = now;
    this.playerState = state;
    this.playbackSpeed = speed;
    this.seekCandidate = null;
  }

  nowAt(perfNow = performance.now()) {
    if (!this.timestamp) return 0;
    if (this.playerState !== 0) return this.anchorSeconds;
    return this.anchorSeconds + ((perfNow - this.anchorPerf) / 1000) * this.playbackSpeed;
  }

  ageMs(perfNow = performance.now()) {
    return this.lastReceivedPerf ? perfNow - this.lastReceivedPerf : Infinity;
  }

  isPlaying() {
    return Boolean(this.timestamp) && this.playerState === 0;
  }

  isReady() {
    return Boolean(this.timestamp) && this.ready;
  }

  speed() {
    return this.playbackSpeed || 1;
  }

  invalidResult(reason) {
    return {
      accepted: false,
      invalid: true,
      reason,
      ready: this.ready,
      becameReady: false,
      priming: !this.ready,
      videoChanged: false,
      stateChanged: false,
      speedChanged: false,
      seekDetected: false,
      seekCandidate: false,
      candidateRejected: false,
      hardAnchor: false,
      errorMs: 0,
      correctionMs: 0
    };
  }

  acceptSample(timestamp, videoKey, perfNow, { resetPriming = false } = {}) {
    const wasReady = this.ready;
    this.timestamp = timestamp;
    this.videoKey = videoKey;
    this.lastReceivedPerf = perfNow;
    if (resetPriming) {
      this.sessionSamples = 1;
      this.ready = this.requiredSessionSamples <= 1;
    } else {
      this.sessionSamples = Math.min(this.requiredSessionSamples, this.sessionSamples + 1);
      this.ready = this.sessionSamples >= this.requiredSessionSamples;
    }
    return {
      ready: this.ready,
      becameReady: !wasReady && this.ready,
      priming: !this.ready
    };
  }

  update(timestamp, videoKey = '', perfNow = performance.now()) {
    if (!timestamp || typeof timestamp !== 'object' || Array.isArray(timestamp)) {
      return this.invalidResult('timestamp-object');
    }

    if (timestamp.currentTime === null || timestamp.currentTime === '') return this.invalidResult('currentTime');
    if (timestamp.playerState === null || timestamp.playerState === '') return this.invalidResult('playerState');
    if (timestamp.playbackSpeed === null || timestamp.playbackSpeed === '') return this.invalidResult('playbackSpeed');
    const reportedSeconds = Number(timestamp.currentTime);
    const state = Number(timestamp.playerState);
    const speedValue = Number(timestamp.playbackSpeed);
    if (!Number.isFinite(reportedSeconds) || reportedSeconds < 0) return this.invalidResult('currentTime');
    if (!Number.isFinite(state)) return this.invalidResult('playerState');
    if (!Number.isFinite(speedValue) || speedValue <= 0) return this.invalidResult('playbackSpeed');

    const safeSeconds = reportedSeconds;
    const safeState = state;
    const safeSpeed = speedValue;
    const nextVideoKey = String(videoKey || '');
    const previous = this.timestamp;
    const previousEstimate = previous ? this.nowAt(perfNow) : null;
    const videoChanged = Boolean(previous) && nextVideoKey !== this.videoKey;
    const stateChanged = Boolean(previous) && safeState !== this.playerState;
    const speedChanged = Boolean(previous) && Math.abs(safeSpeed - this.playbackSpeed) > 0.0001;
    this.lastCorrectionMs = 0;

    if (!previous || videoChanged || previousEstimate === null) {
      const errorMs = previousEstimate === null ? 0 : (safeSeconds - previousEstimate) * 1000;
      this.lastErrorMs = errorMs;
      this.hardAnchor(safeSeconds, perfNow, safeState, safeSpeed);
      const readiness = this.acceptSample(timestamp, nextVideoKey, perfNow, { resetPriming: true });
      return {
        accepted: true,
        invalid: false,
        previous,
        previousEstimate,
        videoChanged,
        stateChanged,
        speedChanged,
        seekDetected: false,
        seekCandidate: false,
        candidateRejected: false,
        hardAnchor: true,
        errorMs,
        correctionMs: 0,
        ...readiness
      };
    }

    const errorMs = (safeSeconds - previousEstimate) * 1000;
    const absErrorMs = Math.abs(errorMs);
    this.lastErrorMs = errorMs;

    if (absErrorMs >= this.seekConfirmMs) {
      const candidate = this.seekCandidate;
      const withinWindow = candidate && perfNow - candidate.firstPerf <= this.seekCandidateWindowMs;
      const candidateElapsedMs = candidate ? perfNow - candidate.lastPerf : 0;
      const candidateExpected = candidate
        ? candidate.seconds + (candidate.state === 0 ? (candidateElapsedMs / 1000) * candidate.speed : 0)
        : 0;
      const coherent = Boolean(
        withinWindow
        && candidate.videoKey === nextVideoKey
        && Math.abs((safeSeconds - candidateExpected) * 1000) <= this.seekCoherenceMs
      );

      if (!coherent) {
        this.seekCandidate = {
          seconds: safeSeconds,
          state: safeState,
          speed: safeSpeed,
          videoKey: nextVideoKey,
          direction: Math.sign(errorMs) || 1,
          firstPerf: perfNow,
          lastPerf: perfNow
        };
        return {
          accepted: false,
          invalid: false,
          previous,
          previousEstimate,
          videoChanged: false,
          stateChanged,
          speedChanged,
          seekDetected: false,
          seekCandidate: true,
          candidateRejected: false,
          hardAnchor: false,
          errorMs,
          correctionMs: 0,
          ready: this.ready,
          becameReady: false,
          priming: !this.ready
        };
      }

      this.hardAnchor(safeSeconds, perfNow, safeState, safeSpeed);
      const readiness = this.acceptSample(timestamp, nextVideoKey, perfNow);
      return {
        accepted: true,
        invalid: false,
        previous,
        previousEstimate,
        videoChanged: false,
        stateChanged,
        speedChanged,
        seekDetected: true,
        seekCandidate: false,
        candidateRejected: false,
        hardAnchor: true,
        errorMs,
        correctionMs: 0,
        ...readiness
      };
    }

    const candidateRejected = Boolean(this.seekCandidate);
    this.seekCandidate = null;

    let correctionMs = 0;
    let hardAnchor = false;
    if (stateChanged || speedChanged || safeState !== 0) {
      this.hardAnchor(safeSeconds, perfNow, safeState, safeSpeed);
      hardAnchor = true;
    } else {
      if (absErrorMs > this.softDeadbandMs) {
        correctionMs = clamp(errorMs * this.softGain, -this.maxCorrectionMs, this.maxCorrectionMs);
      }
      this.anchorSeconds = Math.max(0, previousEstimate + correctionMs / 1000);
      this.anchorPerf = perfNow;
      this.playerState = safeState;
      this.playbackSpeed = safeSpeed;
      this.lastCorrectionMs = correctionMs;
    }

    const readiness = this.acceptSample(timestamp, nextVideoKey, perfNow);
    return {
      accepted: true,
      invalid: false,
      previous,
      previousEstimate,
      videoChanged: false,
      stateChanged,
      speedChanged,
      seekDetected: false,
      seekCandidate: false,
      candidateRejected,
      hardAnchor,
      errorMs,
      correctionMs,
      ...readiness
    };
  }
}

export class BleOperationArbiter {
  constructor({ onMetrics = () => {}, onDropped = () => {}, onError = () => {}, onEvent = () => {} } = {}) {
    this.onMetrics = onMetrics;
    this.onDropped = onDropped;
    this.onError = onError;
    this.onEvent = onEvent;
    this.controlQueue = [];
    this.pendingStream = null;
    this.active = null;
    this.drainScheduled = false;
    this.sequence = 0;
    this.stats = {
      successful: 0,
      errors: 0,
      dropped: 0
    };
  }

  metrics() {
    return {
      ...this.stats,
      active: this.active ? 1 : 0,
      queueDepth: this.controlQueue.length + (this.pendingStream ? 1 : 0) + (this.active ? 1 : 0),
      activeLabel: this.active?.label || ''
    };
  }

  emitMetrics() {
    this.onMetrics(this.metrics());
  }

  makeItem(type, label, operation, metadata = {}) {
    let resolvePromise;
    let rejectPromise;
    const promise = new Promise((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    });
    return {
      id: ++this.sequence,
      type,
      label,
      operation,
      metadata,
      resolve: resolvePromise,
      reject: rejectPromise,
      promise
    };
  }

  enqueueControl(label, operation, { clearPendingStream = false, metadata = {} } = {}) {
    if (clearPendingStream) this.clearPendingStream(`priority: ${label}`);
    const item = this.makeItem('control', label, operation, metadata);
    this.controlQueue.push(item);
    this.onEvent({ event: 'enqueue_control', id: item.id, label, metadata, metrics: this.metrics() });
    this.scheduleDrain();
    this.emitMetrics();
    return item.promise;
  }

  submitStream(label, operation, metadata = {}) {
    const item = this.makeItem('stream', label, operation, metadata);
    if (this.pendingStream) {
      const replaced = this.pendingStream;
      this.pendingStream = null;
      this.stats.dropped += 1;
      replaced.resolve({ status: 'dropped', reason: 'replaced' });
      this.onDropped(replaced, 'replaced');
      this.onEvent({ event: 'drop_stream', id: replaced.id, label: replaced.label, reason: 'replaced', metadata: replaced.metadata, metrics: this.metrics() });
    }
    this.pendingStream = item;
    this.onEvent({ event: 'enqueue_stream', id: item.id, label, metadata, metrics: this.metrics() });
    this.scheduleDrain();
    this.emitMetrics();
    return item.promise;
  }

  clearPendingStream(reason = 'cleared') {
    if (!this.pendingStream) return 0;
    const item = this.pendingStream;
    this.pendingStream = null;
    this.stats.dropped += 1;
    item.resolve({ status: 'dropped', reason });
    this.onDropped(item, reason);
    this.onEvent({ event: 'drop_stream', id: item.id, label: item.label, reason, metadata: item.metadata, metrics: this.metrics() });
    this.emitMetrics();
    return 1;
  }

  scheduleDrain() {
    if (this.drainScheduled || this.active) return;
    this.drainScheduled = true;
    queueMicrotask(() => {
      this.drainScheduled = false;
      this.drain();
    });
  }

  nextItem() {
    if (this.controlQueue.length > 0) return this.controlQueue.shift();
    if (!this.pendingStream) return null;
    const stream = this.pendingStream;
    this.pendingStream = null;
    return stream;
  }

  async drain() {
    if (this.active) return;
    const item = this.nextItem();
    if (!item) {
      this.emitMetrics();
      return;
    }

    this.active = item;
    this.onEvent({ event: 'operation_start', id: item.id, type: item.type, label: item.label, metadata: item.metadata, metrics: this.metrics() });
    this.emitMetrics();
    try {
      const result = await item.operation();
      this.stats.successful += 1;
      this.onEvent({ event: 'operation_success', id: item.id, type: item.type, label: item.label, metadata: item.metadata, metrics: this.metrics() });
      item.resolve({ status: 'ok', result });
    } catch (error) {
      this.stats.errors += 1;
      this.onEvent({ event: 'operation_error', id: item.id, type: item.type, label: item.label, metadata: item.metadata, error: error?.message || String(error), metrics: this.metrics() });
      item.reject(error);
      this.onError(error, item);
    } finally {
      this.active = null;
      this.emitMetrics();
      this.scheduleDrain();
    }
  }

  async waitForIdle(timeoutMs = 1000) {
    const started = Date.now();
    while (this.active || this.controlQueue.length > 0 || this.pendingStream) {
      if (Date.now() - started >= timeoutMs) return false;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return true;
  }

  reset(reason = 'reset') {
    this.clearPendingStream(reason);
    for (const item of this.controlQueue.splice(0)) {
      item.resolve({ status: 'dropped', reason });
      this.stats.dropped += 1;
      this.onDropped(item, reason);
    }
    this.onEvent({ event: 'arbiter_reset', reason, metrics: this.metrics() });
    this.emitMetrics();
  }
}

export function computeLatestDueCommand(actions, currentIndex, currentTimeMs, reverse = false) {
  let nextIndex = currentIndex;
  while (nextIndex < actions.length && actions[nextIndex].at <= currentTimeMs) nextIndex += 1;
  const dueCount = nextIndex - currentIndex;
  if (dueCount <= 0) return { nextIndex: currentIndex, command: null, skipped: 0 };

  const sourceIndex = nextIndex - 1;
  if (sourceIndex >= actions.length - 1) {
    return { nextIndex, command: null, skipped: Math.max(0, dueCount - 1) };
  }

  const source = actions[sourceIndex];
  const targetAction = actions[sourceIndex + 1];
  const duration = Number(targetAction.at) - Number(source.at);
  if (!Number.isFinite(duration) || duration <= 0) {
    return { nextIndex, command: null, skipped: dueCount };
  }

  const target = reverse ? 100 - Number(targetAction.pos) : Number(targetAction.pos);
  return {
    nextIndex,
    command: {
      sourceIndex,
      sourceAt: source.at,
      target: clamp(Math.round(target), 0, 100),
      duration: clamp(Math.round(duration), 1, 10000)
    },
    skipped: Math.max(0, dueCount - 1)
  };
}

// Rail range, in percent, that the OSSM firmware uses in Streaming for its depth and stroke settings.
// Firmware 1.0.53+: stroke is a percentage of the depth. Older firmware: stroke is a percentage of the
// rail, capped by the depth, and the depth places that stroke within the remaining travel.
export function firmwareStreamingRange(depth, stroke, strokeIsRelative) {
  if (strokeIsRelative) return { min: depth - (depth * stroke) / 100, max: depth };
  const length = Math.min(stroke, depth);
  const min = ((100 - length) * depth) / 100;
  return { min, max: min + length };
}

// Converts the Min/Max limits to the depth and stroke settings sent to the OSSM. The resulting range
// (actualMin/actualMax) never leaves the limits. Older firmware cannot reach every range exactly, so the
// closest one inside the limits is used. Those settings also stay inside the limits on newer firmware,
// which makes the older formula the safe choice when the firmware is unknown.
export function computeFirmwareDepthRange(minDepth, maxDepth, strokeIsRelative = false) {
  const max = clamp(Math.round(Number(maxDepth) || 0), 0, 100);
  const min = clamp(Math.round(Number(minDepth) || 0), 0, max);
  let depth = max;
  let stroke = 0;
  if (strokeIsRelative) {
    stroke = max > 0 ? Math.floor(((max - min) * 100) / max) : 0;
  } else {
    let bestGap = Infinity;
    for (let d = min; d <= max; d += 1) {
      for (let s = 0; s <= d; s += 1) {
        const range = firmwareStreamingRange(d, s, false);
        if (range.min < min || range.max > max) continue;
        const gap = range.min - min + max - range.max;
        if (gap < bestGap) {
          bestGap = gap;
          depth = d;
          stroke = s;
        }
      }
    }
  }
  const actual = firmwareStreamingRange(depth, stroke, strokeIsRelative);
  return { min, max, depth, stroke, actualMin: actual.min, actualMax: actual.max };
}

export function findLastLocalMaximumBefore(actions, currentTimeMs) {
  if (!Array.isArray(actions) || actions.length === 0) return null;
  const time = Math.max(0, Number(currentTimeMs) || 0);
  let candidate = null;

  for (let index = 1; index < actions.length - 1; index += 1) {
    const previous = actions[index - 1];
    const current = actions[index];
    const next = actions[index + 1];
    if (Number(current.at) > time) break;
    const risingIntoPeak = Number(current.pos) > Number(previous.pos);
    const fallingOutOfPeak = Number(current.pos) >= Number(next.pos);
    if (risingIntoPeak && fallingOutOfPeak) {
      candidate = { index, action: { at: Number(current.at), pos: Number(current.pos) } };
    }
  }

  return candidate;
}

export function computeGentleReentryDurationMs(fromPosition, toPosition, railPercentPerSecond = 15) {
  const from = clamp(Number(fromPosition) || 0, 0, 100);
  const to = clamp(Number(toPosition) || 0, 0, 100);
  const speed = clamp(Number(railPercentPerSecond) || 15, 10, 40);
  const distance = Math.abs(to - from);
  if (distance < 0.5) return 0;
  return clamp(Math.round((distance / speed) * 1000), 500, 10000);
}

export function isHereSphereVideoCleared(timestamp) {
  if (!timestamp || typeof timestamp !== 'object' || Array.isArray(timestamp)) return false;
  const key = String(timestamp.resource || timestamp.path || timestamp.identifier || '');
  const duration = Number(timestamp.duration);
  const state = Number(timestamp.playerState);
  return !key && Number.isFinite(duration) && duration <= 0 && Number.isFinite(state) && state !== 0;
}
