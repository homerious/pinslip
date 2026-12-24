#!/usr/bin/env node
// 运行真实 Windows 置顶控制器，使用虚拟时钟、窗口和内存日志，无需桌面环境。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const ts = require('../apps/desktop/node_modules/typescript');

const files = new Map();
let readonly = false;
const io = {
  async stat(p) {
    if (!files.has(p)) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    return { size: Buffer.byteLength(files.get(p)) };
  },
  async appendFile(p, s) {
    if (readonly) throw new Error('disk full');
    files.set(p, (files.get(p) || '') + s);
  },
  async rename(a, b) { files.set(b, files.get(a)); files.delete(a); },
};
let now = 0;
const timers = new Map();
function tick(ms) {
  const end = now + ms;
  for (;;) {
    const next = [...timers].sort((a,b) => a[1] - b[1])[0];
    if (!next || next[1] > end) break;
    now = next[1];
    timers.delete(next[0]);
    next[0]();
  }
  now = end;
}
const source = fs.readFileSync(path.join(__dirname, '../apps/desktop/src/main/windows/windows-note-pin.ts'), 'utf8');
const context = vm.createContext({
  Buffer, exports: {}, performance: { now: () => now },
  setTimeout(fn, ms) { timers.set(fn, now + ms); return fn; },
  clearTimeout(fn) { timers.delete(fn); },
  require(id) {
    if (id === 'electron') return { app: { getPath: () => 'profile' } };
    if (id === 'node:fs/promises') return io;
    return require(id);
  },
});
vm.runInContext(ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText, context);
const { WindowsNotePin } = context.exports;
const flush = () => vm.runInContext('pending', context);
class Win extends EventEmitter {
  id = 8;
  visible = true;
  minimized = false;
  top = false;
  blocked = false;
  calls = [];
  isDestroyed() { return false; }
  isVisible() { return this.visible; }
  isMinimized() { return this.minimized; }
  isAlwaysOnTop() { return this.top; }
  hookWindowMessage(id, cb) { assert.equal(id, 0x47); this.message = cb; }
  setAlwaysOnTop(on) {
    this.calls.push(on);
    if (!this.blocked) this.top = on;
    this.message(); // 模拟自身修复产生的回流消息
  }
}

async function main() {
  const win = new Win();
  const pin = new WindowsNotePin(win, false, () => false);
  win.emit('focus'); pin.check('system'); tick(500);
  assert.deepEqual(win.calls, [], 'Previously unpinned note stays unpinned');
  pin.set(true);
  win.top = false;
  win.blocked = true;
  for (let i = 0; i < 50; i++) win.message();
  tick(100);
  assert.deepEqual(win.calls, [true, true]);
  win.blocked = false;
  pin.set(false);
  win.emit('restore'); pin.check('show'); tick(15000);
  assert.deepEqual(win.calls, [true, true, false], 'Unpin invalidates retry');
  pin.set(true);
  for (const event of ['focus', 'blur', 'restore']) {
    win.top = false;
    win.emit(event); tick(11000);
    assert(win.top, event);
  }
  win.top = false;
  win.minimized = true;
  win.emit('minimize'); pin.check('system'); tick(1000);
  assert(!win.top);
  win.minimized = false;
  pin.check('system');
  assert(win.top);
  tick(11000);
  win.top = false;
  win.blocked = true;
  const before = win.calls.length;
  win.message();
  tick(6000);
  assert.equal(win.calls.length - before, 4, 'Bounded retry');
  for (let i = 0; i < 50; i++) { win.message(); pin.check('show'); }
  tick(6000);
  assert.equal(win.calls.length - before, 4, 'No polling or feedback loop');
  assert.equal(timers.size, 0);
  win.blocked = false;
  win.emit('focus'); tick(150);
  assert(win.top, 'New focus after cooldown recovers');
  win.top = false;
  win.message(); win.emit('closed'); tick(500);
  assert(!win.top, 'Closed window must not be repaired');

  await flush();
  const file = path.join('profile', 'window-pin.log');
  const lines = files.get(file).trim().split('\n').map(s => JSON.parse(s));
  assert(lines.some(x => x.event === 'limited'));
  assert(lines.some(x => x.event === 'system' && !x.before && x.after));
  for (const row of lines) {
    assert.deepEqual(Object.keys(row).sort(), ['after','attempt','before','event','time','wanted','windowId']);
  }
  const queued = [];
  const deferred = new Win();
  deferred.blocked = true;
  const native = new WindowsNotePin(deferred, false, on => { queued.push(on); return true; });
  native.set(true);
  native.check('show');
  native.set(false);
  assert.deepEqual(queued, [true, false], 'Latest intent must follow an outstanding native request');
  for (const on of queued) deferred.top = on;
  tick(500);
  assert(!deferred.top);
  assert.equal(timers.size, 0);
  native.set(true);
  deferred.top = true;
  tick(2000);
  assert.equal(queued.length, 3, 'Successful native action must stop retries');
  native.dispose();
  const second = new Win();
  const other = new WindowsNotePin(second, false, () => { throw Error("Unexpected native call"); });
  await flush();
  for (let n = 0; n < 2; n++) {
    files.set(file, String(n).repeat(128 * 1024));
    other.set(!second.top);
    await flush();
    assert.equal(files.get(file + '.1')[0], String(n));
    assert(Buffer.byteLength(files.get(file)) < 128 * 1024);
    assert.equal(files.size, 2);
  }
  readonly = true;
  other.set(true); await flush();
  assert(second.top);
  readonly = false;
  other.set(false); await flush();
  assert.equal(JSON.parse(files.get(file).trim().split('\n').at(-1)).wanted, false);
  console.log('Windows pin: bounded recovery, cancellation, lifecycle, log rotation and failure passed');
}
main().catch(err => { console.error(err); process.exitCode = 1; });
