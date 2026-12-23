'use strict';

const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const { HereSphereFrameParser, isUsableHereSphereTimestamp } = require('../src/main/heresphere-client');
const { HereSphereSessionManager, DEFAULT_GHOST_TIMEOUT_MS } = require('../src/main/heresphere-session');
const { PotPlayerSessionManager, PlaybackSpeedEstimator, mediaResource } = require('../src/main/potplayer-session');
const { DEFAULT_HERESPHERE_PORT, isPrivateIpv4 } = require('../src/main/heresphere-discovery');
const { resolveFunscript, videoNamesFromSource } = require('../src/main/script-library');
const { SettingsStore } = require('../src/main/settings-store');
const { DiagnosticLogManager } = require('../src/main/flight-recorder');

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function testFrameParser() {
  const parser = new HereSphereFrameParser();
  const payload1 = Buffer.from(JSON.stringify({ currentTime: 1.25, playerState: 0, playbackSpeed: 1 }));
  const frame1 = Buffer.alloc(4 + payload1.length);
  frame1.writeUInt32LE(payload1.length, 0);
  payload1.copy(frame1, 4);
  assert(parser.push(frame1.subarray(0, 7)).length === 0, 'The parser must not emit a partial frame.');
  const decoded1 = parser.push(frame1.subarray(7));
  assert(decoded1.length === 1 && decoded1[0].currentTime === 1.25, 'Fragmented little-endian decoding is incorrect.');

  const payload2 = Buffer.from(JSON.stringify({ currentTime: 2.5, playerState: 1, playbackSpeed: 1 }));
  const frame2 = Buffer.concat([Buffer.from([0, 0, 0, 0]), payload2]);
  const decoded2 = parser.push(frame2);
  assert(decoded2.length === 1 && decoded2[0].playerState === 1, 'ABHS fallback decoding is incorrect.');
  assert(isUsableHereSphereTimestamp(decoded1[0]), 'A complete timestamp must be accepted.');
  assert(isUsableHereSphereTimestamp({ currentTime: 0, duration: 0, playerState: 1, playbackSpeed: 0, resource: null, path: null, identifier: null }), 'The explicit HereSphere no-video message must reach the renderer.');
  assert(!isUsableHereSphereTimestamp({ currentTime: 4, duration: 100, playerState: 1, playbackSpeed: 0, resource: 'file:///video.mp4' }), 'A zero speed with a loaded video must remain invalid.');
  assert(!isUsableHereSphereTimestamp({ currentTime: null, playerState: 0, playbackSpeed: 1 }), 'An invalid currentTime must be rejected.');
}

function testScriptMatching() {
  const names = videoNamesFromSource('file:///C:/Videos/Mon%20Film.mp4?token=abc');
  assert(names.fileName === 'Mon Film.mp4' && names.stem === 'Mon Film', 'Video name extraction is incorrect.');

  const entries = [
    { relativePath: 'Mon Film.funscript', name: 'Mon Film.funscript', stemLower: 'mon film' },
    { relativePath: 'Mon Film.mp4.funscript', name: 'Mon Film.mp4.funscript', stemLower: 'mon film.mp4' }
  ];
  const exact = resolveFunscript(entries, 'C:\\Videos\\Mon Film.mp4');
  assert(exact.status === 'match' && exact.match.relativePath === 'Mon Film.mp4.funscript' && exact.priority === 'video-filename', 'Full file name priority is incorrect.');

  const fallback = resolveFunscript(entries.slice(0, 1), 'C:\\Videos\\Mon Film.mp4');
  assert(fallback.status === 'match' && fallback.match.relativePath === 'Mon Film.funscript' && fallback.priority === 'video-stem', 'Matching without the extension is incorrect.');

  const ambiguous = resolveFunscript([
    { relativePath: 'A/Mon Film.funscript', name: 'Mon Film.funscript', stemLower: 'mon film' },
    { relativePath: 'B/Mon Film.funscript', name: 'Mon Film.funscript', stemLower: 'mon film' }
  ], 'Mon Film.mp4');
  assert(ambiguous.status === 'ambiguous' && ambiguous.matches.length === 2, 'Ambiguous match detection is incorrect.');
}

