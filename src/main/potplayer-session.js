'use strict';

const { spawn } = require('child_process');
const path = require('path');
const { pathToFileURL } = require('url');

const BRIDGE_SOURCE = path.join(__dirname, 'potplayer-bridge.cs');
const BRIDGE_COMMAND = 'Add-Type -LiteralPath $env:OSSM_POTPLAYER_BRIDGE -ReferencedAssemblies System.Windows.Forms; [PotPlayerBridge]::Run()';
const DEFAULT_RESTART_DELAY_MS = 3000;
// PotPlayer refreshes its position about every 500 ms; no refresh for this long means it is stalled.
const STALL_MS = 1500;
const PLAYING = 2;

function spawnBridge() {
  const env = { ...process.env, OSSM_POTPLAYER_BRIDGE: BRIDGE_SOURCE };
  // A PSModulePath inherited from PowerShell 7 prevents Windows PowerShell from loading Add-Type.
  for (const key of Object.keys(env)) if (key.toLowerCase() === 'psmodulepath') delete env[key];
  const executable = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return spawn(executable, ['-NoProfile', '-NonInteractive', '-Command', BRIDGE_COMMAND], {
    env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });
}

function mediaResource(filePath) {
  // A file URL keeps '#', '%' and '?' unambiguous for the funscript matcher.
  return /^([a-z]:[\\/]|\\\\)/i.test(filePath) ? pathToFileURL(filePath).href : filePath;
}

// PotPlayer does not expose its playback speed, so it is measured from successive position refreshes.
class PlaybackSpeedEstimator {
  constructor() {
    this.speed = 1;
    this.reset();
  }

  reset() {
    this.previous = null;
    this.slopes = [];
  }

  push(atMs, positionMs) {
    const previous = this.previous;
    this.previous = { atMs, positionMs };
    if (!previous || atMs - previous.atMs < 200) return this.speed;
    const slope = (positionMs - previous.positionMs) / (atMs - previous.atMs);
    this.slopes.push(slope);
    if (this.slopes.length > 5) this.slopes.shift();
    if (this.slopes.length < 5) return this.speed;
    // The median ignores an isolated seek.
    const median = [...this.slopes].sort((a, b) => a - b)[2];
    const tolerance = this.speed === 1 ? 0.08 : 0.05;
    if (Math.abs(median - 1) <= tolerance) this.speed = 1;
    else if (median > 0.1 && median < 13) this.speed = Math.round(median * 10) / 10;
    return this.speed;
  }
}

class PotPlayerSessionManager {
  constructor({ onStatus, onTimestamp, onLog, createBridge = spawnBridge, restartDelayMs = DEFAULT_RESTART_DELAY_MS }) {
    this.onStatus = onStatus;
    this.onTimestamp = onTimestamp;
    this.onLog = onLog;
    this.createBridge = createBridge;
    this.restartDelayMs = restartDelayMs;
    this.desired = false;
    this.bridge = null;
    this.restartTimer = null;
    this.estimator = new PlaybackSpeedEstimator();
    this.resetState();
  }

  resetState() {
    this.state = '';
    this.last = null;
    this.lastAdvanceAt = 0;
    this.stalled = false;
    this.estimator.reset();
  }

  setState(state, status) {
    if (this.state === state) return;
    this.state = state;
    this.onStatus?.(status);
  }

  async start({ force = false } = {}) {
    this.desired = true;
    if (force) this.stopBridge();
    if (!this.bridge) this.launch();
    return { ok: true, source: 'potplayer' };
  }

