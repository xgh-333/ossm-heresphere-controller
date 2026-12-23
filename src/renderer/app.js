import {
  BleOperationArbiter,
  StabilizedHereSphereClock,
  clamp,
  computeLatestDueCommand,
  computeFirmwareDepthRange,
  firmwareStreamingRange,
  findLastLocalMaximumBefore,
  computeGentleReentryDurationMs,
  isHereSphereVideoCleared
} from './core.mjs';
import { getLanguage, setLanguage, t } from './i18n.js';

const OSSM = Object.freeze({
  service: '522b443a-4f53-534d-0001-420badbabe69',
  command: '522b443a-4f53-534d-1000-420badbabe69',
  speedKnob: '522b443a-4f53-534d-1010-420badbabe69',
  latencyCompensation: '522b443a-4f53-534d-1030-420badbabe69',
  state: '522b443a-4f53-534d-2000-420badbabe69'
});

const STALE_TIMESTAMP_MS = 3000;
const DEFAULT_HERESPHERE_PORT = 23554;
const STREAM_PARK_DELAY_MS = 300;
const STREAM_PARK_DURATION_MS = 800;
const STREAM_PARK_RAW_TARGET = 100;
const BLE_ERROR_WINDOW_MS = 10000;
const BLE_ERROR_LIMIT = 3;
const BLE_RECOVERY_DELAY_MS = 250;

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8');
const $ = (id) => document.getElementById(id);
const ui = Object.fromEntries([
  'globalState', 'languageSelect', 'languageDialog', 'aboutButton', 'aboutDialog', 'aboutClose', 'aboutVersion',
  'playerSource', 'playerTitle', 'playerHelp', 'hsNetworkFields', 'hsBadge', 'hsHost', 'hsPort', 'hsConnect', 'hsDisconnect', 'videoPath', 'playerState', 'videoTime', 'playbackSpeed',
  'scriptBadge', 'scriptFolder', 'chooseScriptFolder', 'refreshScriptFolder', 'autoMatchStatus', 'libraryCount', 'matchMode',
  'scriptFile', 'scriptName', 'rawActionCount', 'simpleActionCount', 'scriptDuration', 'simpleMode', 'reverseMode', 'parkOnPause', 'reentrySpeed', 'reentrySpeedValue',
  'ossmBadge', 'ossmConnect', 'ossmDisconnect', 'speed', 'minDepth', 'maxDepth', 'sensation', 'buffer', 'offset',
  'speedValue', 'minDepthValue', 'maxDepthValue', 'effectiveRange', 'sensationValue', 'bufferValue', 'offsetValue',
  'testMode', 'testPosition', 'testPositionValue', 'testDuration', 'testDurationValue', 'testStatus', 'disarmButton', 'resumeAutoButton', 'sentPosition', 'commandsSent', 'actionIndex', 'timestampAge',
  'bleSuccess', 'bleErrors', 'droppedCommands', 'resyncCount', 'bleQueueDepth', 'clockCorrection', 'sleepBlocker',
  'log', 'clearLog', 'openLogFolder', 'purgeLogs', 'logsEnabled', 'logsStatus', 'logTotalSize', 'flightLogPath', 'bluetoothDialog', 'bluetoothDevices', 'bluetoothCancel'
].map((id) => [id, $(id)]));

class RendererFlightBuffer {
  constructor() {
    this.queue = [];
    this.timer = null;
    this.flushing = false;
    this.failed = false;
    this.enabled = false;
  }

  setEnabled(enabled) {
    this.enabled = Boolean(enabled);
    if (!this.enabled) this.queue = this.queue.filter((event) => this.isCritical(event.type, event));
  }

  isCritical(type, data = {}) {
    if (type === 'ui_log') return String(data.level || '').toUpperCase() === 'ERR';
    return ['operation_error', 'stream_exception', 'renderer_crash', 'main_error', 'unhandled_rejection'].includes(type);
  }

  record(type, data = {}) {
    if (!this.enabled && !this.isCritical(type, data)) return;
    this.queue.push({
      type,
      wallTime: new Date().toISOString(),
      perfMs: Number(performance.now().toFixed(3)),
      ...data
    });
    if (this.queue.length >= 100) this.flush();
    else if (!this.timer) this.timer = setTimeout(() => this.flush(), 250);
  }

  async flush() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.flushing || this.queue.length === 0) return;
    this.flushing = true;
    const batch = this.queue.splice(0, 1000);
    try {
      await window.desktopBridge.flight.recordBatch(batch);
      this.failed = false;
    } catch (error) {
      this.queue.unshift(...batch);
      if (!this.failed) console.error('Diagnostic log write failed:', error);
      this.failed = true;
    } finally {
      this.flushing = false;
      if (this.queue.length > 0 && !this.timer) this.timer = setTimeout(() => this.flush(), 250);
    }
  }
}

const flight = new RendererFlightBuffer();

function formatTime(seconds) {
  const safe = Number.isFinite(seconds) && seconds >= 0 ? seconds : 0;
  const minutes = Math.floor(safe / 60);
  const secs = Math.floor(safe % 60);
  const millis = Math.floor((safe % 1) * 1000);
  return `${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(millis).padStart(3, '0')}`;
}

