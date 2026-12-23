'use strict';

const net = require('net');

const MAX_FRAME_BYTES = 1024 * 1024;
const DEFAULT_CONNECT_TIMEOUT_MS = 5000;
const DEFAULT_FIRST_FRAME_TIMEOUT_MS = 5 * 60 * 1000;

function isJsonStart(byte) {
  return byte === 0x7b || byte === 0x5b; // { or [
}

function findJsonEnd(buffer, start) {
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let index = start; index < buffer.length; index += 1) {
    const byte = buffer[index];

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (byte === 0x5c) {
        escaped = true;
      } else if (byte === 0x22) {
        inString = false;
      }
      continue;
    }

    if (byte === 0x22) {
      inString = true;
      continue;
    }

    if (byte === 0x7b || byte === 0x5b) depth += 1;
    if (byte === 0x7d || byte === 0x5d) depth -= 1;
    if (depth === 0) return index + 1;
  }

  return -1;
}

function tryParseJson(buffer) {
  try {
    return JSON.parse(buffer.toString('utf8'));
  } catch {
    return null;
  }
}

function isUsableHereSphereTimestamp(timestamp) {
  if (!timestamp || typeof timestamp !== 'object' || Array.isArray(timestamp)) return false;
  if (timestamp.currentTime === null || timestamp.currentTime === ''
    || timestamp.playerState === null || timestamp.playerState === ''
    || timestamp.playbackSpeed === null || timestamp.playbackSpeed === '') return false;
  const currentTime = Number(timestamp.currentTime);
  const playerState = Number(timestamp.playerState);
  const playbackSpeed = Number(timestamp.playbackSpeed);
  if (!Number.isFinite(currentTime) || currentTime < 0 || !Number.isFinite(playerState) || !Number.isFinite(playbackSpeed)) return false;

  if (playbackSpeed > 0) return true;

  const duration = Number(timestamp.duration);
  const videoKey = String(timestamp.resource || timestamp.path || timestamp.identifier || '');
  const explicitNoVideoState = playerState !== 0
    && playbackSpeed === 0
    && Number.isFinite(duration)
    && duration <= 0
    && !videoKey;
  return explicitNoVideoState;
}

class HereSphereFrameParser {
  constructor() {
    this.buffer = Buffer.alloc(0);
  }

  reset() {
    this.buffer = Buffer.alloc(0);
  }

  push(chunk) {
    if (!Buffer.isBuffer(chunk)) chunk = Buffer.from(chunk);
    this.buffer = Buffer.concat([this.buffer, chunk]);

    const messages = [];
    let guard = 0;

    while (this.buffer.length > 0 && guard < 1000) {
      guard += 1;
      const parsed = this.extractOne();
      if (!parsed) break;
      messages.push(parsed);
    }

    if (this.buffer.length > MAX_FRAME_BYTES) {
      this.buffer = Buffer.alloc(0);
      throw new Error('Unreadable HereSphere stream: buffer larger than 1 MiB.');
    }

    return messages;
  }

  extractOne() {
    if (this.buffer.length === 0) return null;

    // Compatibilité avec un flux JSON sans préfixe.
    if (isJsonStart(this.buffer[0])) {
      const end = findJsonEnd(this.buffer, 0);
      if (end < 0) return null;
      const payload = this.buffer.subarray(0, end);
      const value = tryParseJson(payload);
      if (value === null) {
        this.buffer = this.buffer.subarray(1);
        return null;
      }
      this.buffer = this.buffer.subarray(end);
      return value;
    }

    if (this.buffer.length < 5) return null;

    // HereSphere est observé avec un en-tête de quatre octets avant le JSON.
    // Les deux endiannesses sont acceptées pour ne pas dépendre d'une hypothèse non documentée.
    const lengths = [this.buffer.readUInt32LE(0), this.buffer.readUInt32BE(0)]
      .filter((value, index, array) => value > 0 && value <= MAX_FRAME_BYTES && array.indexOf(value) === index);

    for (const length of lengths) {
      if (this.buffer.length < 4 + length) continue;
      const payload = this.buffer.subarray(4, 4 + length);
      if (!isJsonStart(payload[0])) continue;
      const value = tryParseJson(payload);
      if (value === null) continue;
      this.buffer = this.buffer.subarray(4 + length);
      return value;
    }

    // Repli compatible avec l'implémentation ABHS : ignorer quatre octets,
    // puis extraire un objet JSON complet. Cela gère aussi la fragmentation TCP.
    const jsonStart = this.buffer.indexOf(0x7b, 1);
    const arrayStart = this.buffer.indexOf(0x5b, 1);
    let start = -1;
    if (jsonStart >= 0 && arrayStart >= 0) start = Math.min(jsonStart, arrayStart);
    else start = Math.max(jsonStart, arrayStart);

    if (start >= 0 && start <= 8) {
      const end = findJsonEnd(this.buffer, start);
      if (end < 0) return null;
      const payload = this.buffer.subarray(start, end);
      const value = tryParseJson(payload);
      if (value !== null) {
        this.buffer = this.buffer.subarray(end);
        return value;
      }
    }

    // Attendre davantage de données si un préfixe de longueur plausible annonce une trame incomplète.
    if (lengths.some((length) => this.buffer.length < 4 + length)) return null;

    // Octet parasite : avancer d'un octet pour retrouver la prochaine trame.
    this.buffer = this.buffer.subarray(1);
    return null;
  }
}

