'use strict';

const { HereSphereClient } = require('./heresphere-client');

const DEFAULT_DIRECT_DELAYS_MS = Object.freeze([1000, 2000, 3000, 5000]);
const DEFAULT_DISCOVERY_AFTER_MS = 30000;
const DEFAULT_DISCOVERY_RETRY_MS = 15000;
const DEFAULT_GHOST_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_GHOST_CHECK_MS = 10000;

class HereSphereSessionManager {
  constructor({
    discover,
    port,
    onStatus,
    onTimestamp,
    onLog,
    createClient = (callbacks) => new HereSphereClient(callbacks),
    directDelaysMs = DEFAULT_DIRECT_DELAYS_MS,
    discoveryAfterMs = DEFAULT_DISCOVERY_AFTER_MS,
    discoveryRetryMs = DEFAULT_DISCOVERY_RETRY_MS,
    ghostTimeoutMs = DEFAULT_GHOST_TIMEOUT_MS,
    ghostCheckMs = DEFAULT_GHOST_CHECK_MS,
    now = () => Date.now()
  }) {
    if (typeof discover !== 'function') throw new Error('HereSphere discovery function is missing.');
    this.discover = discover;
    this.port = port;
    this.onStatus = onStatus;
    this.onTimestamp = onTimestamp;
    this.onLog = onLog;
    this.createClient = createClient;
    this.directDelaysMs = [...directDelaysMs];
    this.discoveryAfterMs = discoveryAfterMs;
    this.discoveryRetryMs = discoveryRetryMs;
    this.ghostTimeoutMs = ghostTimeoutMs;
    this.now = now;

    this.client = null;
    this.desired = false;
    this.preferredHost = '';
    this.lastHost = '';
    this.lastTimestampAt = 0;
    this.lossStartedAt = 0;
    this.directAttemptIndex = 0;
    this.reconnectTimer = null;
    this.operationGeneration = 0;
    this.attemptBusy = false;

    this.ghostTimer = setInterval(() => this.checkGhostSession(), ghostCheckMs);
    this.ghostTimer.unref?.();
  }

  emitStatus(status) {
    this.onStatus?.(status);
  }

  clearReconnectTimer() {
    if (!this.reconnectTimer) return;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }

  createManagedClient() {
    const client = this.createClient({
      onStatus: (status) => this.handleClientStatus(client, status),
      onTimestamp: (timestamp, metadata) => this.handleTimestamp(client, timestamp, metadata),
      onLog: (message) => this.onLog?.(message)
    });
    return client;
  }

  replaceClient(host, reason) {
    if (!this.desired) return null;
    const oldClient = this.client;
    this.client = null;
    oldClient?.disconnect({ emitStatus: false });

    const client = this.createManagedClient();
    this.client = client;
    this.lastHost = String(host || '').trim();
    this.onLog?.(`Opening a HereSphere session to ${this.lastHost}:${this.port} (${reason}).`);
    client.connect(this.lastHost, this.port);
    return client;
  }

  handleClientStatus(client, status) {
    if (client !== this.client) return;
    if (status.state === 'connected') {
      this.clearReconnectTimer();
      this.lossStartedAt = 0;
      this.directAttemptIndex = 0;
      this.lastHost = status.host || this.lastHost;
      this.emitStatus(status);
      return;
    }

    if (status.state === 'disconnected') {
      this.client = null;
      this.lastTimestampAt = 0;
      this.emitStatus(status);
      if (this.desired) this.beginRecovery('TCP connection closed');
      return;
    }

    this.emitStatus(status);
  }

  handleTimestamp(client, timestamp, metadata) {
    if (client !== this.client || !this.desired) return;
    this.lastTimestampAt = this.now();
    this.lastHost = metadata?.host || this.lastHost;
    this.onTimestamp?.(timestamp, metadata);
  }

  beginRecovery(reason) {
    if (!this.desired) return;
    if (!this.lossStartedAt) this.lossStartedAt = this.now();
    this.onLog?.(`HereSphere session lost: ${reason}.`);
    this.emitStatus({
      state: 'reconnecting',
      message: 'HereSphere disconnected — reconnecting automatically',
      host: this.lastHost || this.preferredHost,
      port: this.port
    });
    this.scheduleRecovery();
  }