async function testPersistentSettings() {
  const temporaryDirectory = await fsp.mkdtemp(path.join(os.tmpdir(), 'ossm-hs-settings-'));
  try {
    const settingsPath = path.join(temporaryDirectory, 'settings.json');
    const store = new SettingsStore(settingsPath);
    await store.set('scriptLibraryRoot', 'C:\\Funscripts');
    await store.set('language', 'fr');
    const secondStore = new SettingsStore(settingsPath);
    assert(await secondStore.get('scriptLibraryRoot') === 'C:\\Funscripts', 'The script folder is not saved correctly.');
    assert(await secondStore.get('language') === 'fr', 'The language is not saved correctly.');
  } finally {
    await fsp.rm(temporaryDirectory, { recursive: true, force: true });
  }
}


async function testFlightRecorder() {
  const temporaryDirectory = await fsp.mkdtemp(path.join(os.tmpdir(), 'ossm-hs-flight-'));
  try {
    const recorder = new DiagnosticLogManager(temporaryDirectory, {
      enabled: false,
      appVersion: '0.1.7-test',
      partLimitBytes: 1200,
      totalLimitBytes: 5000,
      criticalLimitBytes: 1000
    });
    await recorder.readyPromise;
    await recorder.appendBatch([{ type: 'runtime_sample', value: 42 }]);
    let status = await recorder.status();
    assert(status.enabled === false && status.filePath === '', 'Detailed logs must be disabled by default.');

    await recorder.appendBatch([{ type: 'ui_log', level: 'ERR', message: 'test critical' }]);
    assert((await fsp.readFile(status.criticalFilePath, 'utf8')).includes('test critical'), 'The minimal critical log is missing.');

    status = await recorder.setEnabled(true);
    assert(status.enabled && status.filePath, 'Enabling detailed logs failed.');
    await recorder.appendBatch(Array.from({ length: 40 }, (_, index) => ({ type: 'test_event', index, payload: 'x'.repeat(80) })));
    await recorder.flush();
    status = await recorder.status();
    assert(status.part >= 2, 'Detailed log file rotation was not triggered.');
    assert(status.totalBytes <= 6500, 'The total log size limit is not respected.');

    status = await recorder.setEnabled(false);
    assert(!status.enabled && status.filePath === '', 'Disabling detailed logs failed.');
    status = await recorder.purge();
    assert(status.totalBytes === 0, 'Purging the logs failed.');
    await recorder.close();
  } finally {
    await fsp.rm(temporaryDirectory, { recursive: true, force: true });
  }
}

