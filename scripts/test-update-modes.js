#!/usr/bin/env node
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('../apps/desktop/node_modules/typescript');

const main = path.resolve(__dirname, '../apps/desktop/src/main');
const modules = new Map(['settings', 'updater'].map(name => [
  name, ts.transpileModule(fs.readFileSync(path.join(main, name + '.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText,
]));

function load(name, mocks, globals = {}) {
  const exports = {};
  vm.runInNewContext(modules.get(name), {
    exports, require: id => mocks[id] ?? require(id), Error, ...globals,
  });
  return exports;
}

function fakeDisk(value = {}) {
  return {
    data: JSON.stringify(value),
    unavailable: false,
    renameUnavailable: false,
    pending: new Map(),
    readFileSync() { return this.data; },
    writeFileSync(file, value) {
      if (this.unavailable) throw Error('disk unavailable');
      this.pending.set(file, value);
    },
    renameSync(file) {
      if (this.renameUnavailable) throw Error('replace unavailable');
      this.data = this.pending.get(file);
      this.pending.delete(file);
    },
    rmSync(file) { this.pending.delete(file); },
  };
}

function settingsFrom(disk) {
  return load('settings', {
    electron: { app: { getPath: () => '/isolated' } },
    'node:fs': disk,
    '../shared/toolbar': { TOOLBAR_BUTTON_DEFAULT_ORDER: [] },
  });
}

class FakeUpdater extends EventEmitter {
  checks = [];
  downloads = [];
  installs = [];
  autoDownload = true;
  autoInstallOnAppQuit = true;
  onCheck = async () => available('1.3.0');
  onDownload = async () => ['cache'];
  onInstall = () => true;

  setFeedURL(feed) { this.feed = feed.provider; }
  checkForUpdates() {
    this.checks.push(this.feed);
    return this.onCheck();
  }
  downloadUpdate(token) {
    this.downloads.push({ feed: this.feed, token });
    return this.onDownload(token);
  }
  quitAndInstall(silent, restart) {
    this.installs.push({ silent, restart });
    this.onInstall();
  }
}

function available(version) {
  return {
    isUpdateAvailable: true,
    updateInfo: { version },
    cancellationToken: { cancelled: false, cancel() { this.cancelled = true; } },
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const settle = () => new Promise(resolve => setImmediate(resolve));

function fixture({ mode, format = 'nsis', packaged = true, disk = fakeDisk({ updateMode: mode }) } = {}) {
  class NsisUpdater extends FakeUpdater {}
  class AppImageUpdater extends FakeUpdater {}
  class DebUpdater extends FakeUpdater {}
  const factories = { nsis: NsisUpdater, appimage: AppImageUpdater, deb: DebUpdater };
  const client = new (factories[format] ?? FakeUpdater)();
  const timers = new Map();
  const broadcasts = [];
  const updater = load('updater', {
    electron: {
      app: { isPackaged: packaged },
      BrowserWindow: { getAllWindows: () => [{
        isDestroyed: () => false, webContents: { send: (_channel, value) => broadcasts.push(value) },
      }] },
    },
    'electron-updater': { autoUpdater: client, NsisUpdater, AppImageUpdater, DebUpdater },
    '../shared/ipc-channels': { IPC: { UpdateState: 'update:state' } },
    './i18n': { tMain: key => key },
    './settings': settingsFrom(disk),
  }, {
    process: { env: format === 'appimage' ? { APPIMAGE: '/isolated/PinSlip.AppImage' } : {} },
    setTimeout(callback, delay) {
      assert.equal(delay, 15_000);
      const timer = Symbol();
      timers.set(timer, callback);
      return timer;
    },
    clearTimeout(timer) { timers.delete(timer); },
  });
  updater.initAutoUpdater();
  return { updater, client, timers, broadcasts, status: () => updater.getUpdateState().state.status,
    startup() { for (const [timer, fn] of timers) { timers.delete(timer); fn(); } } };
}

async function run() {
  const disk = fakeDisk({ updateMode: 'invalid', language: 'de' });
  const settings = settingsFrom(disk);
  assert.equal(settings.getUpdateMode(), 'automatic');
  settings.setUpdateMode('notify');
  assert.equal(settingsFrom(disk).getUpdateMode(), 'notify');
  assert.equal(JSON.parse(disk.data).language, 'de');
  assert.throws(() => settings.setUpdateMode(null), /Invalid/);
  disk.unavailable = true;
  assert.throws(() => settings.setUpdateMode('manual'), /disk unavailable/);
  assert.equal(settings.getUpdateMode(), 'notify');
  disk.unavailable = false;
  disk.renameUnavailable = true;
  assert.throws(() => settings.setUpdateMode('manual'), /replace unavailable/);
  assert.equal(disk.pending.size, 0);
  assert.equal(settingsFrom(disk).getUpdateMode(), 'notify');
  console.log('PASS persisted preference, legacy/invalid defaults and write failure');

  for (const format of ['nsis', 'appimage', 'deb']) {
    const automatic = fixture({ format });
    assert.equal(automatic.updater.getUpdateState().support, 'available');
    assert.equal(automatic.client.autoDownload, false);
    assert.equal(automatic.client.autoInstallOnAppQuit, false);
    automatic.startup();
    await settle();
    assert.equal(automatic.status(), 'downloaded');
    assert.equal(automatic.updater.installSavedUpdate(false), true);
    assert.deepEqual(automatic.client.installs, [{ silent: true, restart: false }]);
  }
  for (const setup of [{ format: 'mac' }, { format: 'external' }, { packaged: false }]) {
    const unsupported = fixture(setup);
    assert.notEqual(unsupported.updater.getUpdateState().support, 'available');
    await unsupported.updater.checkForUpdate();
    assert.equal(unsupported.timers.size, 0);
    assert.equal(unsupported.client.checks.length, 0);
  }
  console.log('PASS automatic check/download and capability gates');

  for (const mode of ['notify', 'manual']) {
    const selected = fixture({ mode });
    selected.startup();
    await settle();
    assert.equal(selected.client.checks.length, mode === 'notify' ? 1 : 0);
    assert.equal(selected.client.downloads.length, 0);
    if (mode === 'manual') await selected.updater.checkForUpdate();
    assert.equal(selected.status(), 'available');
    await selected.updater.downloadUpdate();
    assert.equal(selected.status(), 'downloaded');
    assert.equal(selected.updater.installSavedUpdate(false), false);
    assert.equal(selected.updater.reserveUpdateInstall(), true);
    assert.equal(selected.updater.reserveUpdateInstall(), false);
    await selected.updater.checkForUpdate();
    assert.equal(selected.client.checks.length, 1);
    assert.equal(selected.updater.installSavedUpdate(true), true);
    selected.updater.releaseUpdateInstall();
    assert.deepEqual(selected.client.installs, [{ silent: false, restart: true }]);
  }
  const staged = fixture();
  staged.startup();
  await settle();
  staged.updater.changeUpdateMode('manual');
  assert.equal(staged.status(), 'downloaded');
  assert.equal(staged.updater.installSavedUpdate(false), false);
  assert.equal(staged.client.installs.length, 0);
  console.log('PASS notify/manual actions and cached update after disabling automatic installation');

  const timer = fixture();
  timer.updater.changeUpdateMode('manual');
  timer.startup();
  assert.equal(timer.client.checks.length, 0);
  const late = fixture();
  const gate = deferred();
  late.client.onCheck = () => gate.promise;
  late.startup();
  late.updater.changeUpdateMode('manual');
  late.client.onCheck = () => available('1.3.1');
  const manualCheck = late.updater.checkForUpdate();
  gate.resolve(available('1.3.0'));
  await manualCheck;
  assert.deepEqual(late.client.checks, ['github', 'github']);
  assert.equal(late.updater.getUpdateState().state.version, '1.3.1');
  assert.equal(late.client.downloads.length, 0);
  const downloading = fixture();
  const transfer = deferred();
  downloading.client.onDownload = () => transfer.promise;
  downloading.startup();
  await settle();
  downloading.updater.changeUpdateMode('notify');
  assert.equal(downloading.client.downloads[0].token.cancelled, true);
  transfer.reject(Error('cancelled'));
  await settle();
  assert.equal(downloading.status(), 'available');
  assert.deepEqual(downloading.client.checks, ['github']);
  downloading.client.onDownload = async () => ['cache'];
  await downloading.updater.downloadUpdate();
  assert.equal(downloading.status(), 'downloaded');
  console.log('PASS cancelled timers, stale checks and cancellation of automatic downloads');

  const sources = fixture({ mode: 'notify' });
  sources.client.onCheck = async () => {
    throw Error(sources.client.feed + ' unavailable');
  };
  sources.startup();
  await settle();
  assert.equal(sources.status(), 'idle');
  assert.deepEqual(sources.client.checks, ['github', 'generic']);
  await sources.updater.checkForUpdate();
  assert.equal(sources.status(), 'error');
  assert.deepEqual(sources.client.checks, ['github', 'generic', 'github', 'generic']);
  sources.client.onCheck = async () => available(sources.client.feed === 'github' ? '1.3.0' : '1.2.9');
  sources.client.onDownload = async () => { throw Error('download failed'); };
  await Promise.all([sources.updater.checkForUpdate(), sources.updater.checkForUpdate()]);
  assert.equal(sources.client.checks.length, 5);
  await sources.updater.downloadUpdate();
  assert.equal(sources.client.downloads.length, 1);
  assert.equal(sources.status(), 'error');
  assert.equal(sources.updater.installSavedUpdate(true), false);
  sources.client.onCheck = async () => available('1.3.0');
  sources.client.onDownload = async () => {
    if (sources.client.feed === 'github') throw Error('primary asset unavailable');
    return ['cache'];
  };
  await sources.updater.checkForUpdate();
  await sources.updater.downloadUpdate();
  assert.equal(sources.status(), 'downloaded');
  sources.client.onInstall = () => { sources.client.emit('error', Error('permission denied')); return false; };
  assert.equal(sources.updater.installSavedUpdate(true), false);
  assert.equal(sources.updater.getUpdateState().state.message, 'permission denied');
  console.log('PASS duplicate checks, mirror fallback, version guard and installer failure');
}

run().catch(error => { console.error(error); process.exitCode = 1; });