  scheduleRecovery({ immediate = false } = {}) {
    if (!this.desired || this.reconnectTimer) return;
    const elapsed = this.lossStartedAt ? this.now() - this.lossStartedAt : 0;
    const discoveryPhase = elapsed >= this.discoveryAfterMs;
    let delay = 0;
    if (!immediate) {
      if (discoveryPhase) delay = this.discoveryRetryMs;
      else delay = this.directDelaysMs[Math.min(this.directAttemptIndex, this.directDelaysMs.length - 1)] || 5000;
    }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.runRecoveryAttempt().catch((error) => {
        this.onLog?.(`HereSphere reconnection attempt failed: ${error.message}`);
        this.scheduleRecovery();
      });
    }, delay);
  }

  async runRecoveryAttempt() {
    if (!this.desired || this.attemptBusy) return;
    this.attemptBusy = true;
    try {
      const elapsed = this.lossStartedAt ? this.now() - this.lossStartedAt : 0;
      if (elapsed < this.discoveryAfterMs && (this.lastHost || this.preferredHost)) {
        const host = this.lastHost || this.preferredHost;
        this.directAttemptIndex += 1;
        this.replaceClient(host, 'direct reconnection');
        return;
      }

      this.emitStatus({ state: 'discovering', message: `Searching again for HereSphere on port ${this.port}…`, port: this.port });
      const result = await this.discover({ preferredHost: this.lastHost || this.preferredHost, port: this.port });
      if (!this.desired) return;
      if (!result) {
        this.emitStatus({
          state: 'reconnecting',
          message: 'HereSphere not found — searching again automatically',
          host: this.lastHost || this.preferredHost,
          port: this.port
        });
        this.scheduleRecovery();
        return;
      }
      this.replaceClient(result.host, `rediscovered ${result.source || ''}`.trim());
    } finally {
      this.attemptBusy = false;
    }
  }

  async start({ preferredHost = '', force = false } = {}) {
    this.desired = true;
    this.preferredHost = String(preferredHost || '').trim();
    const generation = ++this.operationGeneration;
    this.clearReconnectTimer();

    if (force) {
      this.onLog?.('HereSphere reconnection requested by the user.');
      this.client?.disconnect({ emitStatus: false });
      this.client = null;
      this.lastTimestampAt = 0;
      this.lossStartedAt = this.now();
      this.directAttemptIndex = 0;
      const directHost = this.lastHost || this.preferredHost;
      if (directHost) {
        this.replaceClient(directHost, 'direct manual reconnection');
        return { ok: true, host: directHost, port: this.port, source: 'manual-direct' };
      }
    }

    if (this.client && !force) {
      return { ok: true, host: this.lastHost, port: this.port, source: 'existing-session' };
    }

    this.emitStatus({ state: 'discovering', message: `Searching automatically on port ${this.port}…`, port: this.port });
    const result = await this.discover({ preferredHost: this.preferredHost || this.lastHost, port: this.port });
    if (generation !== this.operationGeneration || !this.desired) throw new Error('HereSphere search cancelled.');
    if (!result) {
      this.lossStartedAt = this.now();
      this.directAttemptIndex = 0;
      this.beginRecovery('no server detected');
      throw new Error(`No HereSphere server detected on port ${this.port}.`);
    }

    this.lastHost = result.host;
    this.lossStartedAt = 0;
    this.directAttemptIndex = 0;
    this.replaceClient(result.host, `detected ${result.source || ''}`.trim());
    return { ok: true, ...result };
  }

  forceReconnect({ preferredHost = '' } = {}) {
    return this.start({ preferredHost, force: true });
  }

  checkGhostSession() {
    if (!this.desired || !this.client || !this.lastTimestampAt) return;
    const silentFor = this.now() - this.lastTimestampAt;
    if (silentFor < this.ghostTimeoutMs) return;

    this.onLog?.(`HereSphere session silent for ${Math.round(silentFor / 1000)} s: forcing TCP cleanup.`);
    const client = this.client;
    this.client = null;
    client.disconnect({ emitStatus: false });
    this.lastTimestampAt = 0;
    this.lossStartedAt = this.now();
    this.directAttemptIndex = 0;
    this.emitStatus({
      state: 'reconnecting',
      message: 'HereSphere session inactive — reconnecting automatically',
      host: this.lastHost || this.preferredHost,
      port: this.port
    });
    this.scheduleRecovery({ immediate: true });
  }

  disconnect({ emitStatus = true } = {}) {
    this.desired = false;
    this.operationGeneration += 1;
    this.clearReconnectTimer();
    this.attemptBusy = false;
    this.lossStartedAt = 0;
    this.directAttemptIndex = 0;
    this.lastTimestampAt = 0;
    const client = this.client;
    this.client = null;
    client?.disconnect({ emitStatus: false });
    if (emitStatus) this.emitStatus({ state: 'disconnected', message: 'Disconnected', host: this.lastHost, port: this.port });
  }

  close() {
    this.disconnect({ emitStatus: false });
    if (this.ghostTimer) clearInterval(this.ghostTimer);
    this.ghostTimer = null;
  }
}

module.exports = {
  HereSphereSessionManager,
  DEFAULT_DIRECT_DELAYS_MS,
  DEFAULT_DISCOVERY_AFTER_MS,
  DEFAULT_DISCOVERY_RETRY_MS,
  DEFAULT_GHOST_TIMEOUT_MS
};