async function testHereSphereSessionManager() {
  const clients = [];
  const statuses = [];
  let nowMs = 1000;

  class FakeClient {
    constructor(callbacks) {
      this.callbacks = callbacks;
      this.disconnected = false;
      clients.push(this);
    }

    connect(host, port) {
      this.host = host;
      this.port = port;
      this.callbacks.onStatus({ state: 'connecting', host, port });
    }

    disconnect() {
      this.disconnected = true;
    }

    status(state) {
      this.callbacks.onStatus({ state, host: this.host, port: this.port });
    }

    timestamp(value) {
      this.callbacks.onTimestamp(value, { host: this.host, port: this.port, sessionId: clients.indexOf(this) + 1 });
    }
  }

  const manager = new HereSphereSessionManager({
    discover: async () => ({ host: '127.0.0.1', port: 23554, source: 'test' }),
    port: 23554,
    onStatus: (status) => statuses.push(status.state),
    onTimestamp: () => {},
    onLog: () => {},
    createClient: (callbacks) => new FakeClient(callbacks),
    directDelaysMs: [5],
    discoveryAfterMs: 1000,
    discoveryRetryMs: 5,
    ghostTimeoutMs: 50,
    ghostCheckMs: 60000,
    now: () => nowMs
  });

  await manager.start({ preferredHost: '127.0.0.1' });
  assert(clients.length === 1 && clients[0].host === '127.0.0.1', 'The initial HereSphere session was not created.');
  clients[0].status('connected');
  clients[0].timestamp({ currentTime: 1, playerState: 0, playbackSpeed: 1 });
  clients[0].status('disconnected');
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert(clients.length >= 2 && clients[1].host === '127.0.0.1', 'Direct reconnection to the last address failed.');
  assert(statuses.includes('reconnecting'), 'The automatic reconnection state was not emitted.');

  clients[1].status('connected');
  clients[1].timestamp({ currentTime: 2, playerState: 0, playbackSpeed: 1 });
  nowMs += 60;
  manager.checkGhostSession();
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert(clients[1].disconnected, 'The ghost socket must be cleaned up after the configured delay.');

  const countBeforeStop = clients.length;
  manager.disconnect();
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert(clients.length === countBeforeStop, 'A manual disconnection must not restart the search.');
  manager.close();
  assert(DEFAULT_GHOST_TIMEOUT_MS === 5 * 60 * 1000, 'The ghost socket delay must stay at five minutes.');
}

async function testPotPlayerSession(root) {
  const bridges = [];
  const createBridge = () => {
    const bridge = new EventEmitter();
    bridge.stdout = new PassThrough();
    bridge.stderr = new PassThrough();
    bridge.killed = false;
    bridge.kill = () => { bridge.killed = true; };
    bridges.push(bridge);
    return bridge;
  };
  const statuses = [];
  const timestamps = [];
  const manager = new PotPlayerSessionManager({
    createBridge,
    restartDelayMs: 5,
    onStatus: (status) => statuses.push(status.state),
    onTimestamp: (timestamp) => timestamps.push(timestamp),
    onLog: () => {}
  });
  await manager.start();
  const file = 'C:\\Vidéos\\Été #1 100%.mp4';
  const sample = (at, position, state = 2) => manager.handleMessage({ type: 'sample', at, position, duration: 60000, state, path: file });

  // Une ligne JSON peut arriver en plusieurs fragments.
  const line = JSON.stringify({ type: 'sample', at: 1000, position: 0, duration: 60000, state: 2, path: file });
  bridges[0].stdout.write(line.slice(0, 20));
  bridges[0].stdout.write(`${line.slice(20)}\n`);
  await new Promise((resolve) => setImmediate(resolve));
  assert(timestamps.length === 1 && timestamps[0].playerState === 0 && statuses.at(-1) === 'connected', 'The first PotPlayer sample must be forwarded.');
  assert(videoNamesFromSource(timestamps[0].resource).stem === 'Été #1 100%', 'Special characters in PotPlayer file names must be preserved.');
  assert(mediaResource('https://example.test/a.mp4') === 'https://example.test/a.mp4', 'A PotPlayer URL must not be rewritten.');

  sample(1300, 0);
  assert(timestamps.length === 1, 'An unchanged PotPlayer position must not be presented as fresh.');
  sample(1500, 500);
  assert(timestamps.length === 2 && timestamps[1].currentTime === 0.5, 'A new PotPlayer position must be forwarded.');
  sample(3100, 500);
  assert(timestamps.at(-1).playerState === 1, 'Stalled PotPlayer playback must be treated as a pause.');
  sample(3300, 700);
  assert(timestamps.at(-1).playerState === 0, 'PotPlayer resuming after a stall must be detected.');
  sample(3400, 800, 1);
  assert(timestamps.at(-1).playerState === 1, 'A PotPlayer pause must be detected.');
  manager.handleMessage({ type: 'idle' });
  const { isHereSphereVideoCleared } = await import(pathToFileURL(path.join(root, 'src/renderer/core.mjs')).href);
  assert(isHereSphereVideoCleared(timestamps.at(-1)), 'A PotPlayer stop must be classified as a closed video.');
  manager.handleMessage({ type: 'none' });
  assert(statuses.at(-1) === 'reconnecting', 'Closing PotPlayer must interrupt the session.');

  bridges[0].emit('exit', 1);
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert(bridges.length === 2, 'The PotPlayer helper must restart after an unexpected exit.');
  manager.disconnect();
  bridges[1].emit('exit', null);
  const count = timestamps.length;
  sample(9000, 9000);
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert(bridges[1].killed && bridges.length === 2 && timestamps.length === count, 'Disconnecting PotPlayer must be final.');
  manager.close();

  const run = (speed, { seekAt = -1 } = {}) => {
    const estimator = new PlaybackSpeedEstimator();
    let position = 0;
    let result = 1;
    for (let index = 0; index < 20; index += 1) {
      position += 500 * speed + (index === seekAt ? 5000 : 0);
      result = estimator.push(index * 500 + (index % 2 ? 15 : 0), position);
    }
    return result;
  };
  assert(run(1) === 1 && run(1, { seekAt: 18 }) === 1, 'Neither jitter nor an isolated seek may look like a speed change.');
  assert(run(1.5) === 1.5 && run(0.8) === 0.8 && run(1.2) === 1.2, 'The measured PotPlayer speed is incorrect.');
}