function formatBytes(bytes) {
  const value = Math.max(0, Number(bytes) || 0);
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

function applyDiagnosticLogStatus(status) {
  const enabled = Boolean(status?.enabled);
  flight.setEnabled(enabled);
  ui.logsEnabled.checked = enabled;
  ui.logsStatus.textContent = enabled ? t('log.enabled') : t('log.disabled');
  ui.logsStatus.className = `badge ${enabled ? 'good' : 'neutral'}`;
  ui.logTotalSize.textContent = formatBytes(status?.totalBytes);
  ui.flightLogPath.textContent = enabled && status?.filePath ? status.filePath : t('log.none');
}

async function refreshDiagnosticLogStatus() {
  const status = await window.desktopBridge.flight.info();
  applyDiagnosticLogStatus(status);
  return status;
}

function log(message, level = 'INFO') {
  const localeMap = { fr: 'fr-FR', en: 'en-GB', es: 'es-ES', 'pt-BR': 'pt-BR' };
  const locale = localeMap[getLanguage()] || 'fr-FR';
  const line = `[${new Date().toLocaleTimeString(locale, { hour12: false })}] ${level.padEnd(4)} ${message}`;
  ui.log.textContent += `${line}\n`;
  ui.log.scrollTop = ui.log.scrollHeight;
  flight.record('ui_log', { level, message });
}

function setBadge(element, text, tone = 'neutral') {
  element.textContent = text;
  element.className = `badge ${tone}`;
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeActions(actions) {
  if (!Array.isArray(actions) || actions.length < 2) throw new Error('The funscript must contain at least two actions.');
  const result = actions.map((action, index) => {
    const pos = Number(action?.pos);
    const at = Number(action?.at);
    if (!Number.isFinite(pos) || !Number.isFinite(at)) throw new Error(`Action ${index + 1} is invalid.`);
    return { pos, at };
  });
  for (let index = 1; index < result.length; index += 1) {
    if (result[index].at < result[index - 1].at) throw new Error('The funscript timestamps are not in chronological order.');
  }
  return result;
}

function buildRdSimpleActions(actions) {
  let lastDirection = 0;
  const simpleActions = [];
  actions.forEach((value, index) => {
    const nextValue = actions[index + 1];
    if (!nextValue) return;
    const delta = value.pos - nextValue.pos;
    if (delta === 0) return;
    const direction = delta / Math.abs(delta);
    if (direction !== lastDirection) simpleActions.push(actions[index]);
    lastDirection = direction;
  });
  return simpleActions;
}

function parseFunscript(content) {
  let data = null;
  try {
    data = JSON.parse(content);
  } catch {
    const rows = content.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    data = {
      actions: rows.map((line) => {
        const [at, pos] = line.split(',');
        return { at: Number(at), pos: Number(pos) };
      })
    };
  }
  const actions = normalizeActions(data?.actions);
  return { actions, simpleActions: buildRdSimpleActions(actions), metadata: data || {} };
}

function segmentSnapshot(actions, currentTimeMs, reverse = false) {
  if (!Array.isArray(actions) || actions.length === 0) return null;
  let nextIndex = actions.findIndex((action) => action.at > currentTimeMs);
  if (nextIndex < 0) nextIndex = actions.length;
  const previousIndex = Math.max(0, Math.min(actions.length - 1, nextIndex - 1));
  const boundedNextIndex = Math.max(0, Math.min(actions.length - 1, nextIndex));
  const previous = actions[previousIndex];
  const next = actions[boundedNextIndex];
  let logicalPosition = Number(previous?.pos ?? 0);
  let ratio = 0;
  if (next && previous && next.at > previous.at && currentTimeMs >= previous.at && currentTimeMs <= next.at) {
    ratio = (currentTimeMs - previous.at) / (next.at - previous.at);
    logicalPosition = previous.pos + (next.pos - previous.pos) * ratio;
  }
  const rawPosition = reverse ? 100 - logicalPosition : logicalPosition;
  return {
    currentTimeMs,
    previousIndex,
    nextIndex: boundedNextIndex,
    previous,
    next,
    ratio: Number(ratio.toFixed(6)),
    logicalPosition: Number(logicalPosition.toFixed(3)),
    rawPosition: Number(rawPosition.toFixed(3))
  };
}

function buildGentleReentryTarget(actions, currentTimeMs, reverse = false) {
  if (!Array.isArray(actions) || actions.length === 0) return null;
  const peak = findLastLocalMaximumBefore(actions, currentTimeMs);
  let logicalPosition = null;
  let sourceAt = currentTimeMs;
  let sourceIndex = null;
  let source = 'current-position';

  if (peak) {
    logicalPosition = Number(peak.action.pos);
    sourceAt = Number(peak.action.at);
    sourceIndex = peak.index;
    source = 'last-local-maximum';
  } else {
    const snapshot = segmentSnapshot(actions, currentTimeMs, false);
    if (!snapshot) return null;
    logicalPosition = Number(snapshot.logicalPosition);
    sourceIndex = snapshot.previousIndex;
  }

  if (!Number.isFinite(logicalPosition)) return null;
  const rawTarget = reverse ? 100 - logicalPosition : logicalPosition;
  return {
    source,
    sourceAt,
    sourceIndex,
    logicalPosition: Number(logicalPosition.toFixed(3)),
    rawTarget: Number(clamp(rawTarget, 0, 100).toFixed(3))
  };
}

class OssmStreamingBle {
  constructor() {
    this.device = null;
    this.server = null;
    this.commandCharacteristic = null;
    this.stateCharacteristic = null;
    this.speedKnobCharacteristic = null;
    this.latencyCharacteristic = null;
    this.connected = false;
    this.lastState = null;
    this.errorTimes = [];
    this.arbiter = new BleOperationArbiter({
      onMetrics: (metrics) => this.updateMetrics(metrics),
      onDropped: (item, reason) => {
        updateDroppedMetric();
        flight.record('ble_drop', { id: item?.id, label: item?.label, reason, metadata: item?.metadata || null });
      },
      onError: (error, item) => this.onOperationError(error, item),
      onEvent: (event) => flight.record('ble_arbiter', event)
    });
  }

  updateMetrics(metrics) {
    ui.bleSuccess.textContent = String(metrics.successful);
    ui.bleErrors.textContent = String(metrics.errors);
    ui.bleQueueDepth.textContent = String(metrics.queueDepth);
    updateDroppedMetric();
  }

  async writeCharacteristic(characteristic, payload, preferWithoutResponse = false) {
    if (!characteristic) throw new Error('BLE characteristic is unavailable.');
    if (preferWithoutResponse && typeof characteristic.writeValueWithoutResponse === 'function') {
      await characteristic.writeValueWithoutResponse(payload);
    } else {
      await characteristic.writeValue(payload);
    }
  }

  async writeCommandRaw(command) {
    if (!this.commandCharacteristic) throw new Error('OSSM command characteristic is unavailable.');
    await this.writeCharacteristic(this.commandCharacteristic, encoder.encode(command), true);
  }

  enqueueControl(label, operation, options = {}) {
    return this.arbiter.enqueueControl(label, operation, options);
  }

  async connect() {
    if (!navigator.bluetooth) throw new Error('Web Bluetooth is unavailable in Electron.');
    if (this.connected) throw new Error('OSSM is already connected.');
    this.arbiter.reset('new connection');
    this.device = await navigator.bluetooth.requestDevice({
      filters: [{ services: [OSSM.service] }],
      optionalServices: [OSSM.service]
    });
    this.device.addEventListener('gattserverdisconnected', () => this.onDisconnected());
    this.server = await this.device.gatt.connect();
    const service = await this.server.getPrimaryService(OSSM.service);
    this.commandCharacteristic = await service.getCharacteristic(OSSM.command);
    this.speedKnobCharacteristic = await service.getCharacteristic(OSSM.speedKnob);
    this.latencyCharacteristic = await service.getCharacteristic(OSSM.latencyCompensation);
    try {
      this.stateCharacteristic = await service.getCharacteristic(OSSM.state);
    } catch {
      this.stateCharacteristic = null;
    }
    this.strokeIsRelative = false;
    this.connected = true;
    updateTestUi();

    try {
      await this.enqueueControl('go:streaming', () => this.writeCommandRaw('go:streaming'), { clearPendingStream: true });

      if (this.stateCharacteristic) {
        try {
          await this.enqueueControl('initial state', async () => {
            const value = await this.stateCharacteristic.readValue();
            this.handleState(value);
          });
          await this.enqueueControl('state notifications', async () => {
            await this.stateCharacteristic.startNotifications();
            this.stateCharacteristic.addEventListener('characteristicvaluechanged', (event) => this.handleState(event.target.value));
          });
        } catch (error) {
          log(`State notifications unavailable: ${error.message}`, 'WARN');
          this.stateCharacteristic = null;
        }
      }

      await this.enqueueControl('speed knob', () => this.writeCharacteristic(this.speedKnobCharacteristic, encoder.encode('false')));
      await this.enqueueControl('latency compensation', () => this.writeCharacteristic(this.latencyCharacteristic, encoder.encode('true')));
      await applyRememberedMotorSettings();
      setBadge(ui.ossmBadge, this.device.name || t('ossm.connected'), 'good');
      log('OSSM connected, Streaming mode active, latency compensation enabled.');
    } catch (error) {
      await this.disconnect({ silent: true });
      throw error;
    }
  }

  handleState(value) {
    const text = decoder.decode(value).replace(/\0/g, '').trim();
    if (!text.startsWith('{')) return;
    try {
      const state = JSON.parse(text);
      if (state && typeof state === 'object') {
        this.lastState = state;
        // Reported since firmware 1.0.49; the stroke formula changed in 1.0.53. The firmware does not report its version.
        this.strokeIsRelative = 'firmwareProvenanceId' in state;
        let learned = false;
        for (const name of ['speed', 'sensation']) {
          if (!Number.isFinite(Number(rememberedMotorSettings[name])) && Number.isFinite(Number(state[name]))) {
            updateSlider(name, Number(state[name]), false);
            rememberedMotorSettings[name] = Number(state[name]);
            learned = true;
          }
        }
        if (!hasRememberedDepthRange()
          && Number.isFinite(Number(state.depth)) && Number.isFinite(Number(state.stroke))) {
          const depth = clamp(Math.round(Number(state.depth)), 0, 100);
          const stroke = clamp(Math.round(Number(state.stroke)), 0, 100);
          const range = firmwareStreamingRange(depth, stroke, this.strokeIsRelative);
          ui.maxDepth.value = String(Math.floor(range.max));
          ui.minDepth.value = String(Math.min(Math.ceil(range.min), Math.floor(range.max)));
          updateDepthRangeUi(false);
          learned = true;
        }
        if (!Number.isFinite(Number(rememberedMotorSettings.buffer)) && Number.isFinite(Number(state.buffer))) {
          updateSlider('buffer', Number(state.buffer) * 2, false);
          learned = true;
        }
        if (learned) saveMotorSettings();
      }
    } catch (error) {
      log(`Invalid OSSM state JSON: ${error.message}`, 'WARN');
    }
  }

  sendStreamPosition(position, timeMs, metadata = {}) {
    if (!this.connected) return Promise.resolve({ status: 'dropped', reason: 'disconnected' });
    const pos = clamp(Math.round(position), 0, 100);
    const duration = clamp(Math.round(timeMs), 1, 10000);
    const command = `stream:${pos}:${duration}`;
    const enrichedMetadata = {
      ...metadata,
      pos,
      duration,
      createdPerfMs: Number(performance.now().toFixed(3)),
      videoSeconds: Number(clock.nowAt().toFixed(6)),
      actionIndex: scheduler.currentIndex,
      armed,
      playing: clock.isPlaying(),
      parking: streamPark.active
    };
    flight.record('stream_created', { command, metadata: enrichedMetadata });
    return this.arbiter.submitStream(command, () => this.writeCommandRaw(command), enrichedMetadata)
      .then((result) => {
        flight.record('stream_result', { command, result, metadata: enrichedMetadata });
        if (result.status === 'ok') {
          if (metadata.kind === 'script') scheduler.commandsSent += 1;
          scheduler.lastPosition = pos;
          ui.commandsSent.textContent = String(scheduler.commandsSent);
          ui.sentPosition.textContent = String(pos);
        }
        return result;
      })
      .catch((error) => {
        flight.record('stream_exception', { command, error: error?.message || String(error), metadata: enrichedMetadata });
        log(`${command} failed: ${error.message}`, 'ERR');
        return { status: 'error', error };
      });
  }

  clearPendingStream(reason) {
    return this.arbiter.clearPendingStream(reason);
  }

  async setParameter(name, value) {
    const command = `set:${name}:${value}`;
    await this.enqueueControl(command, () => this.writeCommandRaw(command));
    log(`OSSM setting: ${command}`);
  }

  onOperationError(error, item) {
    if (item.type !== 'stream') return;
    const now = performance.now();
    this.errorTimes = this.errorTimes.filter((time) => now - time <= BLE_ERROR_WINDOW_MS);
    this.errorTimes.push(now);
    scheduler.writeErrors += 1;
    this.clearPendingStream('BLE error');
    if (this.errorTimes.length >= BLE_ERROR_LIMIT) {
      disarm('repeated BLE errors');
      log(`${this.errorTimes.length} BLE errors in under ${BLE_ERROR_WINDOW_MS / 1000} s: automation disarmed.`, 'ERR');
      return;
    }
    scheduler.recoverAfterBleError();
  }

  async disconnect({ silent = false } = {}) {
    disarm('OSSM disconnecting');
    this.clearPendingStream('disconnecting');
    try {
      if (this.commandCharacteristic && this.connected) {
        await this.enqueueControl('stop before disconnecting', () => this.writeCommandRaw('set:speed:0'), { clearPendingStream: true });
      }
    } catch {}
    try {
      if (this.server?.connected) this.server.disconnect();
    } catch {}
    this.onDisconnected(silent);
  }

  onDisconnected(silent = false) {
    const wasConnected = this.connected;
    this.connected = false;
    this.server = null;
    this.commandCharacteristic = null;
    this.stateCharacteristic = null;
    this.speedKnobCharacteristic = null;
    this.latencyCharacteristic = null;
    this.arbiter.reset('disconnecting');
    setBadge(ui.ossmBadge, t('ossm.disconnected'), 'neutral');
    setTestMode(false);
    disarm('OSSM disconnected');
    if (wasConnected && !silent) log('OSSM disconnected.');
  }
}

class RdScheduler {
  constructor() {
    this.actions = [];
    this.simpleActions = [];
    this.currentIndex = 0;
    this.timer = null;
    this.recoveryTimer = null;
    this.seekSettleTimer = null;
    this.commandsSent = 0;
    this.writeErrors = 0;
    this.lastPosition = null;
    this.skippedDue = 0;
    this.resyncs = 0;
  }

  activeActions() {
    return ui.simpleMode.checked ? this.simpleActions : this.actions;
  }

  setScript(parsed) {
    this.actions = parsed.actions;
    this.simpleActions = parsed.simpleActions;
    this.reset();
  }

  reset() {
    this.stop();
    if (this.recoveryTimer) clearTimeout(this.recoveryTimer);
    if (this.seekSettleTimer) clearTimeout(this.seekSettleTimer);
    this.recoveryTimer = null;
    this.seekSettleTimer = null;
    this.currentIndex = 0;
    this.commandsSent = 0;
    this.writeErrors = 0;
    this.lastPosition = null;
    this.skippedDue = 0;
    this.resyncs = 0;
    ui.commandsSent.textContent = '0';
    ui.sentPosition.textContent = '—';
    ui.actionIndex.textContent = '0';
    ui.resyncCount.textContent = '0';
    updateDroppedMetric();
  }

  seekTo(seconds, reason = '') {
    ossm.clearPendingStream(reason || 'repositioning');
    const actions = this.activeActions();
    const currentTimeMs = Math.max(0, seconds * 1000);
    const snapshot = segmentSnapshot(actions, currentTimeMs, ui.reverseMode.checked);
    const previousIndex = this.currentIndex;
    this.currentIndex = actions.findIndex((action) => action.at > currentTimeMs);
    if (this.currentIndex === -1) this.currentIndex = actions.length;
    ui.actionIndex.textContent = String(this.currentIndex);
    flight.record('scheduler_seek', { reason, seconds, currentTimeMs, previousIndex, nextIndex: this.currentIndex, snapshot, simplified: ui.simpleMode.checked, reverse: ui.reverseMode.checked });
    if (reason) {
      this.resyncs += 1;
      ui.resyncCount.textContent = String(this.resyncs);
      log(`Script repositioned to ${formatTime(seconds)} (index ${this.currentIndex}, ${reason}).`);
    }
  }

  start() {
    if (this.timer || streamPark.active || this.recoveryTimer || this.seekSettleTimer) return;
    this.timer = setInterval(() => this.tick(), 2);
    flight.record('scheduler_start', { index: this.currentIndex, videoSeconds: Number(clock.nowAt().toFixed(6)) });
    log('R+D scheduler started (2 ms).');
  }

  stop() {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
    flight.record('scheduler_stop', { index: this.currentIndex, videoSeconds: Number(clock.nowAt().toFixed(6)) });
    log('Scheduler stopped.');
  }

  tick() {
    if (!armed || !ossm.connected || !clock.isPlaying() || streamPark.active) return;
    if (clock.ageMs() > STALE_TIMESTAMP_MS) return;
    if (Math.abs(clock.speed() - 1) > 0.001) return;

    const actions = this.activeActions();
    if (actions.length === 0) return;
    const currentTimeMs = clock.nowAt() * 1000 + Number(ui.offset.value) + Number(ui.buffer.value);
    const previousIndex = this.currentIndex;
    const due = computeLatestDueCommand(actions, this.currentIndex, currentTimeMs, ui.reverseMode.checked);
    if (due.nextIndex === this.currentIndex) return;

    flight.record('scheduler_due', {
      currentTimeMs,
      videoSeconds: Number(clock.nowAt().toFixed(6)),
      offsetMs: Number(ui.offset.value),
      deviceBufferMs: Number(ui.buffer.value),
      previousIndex,
      due,
      snapshot: segmentSnapshot(actions, currentTimeMs, ui.reverseMode.checked),
      simplified: ui.simpleMode.checked,
      reverse: ui.reverseMode.checked
    });
    this.currentIndex = due.nextIndex;
    ui.actionIndex.textContent = String(this.currentIndex);
    if (due.skipped > 0) {
      this.skippedDue += due.skipped;
      updateDroppedMetric();
    }
    if (!due.command) return;

    ossm.sendStreamPosition(due.command.target, due.command.duration, {
      kind: 'script',
      sourceAt: due.command.sourceAt,
      sourceIndex: due.command.sourceIndex
    });
  }

  suspendForClockCandidate() {
    this.stop();
    ossm.clearPendingStream('clock jump awaiting confirmation');
    if (this.seekSettleTimer) clearTimeout(this.seekSettleTimer);
    this.seekSettleTimer = null;
  }

  resumeAfterClockCandidate() {
    if (!armed || !ossm.connected || !clock.isPlaying() || streamPark.active) return;
    this.start();
  }

  settleAfterSeek(seconds) {
    this.stop();
    if (this.seekSettleTimer) clearTimeout(this.seekSettleTimer);
    this.seekSettleTimer = null;
    this.seekTo(seconds, 'confirmed player seek');
    if (!armed || !ossm.connected || !clock.isPlaying() || streamPark.active) return;
    this.start();
  }

  recoverAfterBleError() {
    if (this.recoveryTimer || !armed) return;
    this.stop();
    ossm.clearPendingStream('BLE recovery');
    this.recoveryTimer = setTimeout(() => {
      this.recoveryTimer = null;
      if (!armed || !ossm.connected || !clock.isPlaying() || streamPark.active) return;
      this.seekTo(clock.nowAt(), 'BLE recovery');
      this.start();
    }, BLE_RECOVERY_DELAY_MS);
  }
}

class StreamingParkController {
  constructor() {
    this.delayTimer = null;
    this.finishTimer = null;
    this.active = false;
    this.phase = '';
    this.paused = false;
    this.resumeRequested = false;
    this.pendingReentry = null;
    this.parkUntilPerf = 0;
    this.runToken = 0;
  }

  clearDelay() {
    if (this.delayTimer) clearTimeout(this.delayTimer);
    this.delayTimer = null;
  }

  clearFinish() {
    if (this.finishTimer) clearTimeout(this.finishTimer);
    this.finishTimer = null;
  }

  cancelActiveTracking(reason = '') {
    if (!this.active) return;
    this.runToken += 1;
    this.clearFinish();
    flight.record('motion_phase_cancelled', { phase: this.phase, reason, videoSeconds: Number(clock.nowAt().toFixed(6)) });
    this.active = false;
    this.phase = '';
    this.parkUntilPerf = 0;
    updateGlobalState();
  }

  captureReentryTarget() {
    if (!parsedScript?.actions?.length) return null;
    const currentTimeMs = Math.max(0, clock.nowAt() * 1000);
    const target = buildGentleReentryTarget(parsedScript.actions, currentTimeMs, ui.reverseMode.checked);
    if (!target) return null;
    flight.record('reentry_target_captured', {
      ...target,
      pauseTimeMs: currentTimeMs,
      reverse: ui.reverseMode.checked,
      minDepth: Number(ui.minDepth.value),
      maxDepth: Number(ui.maxDepth.value)
    });
    return target;
  }

  onPause({ initial = false } = {}) {
    flight.record('park_pause_received', {
      initial,
      active: this.active,
      phase: this.phase,
      armed,
      connected: ossm.connected,
      parkOnPause: Boolean(ui.parkOnPause.checked),
      videoSeconds: Number(clock.nowAt().toFixed(6))
    });
    this.paused = true;
    this.resumeRequested = false;
    scheduler.stop();
    ossm.clearPendingStream('player paused');
    this.clearDelay();

    if (initial) {
      this.pendingReentry = null;
      return;
    }

    if (!ui.parkOnPause.checked) {
      this.pendingReentry = null;
      log('Player paused: holding the current position, no auto-park.');
      return;
    }

    this.pendingReentry = this.captureReentryTarget();
    if (this.active && this.phase === 'reentry') this.cancelActiveTracking('paused again during gentle re-entry');
    if (this.active && this.phase === 'park') return;
    if (!armed || !ossm.connected || manualStopLatched) return;

    this.delayTimer = setTimeout(() => {
      this.delayTimer = null;
      this.startPark({ reason: 'player paused' });
    }, STREAM_PARK_DELAY_MS);
    log(`Pause with auto-park: returning to the bottom in ${STREAM_PARK_DELAY_MS} ms.`);
  }

  onVideoStopped({ wasArmed = false } = {}) {
    flight.record('video_stop_received', {
      wasArmed,
      active: this.active,
      phase: this.phase,
      connected: ossm.connected,
      videoSeconds: Number(clock.nowAt().toFixed(6))
    });
    this.paused = true;
    this.resumeRequested = false;
    this.pendingReentry = null;
    scheduler.stop();
    ossm.clearPendingStream('video closed');
    this.clearDelay();
    if (this.active && this.phase === 'reentry') this.cancelActiveTracking('video closed during gentle re-entry');
    if (this.active && this.phase === 'park') return;
    if (!wasArmed || !ossm.connected || manualStopLatched) return;
    this.startPark({ force: true, reason: 'video closed' });
  }

  onPlay() {
    flight.record('park_play_received', {
      active: this.active,
      phase: this.phase,
      armed,
      connected: ossm.connected,
      hasReentry: Boolean(this.pendingReentry),
      videoSeconds: Number(clock.nowAt().toFixed(6))
    });
    this.paused = false;
    this.clearDelay();
    if (!armed || manualStopLatched) return;

    if (this.active && this.phase === 'park') {
      this.resumeRequested = true;
      log(this.pendingReentry
        ? 'Playback resumed while parking: gentle re-entry will start once the arm is at the bottom.'
        : 'Playback resumed while parking: the script will resume once the arm is at the bottom.', 'WARN');
      return;
    }

    if (this.active && this.phase === 'reentry') return;
    if (this.pendingReentry && ui.parkOnPause.checked) {
      this.startGentleReentry();
      return;
    }
    this.resumeNow('player resumed');
  }

  async startPark({ force = false, reason = 'Streaming park' } = {}) {
    if (this.active || !ossm.connected || manualStopLatched || (!armed && !force)) return;
    const token = ++this.runToken;
    this.active = true;
    this.phase = 'park';
    this.resumeRequested = false;
    updateGlobalState();
    scheduler.stop();
    ossm.clearPendingStream('Streaming park');

    const rawTarget = STREAM_PARK_RAW_TARGET;
    flight.record('park_start', {
      rawTarget,
      durationMs: STREAM_PARK_DURATION_MS,
      reverse: ui.reverseMode.checked,
      reason,
      videoSeconds: Number(clock.nowAt().toFixed(6))
    });
    log(`Auto-park: target bottom of rail ${rawTarget}, duration ${STREAM_PARK_DURATION_MS} ms.`, 'WARN');
    const result = await ossm.sendStreamPosition(rawTarget, STREAM_PARK_DURATION_MS, { kind: 'park', reason });
    if (token !== this.runToken) return;
    if (result.status !== 'ok') {
      this.active = false;
      this.phase = '';
      this.pendingReentry = null;
      updateGlobalState();
      log('Auto-park was not sent; the machine gets no new command and gentle re-entry is cancelled.', 'ERR');
      return;
    }

    this.parkUntilPerf = performance.now() + STREAM_PARK_DURATION_MS;
    this.clearFinish();
    this.finishTimer = setTimeout(() => this.finishPark(token), STREAM_PARK_DURATION_MS + 20);
  }

  finishPark(token = this.runToken) {
    if (token !== this.runToken) return;
    this.clearFinish();
    this.active = false;
    this.phase = '';
    this.parkUntilPerf = 0;
    flight.record('park_finish', {
      resumeRequested: this.resumeRequested,
      paused: this.paused,
      hasReentry: Boolean(this.pendingReentry),
      videoSeconds: Number(clock.nowAt().toFixed(6))
    });
    updateGlobalState();
    if (!this.resumeRequested || this.paused) return;
    if (this.pendingReentry && ui.parkOnPause.checked) this.startGentleReentry();
    else this.resumeNow('Streaming park');
  }

  async startGentleReentry() {
    const target = this.pendingReentry;
    if (!target || this.active || !armed || manualStopLatched || !ossm.connected || !clock.isPlaying()) return;
    const durationMs = computeGentleReentryDurationMs(STREAM_PARK_RAW_TARGET, target.rawTarget, Number(ui.reentrySpeed.value));
    if (durationMs <= 0) {
      this.pendingReentry = null;
      this.resumeNow('gentle re-entry not needed');
      return;
    }

    const token = ++this.runToken;
    this.active = true;
    this.phase = 'reentry';
    this.resumeRequested = false;
    updateGlobalState();
    scheduler.stop();
    ossm.clearPendingStream('gentle re-entry');
    flight.record('reentry_start', {
      ...target,
      durationMs,
      speedPercentPerSecond: Number(ui.reentrySpeed.value),
      videoSeconds: Number(clock.nowAt().toFixed(6))
    });
    log(`Gentle re-entry: moving to ${Math.round(target.rawTarget)} over ${durationMs} ms; the script is waiting.`, 'WARN');
    const result = await ossm.sendStreamPosition(target.rawTarget, durationMs, {
      kind: 'reentry',
      sourceAt: target.sourceAt,
      sourceIndex: target.sourceIndex
    });
    if (token !== this.runToken) return;
    if (result.status !== 'ok') {
      this.active = false;
      this.phase = '';
      this.pendingReentry = null;
      updateGlobalState();
      log('Gentle re-entry was not sent; the script stays suspended.', 'ERR');
      return;
    }

    this.clearFinish();
    this.finishTimer = setTimeout(() => this.finishGentleReentry(token), durationMs + 20);
  }

  finishGentleReentry(token = this.runToken) {
    if (token !== this.runToken) return;
    this.clearFinish();
    this.active = false;
    this.phase = '';
    const target = this.pendingReentry;
    this.pendingReentry = null;
    flight.record('reentry_finish', {
      target,
      paused: this.paused,
      videoSeconds: Number(clock.nowAt().toFixed(6))
    });
    updateGlobalState();
    if (!this.paused) this.resumeNow('gentle re-entry finished');
  }

  resumeNow(reason) {
    this.resumeRequested = false;
    if (!armed || manualStopLatched || !ossm.connected || !clock.isPlaying()) return;
    scheduler.seekTo(clock.nowAt(), reason);
    scheduler.start();
  }

  onDisarm({ preserveActive = true } = {}) {
    this.clearDelay();
    this.resumeRequested = false;
    this.pendingReentry = null;
    if (!preserveActive || !this.active) {
      this.runToken += 1;
      this.clearFinish();
      this.active = false;
      this.phase = '';
      this.parkUntilPerf = 0;
    }
    updateGlobalState();
  }

  onPauseOptionChanged(enabled) {
    if (!enabled) this.pendingReentry = null;
  }
}

const clock = new StabilizedHereSphereClock();
const scheduler = new RdScheduler();
const ossm = new OssmStreamingBle();
const streamPark = new StreamingParkController();

let parsedScript = null;
let armed = false;
let manualStopLatched = false;
let testMode = false;
let lastTestTarget = null;
let currentVideoKey = '';
let loadedVideoKey = '';
let scriptLibraryRoot = '';
let autoLoadGeneration = 0;
let lastAutoArmFailure = '';
let playerSource = 'heresphere';
let playerStatus = null;
let hereSphereConnectGeneration = 0;
let hereSphereConnected = false;
let hereSphereAutoConnectBusy = false;
let manualHereSphereDisconnect = false;
let lastHereSphereConnectError = '';
let hereSphereSessionInvalidated = true;
let lastTimestampRejection = '';

const SCRIPT_FOLDER_STORAGE_KEY = 'ossm-heresphere-script-folder';
const HERESPHERE_HOST_STORAGE_KEY = 'ossm-heresphere-last-host';
const MOTOR_SETTINGS_STORAGE_KEY = 'ossm-heresphere-motor-settings';
const PLAYBACK_SETTINGS_STORAGE_KEY = 'ossm-heresphere-playback-settings';
let rememberedMotorSettings = loadRememberedMotorSettings();
let rememberedPlaybackSettings = loadRememberedPlaybackSettings();

function loadRememberedPlaybackSettings() {
  try {
    const parsed = JSON.parse(localStorage.getItem(PLAYBACK_SETTINGS_STORAGE_KEY) || '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function savePlaybackSettings() {
  rememberedPlaybackSettings = {
    simplified: Boolean(ui.simpleMode.checked),
    reverse: Boolean(ui.reverseMode.checked),
    parkOnPause: Boolean(ui.parkOnPause.checked),
    reentrySpeed: clamp(Math.round(Number(ui.reentrySpeed.value) || 15), 10, 40)
  };
  localStorage.setItem(PLAYBACK_SETTINGS_STORAGE_KEY, JSON.stringify(rememberedPlaybackSettings));
}

ui.simpleMode.checked = rememberedPlaybackSettings.simplified === true;
ui.reverseMode.checked = rememberedPlaybackSettings.reverse !== false;
ui.parkOnPause.checked = rememberedPlaybackSettings.parkOnPause === true;
ui.reentrySpeed.value = String(clamp(Math.round(Number(rememberedPlaybackSettings.reentrySpeed) || 15), 10, 40));
ui.reentrySpeedValue.textContent = `${ui.reentrySpeed.value} %/s`;
ui.reentrySpeed.disabled = !ui.parkOnPause.checked;

function loadRememberedMotorSettings() {
  try {
    const parsed = JSON.parse(localStorage.getItem(MOTOR_SETTINGS_STORAGE_KEY) || '{}');
    const settings = parsed && typeof parsed === 'object' ? parsed : {};
    // Earlier versions saved the limits as depth = max and stroke = max - min.
    if (!Number.isFinite(settings.maxDepth) && Number.isFinite(settings.depth) && Number.isFinite(settings.stroke)) {
      settings.maxDepth = settings.depth;
      settings.minDepth = Math.max(0, settings.depth - settings.stroke);
    }
    return settings;
  } catch {
    return {};
  }
}

function hasRememberedDepthRange() {
  return Number.isFinite(rememberedMotorSettings.minDepth) && Number.isFinite(rememberedMotorSettings.maxDepth);
}

function currentDepthRange() {
  return computeFirmwareDepthRange(Number(ui.minDepth.value), Number(ui.maxDepth.value), ossm.strokeIsRelative);
}

async function sendDepthRange() {
  const range = currentDepthRange();
  await ossm.setParameter('depth', range.depth);
  await ossm.setParameter('stroke', range.stroke);
  log(`Depth limits ${range.min}–${range.max}% sent as depth ${range.depth}, stroke ${range.stroke} (${ossm.strokeIsRelative ? 'newer' : 'older'} firmware formula): actual range ${range.actualMin.toFixed(1)}–${range.actualMax.toFixed(1)}%.`);
}

function saveMotorSettings() {
  rememberedMotorSettings = {
    speed: Number(ui.speed.value),
    minDepth: Number(ui.minDepth.value),
    maxDepth: Number(ui.maxDepth.value),
    sensation: Number(ui.sensation.value),
    buffer: Number(ui.buffer.value),
    offset: Number(ui.offset.value)
  };
  localStorage.setItem(MOTOR_SETTINGS_STORAGE_KEY, JSON.stringify(rememberedMotorSettings));
}

async function applyRememberedMotorSettings() {
  for (const name of ['speed', 'sensation', 'buffer']) {
    const value = Number(rememberedMotorSettings[name]);
    if (!Number.isFinite(value)) continue;
    const transmitted = name === 'buffer' ? value / 2 : value;
    await ossm.setParameter(name, transmitted);
  }
  if (hasRememberedDepthRange()) await sendDepthRange();
  updateDepthRangeUi(false);
}

function videoKey(timestamp) {
  return String(timestamp?.resource || timestamp?.path || timestamp?.identifier || '');
}

function updateDroppedMetric() {
  const bleDropped = ossm?.arbiter?.metrics().dropped || 0;
  const schedulerDropped = scheduler?.skippedDue || 0;
  ui.droppedCommands.textContent = String(bleDropped + schedulerDropped);
}

function updateGlobalState() {
  if (testMode) {
    ui.globalState.textContent = t('state.test');
    ui.globalState.className = 'pill warn';
  } else if (manualStopLatched) {
    ui.globalState.textContent = t('state.manualStop');
    ui.globalState.className = 'pill bad';
  } else if (streamPark.active && streamPark.phase === 'reentry') {
    ui.globalState.textContent = t('state.reentry');
    ui.globalState.className = 'pill warn';
  } else if (streamPark.active) {
    ui.globalState.textContent = t('state.parking');
    ui.globalState.className = 'pill warn';
  } else if (armed) {
    ui.globalState.textContent = t('state.armed');
    ui.globalState.className = 'pill good';
  } else {
    ui.globalState.textContent = t('state.waiting');
    ui.globalState.className = 'pill neutral';
  }
}

function disarm(reason = '') {
  const wasActive = armed || Boolean(scheduler.timer) || streamPark.active;
  armed = false;
  scheduler.stop();
  ossm.clearPendingStream(reason || 'disarming');
  streamPark.onDisarm({ preserveActive: ossm.connected });
  updateGlobalState();
  if (reason && wasActive) log(`Disarmed: ${reason}.`, 'WARN');
}

function clearLoadedScript(statusText = 'No script') {
  parsedScript = null;
  loadedVideoKey = '';
  scheduler.setScript({ actions: [], simpleActions: [] });
  ui.scriptName.textContent = '—';
  ui.rawActionCount.textContent = '0';
  ui.simpleActionCount.textContent = '0';
  ui.scriptDuration.textContent = '00:00.000';
  ui.matchMode.textContent = '—';
  setBadge(ui.scriptBadge, statusText, 'neutral');
}

function displayLoadedScript(parsed, displayName, matchMode = 'Manual') {
  parsedScript = parsed;
  scheduler.setScript(parsedScript);
  ui.scriptName.textContent = displayName;
  ui.rawActionCount.textContent = String(parsedScript.actions.length);
  ui.simpleActionCount.textContent = String(parsedScript.simpleActions.length);
  ui.scriptDuration.textContent = formatTime(parsedScript.actions.at(-1).at / 1000);
  ui.matchMode.textContent = matchMode;
  setBadge(ui.scriptBadge, t('status.scriptLoaded'), 'good');
}

function updateLibrarySummary(summary) {
  scriptLibraryRoot = String(summary?.root || '');
  ui.scriptFolder.textContent = scriptLibraryRoot || t('script.noFolder');
  ui.libraryCount.textContent = String(Number(summary?.count) || 0);
  ui.refreshScriptFolder.disabled = !scriptLibraryRoot;
  if (scriptLibraryRoot) localStorage.setItem(SCRIPT_FOLDER_STORAGE_KEY, scriptLibraryRoot);
}

function matchModeLabel(priority) {
  return priority === 'video-filename' ? 'Full name' : 'Name without extension';
}

function setAutoMatchStatus(text, tone = 'neutral') {
  ui.autoMatchStatus.textContent = text;
  ui.autoMatchStatus.className = `helper ${tone === 'bad' ? 'status-bad' : tone === 'good' ? 'status-good' : tone === 'warn' ? 'status-warn' : ''}`.trim();
}

function updateTestUi(statusText = '') {
  ui.testMode.checked = testMode;
  ui.testMode.disabled = !ossm.connected;
  ui.testPosition.disabled = !testMode;
  ui.testDuration.disabled = !testMode;
  ui.testPositionValue.textContent = ui.testPosition.value;
  ui.testDurationValue.textContent = `${ui.testDuration.value} ms`;
  const limitsAreZero = Number(ui.speed.value) === 0 || Number(ui.sensation.value) === 0;
  if (!ossm.connected) ui.testStatus.textContent = t('test.needsOssm');
  else if (testMode && limitsAreZero) ui.testStatus.textContent = t('test.zeroLimits');
  else ui.testStatus.textContent = statusText || (testMode ? t('test.ready') : '');
}

function setTestMode(enabled) {
  const next = Boolean(enabled) && ossm.connected;
  if (next !== testMode) {
    testMode = next;
    lastTestTarget = null;
    // The manual stop keeps scripts, parking and re-entry out while testing. It stays latched on exit,
    // so a video that is already playing cannot start motion by itself.
    manualStopLatched = true;
    disarm(next ? 'test mode enabled' : 'test mode disabled');
    log(next ? 'Test mode enabled: scripts are stopped.' : 'Test mode disabled. Use Resume automation to follow scripts again.', 'WARN');
  }
  updateGlobalState();
  updateTestUi();
}

async function sendTestPosition() {
  if (!testMode || !ossm.connected) return;
  const position = Number(ui.testPosition.value);
  const duration = Number(ui.testDuration.value);
  // Same mapping and same send path as a script action.
  const target = ui.reverseMode.checked ? 100 - position : position;
  if (target === lastTestTarget) return;
  lastTestTarget = target;
  const result = await ossm.sendStreamPosition(target, duration, { kind: 'test' });
  if (result.status !== 'ok') {
    if (lastTestTarget === target) lastTestTarget = null;
    if (result.reason !== 'replaced') updateTestUi(t('test.failed'));
    return;
  }
  updateTestUi(t('test.sent', { position, raw: target, duration }));
  log(`Test position ${position} sent as stream:${target}:${duration}.`);
}

async function tryAutomaticArm(reason) {
  if (manualStopLatched || !parsedScript || !loadedVideoKey || loadedVideoKey !== currentVideoKey || armed) return;
  try {
    arm();
    lastAutoArmFailure = '';
    log(`Armed automatically (${reason}).`);
  } catch (error) {
    if (lastAutoArmFailure !== error.message) {
      log(`Automatic arming is waiting: ${error.message}`, 'WARN');
      lastAutoArmFailure = error.message;
    }
  }
}

async function resolveAndLoadVideoScript(videoSource) {
  if (!videoSource) return;
  const generation = ++autoLoadGeneration;
  disarm('video changed or detected');
  clearLoadedScript(t('status.searchingScript'));
  setAutoMatchStatus(t('status.autoSearching'));

  try {
    const result = await window.desktopBridge.scripts.resolveVideo(videoSource);
    if (generation !== autoLoadGeneration || videoSource !== currentVideoKey) return;
    if (result.status === 'no-folder') {
      setAutoMatchStatus(t('status.noFolder'), 'warn');
      setBadge(ui.scriptBadge, t('status.folderRequired'), 'warn');
      return;
    }
    if (result.status === 'no-video-name') {
      setAutoMatchStatus(t('status.noVideoName'), 'bad');
      setBadge(ui.scriptBadge, t('status.videoNameMissing'), 'bad');
      return;
    }
    if (result.status === 'none') {
      setAutoMatchStatus(t('status.noScriptFor', { name: result.fileName }), 'warn');
      setBadge(ui.scriptBadge, t('status.noMatch'), 'warn');
      log(`No funscript matches the video: ${result.fileName}.`, 'WARN');
      return;
    }
    if (result.status === 'ambiguous') {
      const names = result.matches.map((item) => item.relativePath).join(' | ');
      setAutoMatchStatus(t('status.ambiguousCount', { count: result.matches.length }), 'bad');
      setBadge(ui.scriptBadge, t('status.ambiguous'), 'bad');
      log(`Several funscripts match ${result.fileName}: ${names}`, 'ERR');
      return;
    }

    const parsed = parseFunscript(result.content);
    if (generation !== autoLoadGeneration || videoSource !== currentVideoKey) return;
    displayLoadedScript(parsed, result.match.relativePath, matchModeLabel(result.priority));
    loadedVideoKey = videoSource;
    setAutoMatchStatus(t('status.autoLoaded', { name: result.match.relativePath }), 'good');
    log(`Funscript loaded automatically: ${result.match.relativePath}, ${parsed.actions.length} actions, ${parsed.simpleActions.length} simplified.`);
    await tryAutomaticArm('matching script loaded');
  } catch (error) {
    if (generation !== autoLoadGeneration) return;
    clearLoadedScript('Automatic load error');
    setAutoMatchStatus(t('status.error', { message: error.message }), 'bad');
    log(`Automatic loading failed: ${error.message}`, 'ERR');
  }
}

function canArm() {
  if (manualStopLatched) throw new Error('Manual stop is active.');
  if (!ossm.connected) throw new Error('OSSM is not connected.');
  if (!parsedScript) throw new Error('No funscript loaded.');
  if (!clock.timestamp) throw new Error(`No timestamp received from ${playerName()}.`);
  if (!clock.isReady()) throw new Error(`Validating the new ${playerName()} session.`);
  if (clock.ageMs() > STALE_TIMESTAMP_MS) throw new Error(`${playerName()} timestamps are out of date.`);
  if (Math.abs(clock.speed() - 1) > 0.001) throw new Error('This version only supports playback at 1.000×.');
}

function arm() {
  if (armed) return;
  canArm();
  armed = true;
  scheduler.seekTo(clock.nowAt());
  updateGlobalState();
  log('Streaming armed. Commands now follow the video player.', 'WARN');
  if (clock.isPlaying()) streamPark.onPlay();
  else streamPark.onPause({ initial: true });
}

function updateSlider(name, value, transmit = true) {
  const input = ui[name];
  const rounded = Math.round(value);
  input.value = String(rounded);
  ui[`${name}Value`].textContent = name === 'buffer' || name === 'offset' ? `${rounded} ms` : String(rounded);
  if (!transmit || !ossm.connected) return;
  if (name === 'offset') return;
  const transmitted = name === 'buffer' ? rounded / 2 : rounded;
  ossm.setParameter(name, transmitted).catch((error) => log(error.message, 'ERR'));
}

function updateDepthRangeUi(transmit = false, changed = '') {
  let min = clamp(Math.round(Number(ui.minDepth.value) || 0), 0, 100);
  let max = clamp(Math.round(Number(ui.maxDepth.value) || 0), 0, 100);
  if (min > max) {
    if (changed === 'minDepth') max = min;
    else min = max;
  }
  ui.minDepth.value = String(min);
  ui.maxDepth.value = String(max);
  ui.minDepthValue.textContent = `${min}%`;
  ui.maxDepthValue.textContent = `${max}%`;
  const range = currentDepthRange();
  ui.effectiveRange.textContent = ossm.connected
    ? `${Math.round(range.actualMin)}% – ${Math.round(range.actualMax)}%`
    : `${min}% – ${max}%`;
  if (!transmit || !ossm.connected) return;
  sendDepthRange().catch((error) => log(error.message, 'ERR'));
}

for (const name of ['speed', 'sensation', 'buffer', 'offset']) {
  const remembered = Number(rememberedMotorSettings[name]);
  if (Number.isFinite(remembered)) ui[name].value = String(remembered);
  ui[name].addEventListener('input', () => updateSlider(name, Number(ui[name].value), false));
  ui[name].addEventListener('change', () => {
    updateSlider(name, Number(ui[name].value), true);
    saveMotorSettings();
  });
  updateSlider(name, Number(ui[name].value), false);
}

if (hasRememberedDepthRange()) {
  ui.maxDepth.value = String(rememberedMotorSettings.maxDepth);
  ui.minDepth.value = String(rememberedMotorSettings.minDepth);
}
updateDepthRangeUi(false);
for (const name of ['minDepth', 'maxDepth']) {
  ui[name].addEventListener('input', () => updateDepthRangeUi(false, name));
  ui[name].addEventListener('change', () => {
    updateDepthRangeUi(true, name);
    saveMotorSettings();
  });
}

ui.simpleMode.addEventListener('change', () => {
  savePlaybackSettings();
  disarm('Simplified mode changed');
  if (parsedScript) scheduler.seekTo(clock.nowAt(), 'Simplified changed');
  tryAutomaticArm('Simplified changed');
});
ui.reverseMode.addEventListener('change', () => {
  savePlaybackSettings();
  disarm('Reverse direction changed');
  tryAutomaticArm('Reverse changed');
});

ui.parkOnPause.addEventListener('change', () => {
  ui.reentrySpeed.disabled = !ui.parkOnPause.checked;
  streamPark.onPauseOptionChanged(ui.parkOnPause.checked);
  savePlaybackSettings();
  log(ui.parkOnPause.checked ? 'Park on pause with gentle re-entry enabled.' : 'Normal pause: holding position enabled.');
});
ui.reentrySpeed.addEventListener('input', () => {
  const value = clamp(Math.round(Number(ui.reentrySpeed.value) || 15), 10, 40);
  ui.reentrySpeed.value = String(value);
  ui.reentrySpeedValue.textContent = `${value} %/s`;
});
ui.reentrySpeed.addEventListener('change', () => {
  ui.reentrySpeed.dispatchEvent(new Event('input'));
  savePlaybackSettings();
});

ui.scriptFile.addEventListener('change', async () => {
  const file = ui.scriptFile.files?.[0];
  if (!file) return;
  try {
    disarm('manual funscript load');
    const parsed = parseFunscript(await file.text());
    displayLoadedScript(parsed, file.name, 'Manual');
    loadedVideoKey = '';
    setAutoMatchStatus(t('status.manualLoaded'));
    log(`Funscript loaded manually: ${file.name}, ${parsed.actions.length} actions, ${parsed.simpleActions.length} simplified.`);
  } catch (error) {
    clearLoadedScript('Invalid script');
    setBadge(ui.scriptBadge, t('status.invalidScript'), 'bad');
    log(`Funscript rejected: ${error.message}`, 'ERR');
  }
});

ui.chooseScriptFolder.addEventListener('click', async () => {
  try {
    const result = await window.desktopBridge.scripts.chooseFolder();
    if (result.canceled) return;
    updateLibrarySummary(result);
    setAutoMatchStatus(t('status.indexed', { count: result.count }), 'good');
    log(`Script folder selected: ${result.root} (${result.count} funscript(s)).`);
    if (currentVideoKey) await resolveAndLoadVideoScript(currentVideoKey);
  } catch (error) {
    setAutoMatchStatus(`Folder unavailable: ${error.message}`, 'bad');
    log(`Could not select the folder: ${error.message}`, 'ERR');
  }
});

ui.refreshScriptFolder.addEventListener('click', async () => {
  try {
    const result = await window.desktopBridge.scripts.refresh();
    updateLibrarySummary(result);
    setAutoMatchStatus(t('status.reindexed', { count: result.count }), 'good');
    log(`Script folder refreshed: ${result.count} funscript(s).`);
    if (currentVideoKey) await resolveAndLoadVideoScript(currentVideoKey);
  } catch (error) {
    setAutoMatchStatus(`Refresh failed: ${error.message}`, 'bad');
    log(`Could not refresh the script folder: ${error.message}`, 'ERR');
  }
});

function handleHereSphereVideoCleared(timestamp) {
  const hadVideo = Boolean(currentVideoKey);
  if (!hadVideo) {
    ui.videoPath.textContent = '—';
    ui.playerState.textContent = t('player.stopped');
    ui.playbackSpeed.textContent = '0.000×';
    return;
  }

  const previousVideo = currentVideoKey;
  const wasArmed = armed;
  armed = false;
  scheduler.stop();
  ossm.clearPendingStream('video closed');
  streamPark.onVideoStopped({ wasArmed });
  currentVideoKey = '';
  autoLoadGeneration += 1;
  clearLoadedScript(t('script.none'));
  clock.reset();
  lastTimestampRejection = '';
  ui.clockCorrection.textContent = '—';
  ui.videoPath.textContent = '—';
  ui.playerState.textContent = t('player.stopped');
  ui.playbackSpeed.textContent = '0.000×';
  updateGlobalState();
  flight.record('heresphere_video_cleared', { previousVideo, wasArmed, timestamp });
  log(`${playerName()}: video closed (${previousVideo}). Auto-park to the bottom ${wasArmed ? 'triggered' : 'not needed'}.`, 'WARN');
}

function invalidateHereSphereSession(reason = 'player unavailable') {
  if (hereSphereSessionInvalidated) return;
  hereSphereSessionInvalidated = true;
  disarm(reason);
  clock.reset();
  lastTimestampRejection = '';
  ui.clockCorrection.textContent = '—';
}

const PLAYER_NAMES = Object.freeze({ heresphere: 'HereSphere', potplayer: 'PotPlayer' });

function playerName() {
  return PLAYER_NAMES[playerSource];
}

// PotPlayer's clock is read locally with little jitter, but it may start late or be moved by small seeks,
// so smaller deviations are confirmed and corrected than over HereSphere's network stream.
const CLOCK_TUNING = Object.freeze({
  heresphere: { softDeadbandMs: clock.softDeadbandMs, seekConfirmMs: clock.seekConfirmMs, seekCoherenceMs: clock.seekCoherenceMs },
  potplayer: { softDeadbandMs: 30, seekConfirmMs: 200, seekCoherenceMs: 120 }
});

function updatePlayerUi() {
  ui.playerSource.value = playerSource;
  ui.playerTitle.textContent = playerName();
  ui.playerHelp.textContent = t(playerSource === 'potplayer' ? 'player.helpPotplayer' : 'player.helpHeresphere');
  ui.hsNetworkFields.hidden = playerSource !== 'heresphere';
  if (playerStatus?.messageKey) ui.hsBadge.textContent = t(playerStatus.messageKey);
}

async function selectPlayerSource(source, { persist = true } = {}) {
  const previous = playerSource;
  if (source !== previous) {
    disarm('video player changed');
    // Ignore the outcome of a connection attempt still pending on the previous player.
    hereSphereConnectGeneration += 1;
    hereSphereAutoConnectBusy = false;
  }
  const result = await window.desktopBridge.player.setSource(source);
  playerSource = result.source;
  if (playerSource !== previous) {
    hereSphereSessionInvalidated = true;
    hereSphereConnected = false;
    playerStatus = null;
    lastHereSphereConnectError = '';
    lastTimestampRejection = '';
    autoLoadGeneration += 1;
    currentVideoKey = '';
    clearLoadedScript(t('script.none'));
    clock.reset();
    ui.videoPath.textContent = '—';
    ui.playerState.textContent = '—';
    ui.clockCorrection.textContent = '—';
  }
  Object.assign(clock, CLOCK_TUNING[playerSource]);
  updatePlayerUi();
  if (persist) await window.desktopBridge.settings.set('playerSource', playerSource);
}

async function autoConnectHereSphere(reason = 'startup', { force = false } = {}) {
  if ((manualHereSphereDisconnect && !force) || hereSphereAutoConnectBusy) return;
  const generation = ++hereSphereConnectGeneration;
  hereSphereAutoConnectBusy = true;
  if (force) manualHereSphereDisconnect = false;
  setBadge(ui.hsBadge, t('hs.searching'), 'warn');
  ui.hsHost.value = t('hs.searching');
  try {
    const preferredHost = playerSource === 'heresphere' ? localStorage.getItem(HERESPHERE_HOST_STORAGE_KEY) || '' : '';
    const result = await window.desktopBridge.hereSphere.autoConnect({ preferredHost, force });
    if (generation !== hereSphereConnectGeneration) return;
    lastHereSphereConnectError = '';
    if (!result.host) {
      log(`Now following ${playerName()} (${reason}).`);
      return;
    }
    ui.hsHost.value = result.host;
    localStorage.setItem(HERESPHERE_HOST_STORAGE_KEY, result.host);
    log(`HereSphere session opened to ${result.host}:${result.port} (${reason}).`);
  } catch (error) {
    if (generation !== hereSphereConnectGeneration) return;
    ui.hsHost.value = localStorage.getItem(HERESPHERE_HOST_STORAGE_KEY) || 'Not detected';
    if (lastHereSphereConnectError !== error.message) {
      log(`${playerName()} search: ${error.message}`, 'WARN');
      lastHereSphereConnectError = error.message;
    }
  } finally {
    if (generation === hereSphereConnectGeneration) hereSphereAutoConnectBusy = false;
  }
}

ui.playerSource.addEventListener('change', async () => {
  try {
    await selectPlayerSource(ui.playerSource.value);
    manualHereSphereDisconnect = false;
    await autoConnectHereSphere('player changed');
  } catch (error) {
    updatePlayerUi();
    log(`Could not change player: ${error.message}`, 'ERR');
  }
});

ui.hsConnect.addEventListener('click', () => {
  autoConnectHereSphere('user request', { force: true });
});
ui.hsDisconnect.addEventListener('click', () => {
  manualHereSphereDisconnect = true;
  invalidateHereSphereSession('player disconnection requested');
  window.desktopBridge.hereSphere.disconnect();
});

window.desktopBridge.hereSphere.onStatus((status) => {
  const waitingStates = ['connecting', 'discovering', 'awaiting-data', 'reconnecting'];
  const tone = status.state === 'connected' ? 'good' : waitingStates.includes(status.state) ? 'warn' : status.state === 'error' ? 'bad' : 'neutral';
  playerStatus = status;
  setBadge(ui.hsBadge, status.messageKey ? t(status.messageKey) : status.message || status.state, tone);
  if (status.host) {
    ui.hsHost.value = status.host;
    if (status.state === 'connected') localStorage.setItem(HERESPHERE_HOST_STORAGE_KEY, status.host);
  }

  hereSphereConnected = status.state === 'connected';
  if (hereSphereConnected) {
    hereSphereSessionInvalidated = false;
    lastHereSphereConnectError = '';
    return;
  }

  if (status.state !== 'error') invalidateHereSphereSession(`${playerName()} unavailable`);
});
window.desktopBridge.hereSphere.onLog((message) => log(message));
window.desktopBridge.hereSphere.onTimestamp((timestamp) => {
  const key = videoKey(timestamp);
  const previousVideoKey = currentVideoKey;
  flight.record('heresphere_timestamp', {
    videoKey: key,
    currentTime: Number(timestamp?.currentTime),
    duration: Number(timestamp?.duration),
    playerState: Number(timestamp?.playerState),
    playbackSpeed: Number(timestamp?.playbackSpeed),
    resource: timestamp?.resource || null,
    path: timestamp?.path || null,
    identifier: timestamp?.identifier || null,
    keys: Object.keys(timestamp || {})
  });

  if (isHereSphereVideoCleared(timestamp)) {
    handleHereSphereVideoCleared(timestamp);
    return;
  }

  const update = clock.update(timestamp, key);
  flight.record('clock_update', {
    videoKey: key,
    update,
    estimatedSeconds: Number(clock.nowAt().toFixed(6)),
    ageMs: Number(clock.ageMs().toFixed(3)),
    playing: clock.isPlaying(),
    ready: clock.isReady(),
    speed: clock.speed()
  });

  if (!update.accepted) {
    if (update.seekCandidate && parsedScript) scheduler.suspendForClockCandidate();
    const rejection = update.invalid ? `invalid: ${update.reason}` : 'jump awaiting confirmation';
    if (lastTimestampRejection !== rejection) {
      log(`${playerName()} timestamp quarantined (${rejection}).`, 'WARN');
      lastTimestampRejection = rejection;
    }
    return;
  }

  lastTimestampRejection = '';
  ui.clockCorrection.textContent = `${update.correctionMs >= 0 ? '+' : ''}${update.correctionMs.toFixed(1)} ms`;

  if (key && key !== previousVideoKey) {
    if (previousVideoKey) log(`New video detected: ${key}`, 'WARN');
    currentVideoKey = key;
    resolveAndLoadVideoScript(key);
  }

  if (update.speedChanged && Math.abs(clock.speed() - 1) > 0.001) {
    disarm('playback speed is not 1×');
    log(`${playerName()} speed ${clock.speed()}× is not supported.`, 'WARN');
  }

  if (update.seekDetected && parsedScript) scheduler.settleAfterSeek(clock.nowAt());
  else if (update.candidateRejected && parsedScript) scheduler.resumeAfterClockCandidate();

  if (update.stateChanged) {
    if (clock.isPlaying()) {
      streamPark.onPlay();
      log(`${playerName()}: playing.`);
    } else {
      streamPark.onPause();
      log(`${playerName()}: paused.`);
    }
  }

  ui.videoPath.textContent = timestamp.displayPath || key || '—';
  ui.playerState.textContent = clock.isPlaying() ? t('player.playing') : t('player.paused', { state: timestamp.playerState });
  ui.playbackSpeed.textContent = `${clock.speed().toFixed(3)}×`;
  if (!armed && parsedScript && loadedVideoKey === currentVideoKey) {
    tryAutomaticArm(update.becameReady ? 'player session validated' : 'player timestamp received');
  }
});

ui.ossmConnect.addEventListener('click', async () => {
  try {
    setBadge(ui.ossmBadge, t('ossm.connecting'), 'warn');
    await ossm.connect();
    await tryAutomaticArm('OSSM connected');
  } catch (error) {
    setBadge(ui.ossmBadge, t('ossm.connectionFailed'), 'bad');
    log(`OSSM connection failed: ${error.message}`, 'ERR');
  }
});
ui.ossmDisconnect.addEventListener('click', () => ossm.disconnect());
ui.testMode.addEventListener('change', () => setTestMode(ui.testMode.checked));
ui.testPosition.addEventListener('input', () => { ui.testPositionValue.textContent = ui.testPosition.value; });
ui.testPosition.addEventListener('change', sendTestPosition);
ui.testDuration.addEventListener('input', () => { ui.testDurationValue.textContent = `${ui.testDuration.value} ms`; });
for (const name of ['speed', 'sensation']) ui[name].addEventListener('change', () => updateTestUi());
ui.disarmButton.addEventListener('click', () => {
  setTestMode(false);
  manualStopLatched = true;
  disarm('manual stop by user');
});
ui.resumeAutoButton.addEventListener('click', async () => {
  setTestMode(false);
  manualStopLatched = false;
  updateGlobalState();
  log('Automation resumed.');
  if (currentVideoKey && !parsedScript) await resolveAndLoadVideoScript(currentVideoKey);
  await tryAutomaticArm('resumed by user');
});
ui.clearLog.addEventListener('click', () => { ui.log.textContent = ''; });
ui.logsEnabled.addEventListener('change', async () => {
  ui.logsEnabled.disabled = true;
  try {
    await flight.flush();
    const status = await window.desktopBridge.flight.setEnabled(ui.logsEnabled.checked);
    applyDiagnosticLogStatus(status);
    log(status.enabled ? 'Diagnostic logs enabled.' : 'Diagnostic logs disabled.');
  } catch (error) {
    ui.logsEnabled.checked = !ui.logsEnabled.checked;
    log(`Could not change the log setting: ${error.message}`, 'ERR');
  } finally {
    ui.logsEnabled.disabled = false;
  }
});
ui.openLogFolder.addEventListener('click', async () => {
  try {
    await flight.flush();
    const info = await window.desktopBridge.flight.openFolder();
    applyDiagnosticLogStatus(info);
  } catch (error) {
    log(`Could not open the log folder: ${error.message}`, 'ERR');
  }
});
ui.purgeLogs.addEventListener('click', async () => {
  if (!window.confirm(t('log.purgeConfirm'))) return;
  try {
    await flight.flush();
    const status = await window.desktopBridge.flight.purge();
    applyDiagnosticLogStatus(status);
    log(t('log.purged'));
  } catch (error) {
    log(`Could not delete the logs: ${error.message}`, 'ERR');
  }
});

window.desktopBridge.bluetooth.onDeviceList((devices) => {
  ui.bluetoothDevices.replaceChildren();
  for (const device of devices) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = device.deviceName;
    button.addEventListener('click', () => {
      window.desktopBridge.bluetooth.selectDevice(device.deviceId);
      ui.bluetoothDialog.close();
    });
    ui.bluetoothDevices.appendChild(button);
  }
  if (!ui.bluetoothDialog.open) ui.bluetoothDialog.showModal();
});
ui.bluetoothCancel.addEventListener('click', () => window.desktopBridge.bluetooth.cancelSelection());

async function refreshSleepBlockerStatus() {
  try {
    const status = await window.desktopBridge.powerSave.status();
    ui.sleepBlocker.textContent = status.active ? t('sleep.active') : t('sleep.inactive');
    ui.sleepBlocker.className = status.active ? 'metric-good' : 'metric-bad';
  } catch {
    ui.sleepBlocker.textContent = '—';
  }
}

setInterval(() => {
  ui.videoTime.textContent = formatTime(clock.nowAt());
  const age = clock.ageMs();
  ui.timestampAge.textContent = Number.isFinite(age) ? `${Math.round(age)} ms` : '—';
  if (armed && clock.isPlaying() && age > STALE_TIMESTAMP_MS) disarm('no fresh player timestamp');
  if (armed && !clock.isPlaying()) scheduler.stop();
}, 100);
setInterval(refreshSleepBlockerStatus, 30000);
setInterval(() => refreshDiagnosticLogStatus().catch(() => {}), 30000);
setInterval(() => {
  const actions = scheduler.activeActions();
  flight.record('runtime_sample', {
    armed,
    manualStopLatched,
    hereSphereConnected,
    playing: clock.isPlaying(),
    videoSeconds: Number(clock.nowAt().toFixed(6)),
    timestampAgeMs: Number.isFinite(clock.ageMs()) ? Number(clock.ageMs().toFixed(3)) : null,
    clockErrorMs: Number(clock.lastErrorMs?.toFixed?.(3) ?? 0),
    clockCorrectionMs: Number(clock.lastCorrectionMs?.toFixed?.(3) ?? 0),
    videoKey: currentVideoKey,
    loadedVideoKey,
    scriptName: ui.scriptName.textContent,
    actionIndex: scheduler.currentIndex,
    actionCount: actions.length,
    segment: segmentSnapshot(actions, clock.nowAt() * 1000, ui.reverseMode.checked),
    lastSentPosition: scheduler.lastPosition,
    commandsSent: scheduler.commandsSent,
    skippedDue: scheduler.skippedDue,
    resyncs: scheduler.resyncs,
    parking: streamPark.active,
    pausedForPark: streamPark.paused,
    resumeRequested: streamPark.resumeRequested,
    ble: ossm.arbiter.metrics()
  });
}, 250);

window.addEventListener('beforeunload', () => {
  flight.record('renderer_beforeunload', { videoKey: currentVideoKey, actionIndex: scheduler.currentIndex });
  flight.flush();
  window.desktopBridge.flight.flush().catch(() => {});
  manualHereSphereDisconnect = true;
  disarm('application closing');
  window.desktopBridge.hereSphere.disconnect();
  if (ossm.connected) ossm.disconnect({ silent: true });
});

async function restoreScriptLibrary() {
  try {
    const restored = await window.desktopBridge.scripts.restoreFolder();
    if (restored.status === 'restored') {
      updateLibrarySummary(restored);
      setAutoMatchStatus(`${restored.count} funscript(s) indexed from the saved folder.`, 'good');
      log(`Script folder restored: ${restored.root} (${restored.count} funscript(s)).`);
      return;
    }
    if (restored.status === 'unavailable') {
      updateLibrarySummary({ root: restored.root, count: 0 });
      setAutoMatchStatus(`Saved folder unavailable: ${restored.error}`, 'bad');
      log(`Saved script folder is unavailable: ${restored.root} (${restored.error}).`, 'WARN');
      return;
    }
    const legacyRoot = localStorage.getItem(SCRIPT_FOLDER_STORAGE_KEY);
    if (legacyRoot) {
      const summary = await window.desktopBridge.scripts.setFolder(legacyRoot);
      updateLibrarySummary(summary);
      setAutoMatchStatus(`${summary.count} funscript(s) moved to the saved settings.`, 'good');
      log(`Previous script folder migrated: ${summary.root} (${summary.count} funscript(s)).`);
      return;
    }
    updateLibrarySummary({ root: '', count: 0 });
  } catch (error) {
    updateLibrarySummary({ root: '', count: 0 });
    setAutoMatchStatus(`Restore failed: ${error.message}`, 'bad');
    log(`Could not restore the script folder: ${error.message}`, 'WARN');
  }
}

async function initializeAboutDialog() {
  ui.aboutButton.addEventListener('click', async () => {
    try {
      const info = await window.desktopBridge.app.info();
      ui.aboutVersion.textContent = info?.version || '0.1.9';
    } catch {
      ui.aboutVersion.textContent = '0.1.9';
    }
    ui.aboutDialog.showModal();
  });
}

async function initializeLanguage() {
  let saved = '';
  try {
    saved = String(await window.desktopBridge.settings.get('language', '') || '');
  } catch {}
  const supported = ['fr', 'en', 'es', 'pt-BR'];
  const browserLanguage = String(navigator.language || '').toLowerCase();
  const detected = browserLanguage.startsWith('pt') ? 'pt-BR'
    : browserLanguage.startsWith('es') ? 'es'
      : browserLanguage.startsWith('en') ? 'en'
        : 'fr';
  const initial = supported.includes(saved) ? saved : detected;
  setLanguage(initial);
  ui.languageSelect.value = initial;
  ui.languageSelect.addEventListener('change', async () => {
    const language = setLanguage(ui.languageSelect.value);
    await window.desktopBridge.settings.set('language', language);
    updateGlobalState();
    updatePlayerUi();
    updateTestUi();
    refreshSleepBlockerStatus();
    refreshDiagnosticLogStatus().catch(() => {});
  });
  for (const button of document.querySelectorAll('[data-language-choice]')) {
    button.addEventListener('click', async () => {
      const language = setLanguage(button.dataset.languageChoice);
      ui.languageSelect.value = language;
      await window.desktopBridge.settings.set('language', language);
      ui.languageDialog.close();
      updateGlobalState();
      updatePlayerUi();
      updateTestUi();
    });
  }
  if (!saved) ui.languageDialog.showModal();
}

await initializeLanguage();
await initializeAboutDialog();
updateTestUi();
ui.hsPort.value = String(DEFAULT_HERESPHERE_PORT);
updateGlobalState();
await refreshSleepBlockerStatus();
try {
  const flightInfo = await refreshDiagnosticLogStatus();
  flight.record('renderer_ready', { flightInfo, userAgent: navigator.userAgent });
} catch (error) {
  ui.flightLogPath.textContent = t('log.none');
  log(`Diagnostic recorder unavailable: ${error.message}`, 'ERR');
}
try {
  await selectPlayerSource(await window.desktopBridge.settings.get('playerSource', 'heresphere'), { persist: false });
} catch (error) {
  log(`Could not select the player: ${error.message}`, 'ERR');
}
restoreScriptLibrary().finally(() => autoConnectHereSphere('application startup'));
log(t('app.ready'));