  launch() {
    clearTimeout(this.restartTimer);
    this.restartTimer = null;
    this.resetState();
    this.setState('discovering', { state: 'discovering', messageKey: 'pot.searching', message: 'PotPlayer…' });

    const bridge = this.createBridge();
    this.bridge = bridge;
    let pending = '';
    let errors = '';
    let unreadable = false;
    let finished = false;
    const finish = (reason) => {
      if (finished || this.bridge !== bridge) return;
      finished = true;
      this.bridge = null;
      if (!this.desired) return;
      this.onLog?.(`PotPlayer helper stopped: ${(errors.trim() || reason).slice(0, 500)}`);
      this.setState('bridge-error', { state: 'disconnected', messageKey: 'pot.bridgeError', message: 'PotPlayer' });
      this.restartTimer = setTimeout(() => this.launch(), this.restartDelayMs);
    };
    bridge.stdout.setEncoding('utf8');
    bridge.stdout.on('data', (chunk) => {
      if (this.bridge !== bridge) return;
      pending += chunk;
      const lines = pending.split('\n');
      pending = lines.pop();
      for (const line of lines) {
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          if (!unreadable) this.onLog?.(`Unreadable reply from the PotPlayer helper: ${line.slice(0, 200)}`);
          unreadable = true;
          continue;
        }
        this.handleMessage(message);
      }
    });
    bridge.stderr.setEncoding('utf8');
    bridge.stderr.on('data', (chunk) => { errors = (errors + chunk).slice(-2000); });
    bridge.on('error', (error) => finish(error.message));
    bridge.on('exit', (code) => finish(`code ${code}`));
  }

  handleMessage(message) {
    if (!this.desired || !message) return;
    if (message.type === 'none') {
      const wasConnected = this.state === 'connected';
      this.last = null;
      this.setState('none', {
        state: wasConnected ? 'reconnecting' : 'discovering',
        messageKey: 'pot.notRunning',
        message: 'PotPlayer'
      });
      return;
    }
    if (message.type === 'denied') {
      this.last = null;
      this.setState('denied', { state: 'disconnected', messageKey: 'pot.denied', message: 'PotPlayer' });
      return;
    }
    if (message.type === 'idle') {
      this.connected();
      this.last = null;
      this.estimator.reset();
      // Same shape as HereSphere's explicit "no video" message.
      this.onTimestamp?.({ resource: null, path: null, identifier: null, currentTime: 0, duration: 0, playerState: 1, playbackSpeed: 0 });
      return;
    }
    if (message.type === 'sample') this.handleSample(message);
    // 'busy': PotPlayer did not answer in time. Sending nothing lets the freshness guard stop motion.
  }

  connected() {
    this.setState('connected', { state: 'connected', messageKey: 'pot.connected', message: 'PotPlayer' });
  }

  handleSample(sample) {
    const { at, position, duration, state, path: filePath } = sample;
    if (![at, position, duration, state].every(Number.isFinite) || position < 0 || !filePath) return;
    this.connected();

    const last = this.last;
    const mediaChanged = !last || last.path !== filePath;
    const stateChanged = !last || last.state !== state;
    const moved = !last || last.position !== position;
    this.last = sample;
    if (mediaChanged || stateChanged || moved) {
      this.lastAdvanceAt = at;
      this.stalled = false;
    }

    if (state === PLAYING) {
      if (mediaChanged || stateChanged) this.estimator.reset();
      else if (moved) this.estimator.push(at, position);
      else if (at - this.lastAdvanceAt >= STALL_MS) this.stalled = true;
      // An unchanged position is an old value, not the current time: never forward it as fresh.
      if (!mediaChanged && !stateChanged && !moved && !this.stalled) return;
    }

    this.onTimestamp?.({
      resource: mediaResource(filePath),
      displayPath: filePath,
      currentTime: position / 1000,
      duration: duration / 1000,
      playerState: state === PLAYING && !this.stalled ? 0 : 1,
      playbackSpeed: this.estimator.speed
    });
  }

  stopBridge() {
    clearTimeout(this.restartTimer);
    this.restartTimer = null;
    const bridge = this.bridge;
    this.bridge = null;
    bridge?.kill();
  }

  disconnect({ emitStatus = true } = {}) {
    this.desired = false;
    this.stopBridge();
    this.resetState();
    if (emitStatus) this.onStatus?.({ state: 'disconnected', messageKey: 'ossm.disconnected', message: 'PotPlayer' });
  }

  close() {
    this.disconnect({ emitStatus: false });
  }
}

module.exports = { PotPlayerSessionManager, PlaybackSpeedEstimator, mediaResource };