async function testCore(root) {
  const core = await import(pathToFileURL(path.join(root, 'src/renderer/core.mjs')).href);
  const { StabilizedHereSphereClock, BleOperationArbiter, computeLatestDueCommand, computeFirmwareDepthRange, firmwareStreamingRange, findLastLocalMaximumBefore, computeGentleReentryDurationMs, isHereSphereVideoCleared } = core;

  const clock = new StabilizedHereSphereClock();
  let result = clock.update({ currentTime: 10, playerState: 0, playbackSpeed: 1 }, 'video.mp4', 1000);
  assert(result.accepted && result.hardAnchor && !clock.isReady(), 'The first timestamp must prime the session without allowing motion.');
  assert(Math.abs(clock.nowAt(1100) - 10.1) < 0.0001, 'The initial clock anchor is incorrect.');
  result = clock.update({ currentTime: 10.08, playerState: 0, playbackSpeed: 1 }, 'video.mp4', 1100);
  assert(result.accepted && result.becameReady && clock.isReady(), 'Two coherent timestamps must validate the session.');
  assert(!result.seekDetected && result.correctionMs === 0, 'Small jitter must not trigger a correction.');
  result = clock.update({ currentTime: 10.5, playerState: 0, playbackSpeed: 1 }, 'video.mp4', 1200);
  assert(result.accepted && !result.seekDetected && result.correctionMs === 20, 'Gradual correction must be capped at 20 ms.');

  const beforeInvalid = clock.nowAt(1250);
  result = clock.update({ currentTime: undefined, playerState: 0, playbackSpeed: 1 }, 'video.mp4', 1250);
  assert(!result.accepted && result.invalid && Math.abs(clock.nowAt(1250) - beforeInvalid) < 0.0001, 'An invalid timestamp must never be reset to zero.');

  const seekClock = new StabilizedHereSphereClock();
  seekClock.update({ currentTime: 10, playerState: 0, playbackSpeed: 1 }, 'video.mp4', 1000);
  seekClock.update({ currentTime: 10.1, playerState: 0, playbackSpeed: 1 }, 'video.mp4', 1100);
  const firstCandidate = seekClock.update({ currentTime: 15, playerState: 0, playbackSpeed: 1 }, 'video.mp4', 1200);
  assert(!firstCandidate.accepted && firstCandidate.seekCandidate && !firstCandidate.seekDetected, 'Even a huge jump must be quarantined for one frame.');
  assert(Math.abs(seekClock.nowAt(1200) - 10.2) < 0.0001, 'The first outlier must not move the clock.');
  const secondCandidate = seekClock.update({ currentTime: 15.1, playerState: 0, playbackSpeed: 1 }, 'video.mp4', 1300);
  assert(secondCandidate.accepted && secondCandidate.seekDetected && Math.abs(seekClock.nowAt(1300) - 15.1) < 0.0001, 'Two coherent timestamps must confirm the seek.');

  const rejectedClock = new StabilizedHereSphereClock();
  rejectedClock.update({ currentTime: 20, playerState: 0, playbackSpeed: 1 }, 'video.mp4', 1000);
  rejectedClock.update({ currentTime: 20.1, playerState: 0, playbackSpeed: 1 }, 'video.mp4', 1100);
  const outlier = rejectedClock.update({ currentTime: 40, playerState: 0, playbackSpeed: 1 }, 'video.mp4', 1200);
  const normal = rejectedClock.update({ currentTime: 20.3, playerState: 0, playbackSpeed: 1 }, 'video.mp4', 1300);
  assert(outlier.seekCandidate && normal.accepted && normal.candidateRejected && !normal.seekDetected, 'An isolated value must be rejected and playback resumed immediately.');

  const actions = [
    { at: 0, pos: 0 },
    { at: 100, pos: 20 },
    { at: 200, pos: 80 },
    { at: 300, pos: 100 }
  ];
  const due = computeLatestDueCommand(actions, 0, 250, true);
  assert(due.nextIndex === 3 && due.skipped === 2, 'The overdue action calculation is incorrect.');
  assert(due.command.target === 0 && due.command.duration === 100, 'The Reverse target or the duration is incorrect.');

  const range = computeFirmwareDepthRange(20, 65, true);
  assert(range.depth === 65 && range.stroke === 69, 'The Min/Max to Depth/Stroke conversion is incorrect.');
  for (let min = 0; min <= 100; min += 5) {
    for (let max = min; max <= 100; max += 5) {
      for (const relative of [true, false]) {
        const sent = computeFirmwareDepthRange(min, max, relative);
        const actual = firmwareStreamingRange(sent.depth, sent.stroke, relative);
        assert(actual.min >= min - 1e-9 && actual.max <= max + 1e-9, `Depth limits ${min}-${max} are exceeded.`);
        if (relative) assert(actual.max === max && actual.min - min <= 1, `Depth limits ${min}-${max} are not reached.`);
        else {
          const onNewer = firmwareStreamingRange(sent.depth, sent.stroke, true);
          assert(onNewer.min >= min - 1e-9 && onNewer.max <= max + 1e-9, `Fallback limits ${min}-${max} are exceeded.`);
        }
      }
    }
  }

  const peakActions = [
    { at: 0, pos: 10 },
    { at: 100, pos: 80 },
    { at: 200, pos: 20 },
    { at: 300, pos: 90 },
    { at: 400, pos: 30 }
  ];
  const peak = findLastLocalMaximumBefore(peakActions, 350);
  assert(peak && peak.index === 3 && peak.action.pos === 90, 'The last local maximum before the pause is incorrect.');
  assert(findLastLocalMaximumBefore(peakActions, 50) === null, 'No future peak may be used for gentle re-entry.');

  assert(computeGentleReentryDurationMs(100, 40, 15) === 4000, 'The gentle re-entry duration is incorrect.');
  assert(computeGentleReentryDurationMs(100, 100, 15) === 0, 'A re-entry without movement must have zero duration.');

  assert(!isHereSphereVideoCleared({ resource: 'file:///video.mp4', duration: 120, playerState: 1, playbackSpeed: 1 }), 'A video that is only paused must not be classified as closed.');
  assert(isHereSphereVideoCleared({ resource: null, path: null, identifier: null, duration: 0, playerState: 1, playbackSpeed: 0 }), 'The HereSphere no-video state must be detected.');

  let active = 0;
  let maxActive = 0;
  const executed = [];
  let releaseFirst;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  const arbiter = new BleOperationArbiter();
  const first = arbiter.submitStream('first', async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    executed.push('first');
    await firstGate;
    active -= 1;
  });
  await new Promise((resolve) => setImmediate(resolve));
  const second = arbiter.submitStream('second', async () => { executed.push('second'); });
  const third = arbiter.submitStream('third', async () => { executed.push('third'); });
  releaseFirst();
  const [firstResult, secondResult, thirdResult] = await Promise.all([first, second, third]);
  assert(firstResult.status === 'ok' && secondResult.status === 'dropped' && thirdResult.status === 'ok', 'Streaming command replacement is incorrect.');
  assert(executed.join(',') === 'first,third' && maxActive === 1, 'BLE operations must stay strictly serialized.');
}