class HereSphereClient {
  constructor({
    onStatus,
    onTimestamp,
    onLog,
    connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
    firstFrameTimeoutMs = DEFAULT_FIRST_FRAME_TIMEOUT_MS
  }) {
    this.onStatus = onStatus;
    this.onTimestamp = onTimestamp;
    this.onLog = onLog;
    this.connectTimeoutMs = connectTimeoutMs;
    this.firstFrameTimeoutMs = firstFrameTimeoutMs;
    this.socket = null;
    this.host = '';
    this.port = 0;
    this.parser = new HereSphereFrameParser();
    this.sessionId = 0;
    this.firstFrameTimer = null;
    this.firstFrameReceived = false;
  }

  clearFirstFrameTimer() {
    if (!this.firstFrameTimer) return;
    clearTimeout(this.firstFrameTimer);
    this.firstFrameTimer = null;
  }

  isCurrent(socket, sessionId) {
    return this.socket === socket && this.sessionId === sessionId;
  }

  connect(host, port) {
    this.disconnect({ emitStatus: false });
    this.host = host;
    this.port = port;
    this.parser.reset();
    this.firstFrameReceived = false;

    const sessionId = ++this.sessionId;
    const socket = new net.Socket();
    this.socket = socket;
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 2000);
    socket.setTimeout(this.connectTimeoutMs);

    this.onStatus?.({ state: 'connecting', message: `Connecting to ${host}:${port}`, host, port, sessionId });

    socket.on('connect', () => {
      if (!this.isCurrent(socket, sessionId)) return;
      socket.setTimeout(0);
      this.onLog?.(`HereSphere TCP connected to ${host}:${port}; waiting for a valid timestamp.`);
      this.onStatus?.({ state: 'awaiting-data', message: `Connected to ${host}:${port} — waiting for timestamps`, host, port, sessionId });
      this.clearFirstFrameTimer();
      this.firstFrameTimer = setTimeout(() => {
        if (!this.isCurrent(socket, sessionId) || this.firstFrameReceived) return;
        this.onLog?.(`HereSphere connected to ${host}:${port}, but no valid timestamp arrived in time.`);
        socket.destroy(new Error('No valid HereSphere timestamp received.'));
      }, this.firstFrameTimeoutMs);
    });

    socket.on('data', (chunk) => {
      if (!this.isCurrent(socket, sessionId)) return;
      try {
        for (const timestamp of this.parser.push(chunk)) {
          if (!isUsableHereSphereTimestamp(timestamp)) {
            this.onLog?.('HereSphere frame rejected: incomplete or invalid timestamp.');
            continue;
          }
          if (!this.firstFrameReceived) {
            this.firstFrameReceived = true;
            this.clearFirstFrameTimer();
            this.onLog?.(`HereSphere session validated at ${host}:${port}.`);
            this.onStatus?.({ state: 'connected', message: `Connected to ${host}:${port}`, host, port, sessionId });
          }
          this.onTimestamp?.(timestamp, { host, port, sessionId });
        }
      } catch (error) {
        this.onLog?.(`HereSphere frame error: ${error.message}`);
        this.onStatus?.({ state: 'error', message: error.message, host, port, sessionId });
        socket.destroy(error);
      }
    });

    socket.on('timeout', () => {
      if (!this.isCurrent(socket, sessionId)) return;
      this.onLog?.(`HereSphere connection to ${host}:${port} timed out.`);
      socket.destroy(new Error('HereSphere connection timed out.'));
    });

    socket.on('error', (error) => {
      if (!this.isCurrent(socket, sessionId)) return;
      this.onLog?.(`HereSphere TCP error: ${error.code || error.message}`);
      this.onStatus?.({ state: 'error', message: error.code || error.message, host, port, sessionId });
    });

    socket.on('end', () => {
      if (!this.isCurrent(socket, sessionId)) return;
      this.onLog?.('HereSphere ended the stream.');
    });

    socket.on('close', () => {
      if (!this.isCurrent(socket, sessionId)) return;
      this.clearFirstFrameTimer();
      this.socket = null;
      this.parser.reset();
      this.onLog?.('HereSphere connection closed.');
      this.onStatus?.({ state: 'disconnected', message: 'Disconnected', host, port, sessionId });
    });

    socket.connect(port, host);
    return { host, port, sessionId };
  }

  disconnect({ emitStatus = true, message = 'Disconnected' } = {}) {
    this.clearFirstFrameTimer();
    const socket = this.socket;
    this.socket = null;
    this.sessionId += 1;
    this.firstFrameReceived = false;
    this.parser.reset();
    if (socket) {
      socket.removeAllListeners();
      socket.destroy();
    }
    if (emitStatus) this.onStatus?.({ state: 'disconnected', message, host: this.host, port: this.port });
  }
}

module.exports = {
  HereSphereClient,
  HereSphereFrameParser,
  findJsonEnd,
  isUsableHereSphereTimestamp
};