function testStaticProject(root) {
  const required = [
    'package.json',
    'src/main/main.js',
    'src/main/preload.js',
    'src/main/heresphere-client.js',
    'src/main/heresphere-discovery.js',
    'src/main/heresphere-session.js',
    'src/main/potplayer-session.js',
    'src/main/potplayer-bridge.cs',
    'src/main/script-library.js',
    'src/main/settings-store.js',
    'src/main/flight-recorder.js',
    'src/renderer/index.html',
    'src/renderer/styles.css',
    'src/renderer/app.js',
    'src/renderer/core.mjs',
    'src/renderer/i18n.js',
    'README.md',
    'NOTICE.md',
    'NO_LICENSE.md'
  ];
  for (const relative of required) assert(fs.existsSync(path.join(root, relative)), `Missing file: ${relative}`);

  const packageJson = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert(packageJson.version === '0.1.9', 'The package version must be 0.1.9.');
  assert(packageJson.author === 'IOmat', 'The package author must be IOmat.');
  assert(packageJson.build?.win?.target?.[0]?.target === 'nsis', 'The main target must be an NSIS installer.');
  assert(packageJson.build?.nsis?.displayLanguageSelector === true, 'The installer language selector is missing.');
  assert(DEFAULT_HERESPHERE_PORT === 23554, 'The HereSphere port must stay 23554.');
  assert(isPrivateIpv4('192.168.1.12') && isPrivateIpv4('10.0.0.2') && !isPrivateIpv4('8.8.8.8'), 'Private IPv4 detection is incorrect.');

  const html = fs.readFileSync(path.join(root, 'src/renderer/index.html'), 'utf8');
  const renderer = fs.readFileSync(path.join(root, 'src/renderer/app.js'), 'utf8');
  const core = fs.readFileSync(path.join(root, 'src/renderer/core.mjs'), 'utf8');
  const mainSource = fs.readFileSync(path.join(root, 'src/main/main.js'), 'utf8');
  const preload = fs.readFileSync(path.join(root, 'src/main/preload.js'), 'utf8');
  const i18n = fs.readFileSync(path.join(root, 'src/renderer/i18n.js'), 'utf8');

  for (const requiredId of [
    'hsHost', 'hsPort', 'resumeAutoButton', 'disarmButton', 'ossmConnect', 'bleSuccess', 'bleErrors',
    'droppedCommands', 'resyncCount', 'bleQueueDepth', 'clockCorrection', 'sleepBlocker', 'languageSelect', 'languageDialog',
    'openLogFolder', 'purgeLogs', 'logsEnabled', 'logTotalSize', 'flightLogPath',
    'testMode', 'testPosition', 'testDuration',
    'aboutButton', 'aboutDialog', 'aboutVersion', 'parkOnPause', 'reentrySpeed', 'minDepth', 'maxDepth', 'effectiveRange'
  ]) {
    assert(html.includes(`id="${requiredId}"`), `Missing HTML element: ${requiredId}`);
  }

  assert(!renderer.includes('go:strokeEngine'), 'The app must never switch to StrokeEngine.');
  assert(!renderer.includes('readStateOnce'), 'The app must not run concurrent state reads for parking.');
  assert(renderer.includes('STREAM_PARK_DURATION_MS') && renderer.includes("kind: 'park'"), 'Streaming parking is missing.');
  assert(renderer.includes('const STREAM_PARK_RAW_TARGET = 100') && !renderer.includes('100 - logicalRetracted'), 'Auto-park must always target the bottom of the rail, regardless of Reverse.');
  assert(renderer.includes('isHereSphereVideoCleared') && renderer.includes('handleHereSphereVideoCleared'), 'The distinction between pause and closed video is missing.');
  assert(renderer.includes('startGentleReentry') && renderer.includes("kind: 'reentry'"), 'Gentle re-entry after auto-park is missing.');
  assert(core.includes('computeFirmwareDepthRange') && html.includes('id="minDepth"') && html.includes('id="maxDepth"'), 'The Min/Max depth range is missing.');
  assert(renderer.includes('computeLatestDueCommand') && core.includes('class BleOperationArbiter'), 'The BLE arbiter or the reliable scheduler is missing.');
  assert(mainSource.includes('HereSphereSessionManager') && renderer.includes('invalidateHereSphereSession'), 'The HereSphere recovery manager is missing.');
  assert(core.includes('requiredSessionSamples') && core.includes('candidateRejected'), 'Strengthened timestamp validation is missing.');
  assert(renderer.includes('resumeAfterClockCandidate') && !renderer.includes('écart horloge stabilisé'), 'Resuming after an isolated timestamp must be immediate, with no artificial delay.');
  assert(mainSource.includes("powerSaveBlocker.start('prevent-display-sleep')"), 'The prevent-display-sleep blocker is missing.');
  assert(mainSource.includes('backgroundThrottling: false'), 'Renderer background throttling must be disabled.');
  assert(mainSource.includes("ipcMain.handle('power-save-status'") && preload.includes('powerSave'), 'The visible sleep blocker status is missing.');
  assert(mainSource.includes("ipcMain.handle('settings-get'") && preload.includes('settings:'), 'Generic Electron settings storage is missing.');
  assert(mainSource.includes("ipcMain.handle('flight-record-batch'") && preload.includes('flight:'), 'The persistent logging bridge is missing.');
  assert(mainSource.includes("ipcMain.handle('flight-set-enabled'") && mainSource.includes("ipcMain.handle('flight-purge'"), 'Optional log management is missing.');
  assert(html.includes('id="simpleMode" type="checkbox">'), 'Classic mode must be the default.');
  assert(renderer.includes("flight.record('scheduler_due'") && renderer.includes("flight.record('clock_update'") && renderer.includes("flight.record('runtime_sample'"), 'Detailed renderer instrumentation is missing.');
  assert(core.includes('onEvent') && core.includes('operation_success'), 'BLE arbiter instrumentation is missing.');
  assert(i18n.includes('fr:') && i18n.includes('en:') && i18n.includes('es:') && i18n.includes("'pt-BR':") && html.includes('data-language-choice="pt-BR"'), 'The FR/EN/ES/PT-BR localization is missing.');
  assert(html.includes('class="status-grid"') && html.includes('data-i18n="ui.diagnostics"'), 'The simplified interface or its diagnostics panel is missing.');
  assert(html.includes('Community app by IOmat') && i18n.includes('about.independent'), 'The public identity or the About window is missing.');
  assert(mainSource.includes("ipcMain.handle('app-info'") && preload.includes('app:'), 'The version information for the About window is missing.');
  assert(!html.includes('Autorité motrice automatique'), 'The technical motor authority text must no longer be visible in the interface.');
}

async function main() {
  const root = path.resolve(__dirname, '..');
  testStaticProject(root);
  await testFrameParser();
  testScriptMatching();
  await testPersistentSettings();
  await testFlightRecorder();
  await testHereSphereSessionManager();
  await testPotPlayerSession(root);
  await testCore(root);
  console.log('Project check V0.1.9 RC2: OK');
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
