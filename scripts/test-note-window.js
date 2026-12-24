#!/usr/bin/env node
// 使用真实 Electron 窗口和便签生命周期验证尺寸约束；不加载编辑器，不读取用户数据。
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const DESKTOP = path.join(ROOT, 'apps', 'desktop');
const TEMP_PREFIX = 'pinslip-note-window-test-';

function launchElectron() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), TEMP_PREFIX));
  try {
    const env = { ...process.env, PINSLIP_NOTE_WINDOW_TEST_DIR: temp };
    delete env.ELECTRON_RUN_AS_NODE;
    if (env.PINSLIP_PIN_CHECK === '1') {
      const build = spawnSync(env.PINSLIP_GO || 'go', ['build', '-o', path.join(temp, 'pinslipd.exe'), './cmd/pinslipd'], {
        cwd: path.join(ROOT, 'apps/service'), stdio: 'inherit', windowsHide: true,
      });
      if (build.error) throw build.error;
      assert.equal(build.status, 0);
      env.TMP = env.TEMP = temp;
    }
    const electron = require(path.join(DESKTOP, 'node_modules', 'electron'));
    const result = spawnSync(electron, process.env.PINSLIP_TEST_SCALE ? ['--force-device-scale-factor=' + process.env.PINSLIP_TEST_SCALE, __filename] : [__filename], {
      env,
      stdio: 'inherit',
      windowsHide: true,
      timeout: 30_000,
    });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  } finally {
    const resolved = fs.realpathSync(temp);
    const relative = path.relative(fs.realpathSync(os.tmpdir()), resolved);
    assert(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    assert(path.basename(resolved).startsWith(TEMP_PREFIX));
    fs.rmSync(resolved, { recursive: true, force: true });
  }
}

// 使用临时配置创建两扇透明测试窗。只对经进程归属验证的测试窗口移除 WS_EX_TOPMOST。
async function testWindowsPin(noteWindowFile, setCollapsed, wait) {
  const { execFile } = require('node:child_process');
  const run = require('node:util').promisify(execFile);
  const { WindowManager } = require(path.join(path.dirname(noteWindowFile), 'window-manager.ts'));
  const temp = process.env.PINSLIP_NOTE_WINDOW_TEST_DIR;
  const { GoProcess } = require(path.join(DESKTOP, 'src/main/services/go-process.ts'));
  require(path.join(DESKTOP, 'src/main/settings.ts')).setVaultPath(path.join(temp, 'vault'));
  const service = new GoProcess();
  service.resolveCommand = () => ({ cmd: path.join(temp, 'pinslipd.exe'), args: [] });
  try {
    await service.ensureStarted();
    const manager = new WindowManager(service);
    manager.fetchPinState = async () => true;
    await testPinRecovery(manager, setCollapsed, wait, run);
  } finally {
    service.stopping = true;
    const child = service.child;
    if (child && child.exitCode == null) {
      const closed = require('node:events').once(child, 'exit');
      child.kill();
      await closed;
    }
  }
}

async function testPinRecovery(manager, setCollapsed, wait, run) {

  async function checkRecovery(win, label) {
    const handle = win.getNativeWindowHandle().readUInt32LE();
    const code = `$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class PinTest {
  [DllImport("user32.dll")] public static extern int GetWindowThreadProcessId(IntPtr hwnd, out int pid);
  [DllImport("user32.dll")] public static extern int GetWindowLongW(IntPtr hwnd, int index);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int w, int h, uint flags);
}
'@
$h = [IntPtr]${handle}
$owner = 0
[void][PinTest]::GetWindowThreadProcessId($h, [ref]$owner)
if ($owner -ne ${process.pid} -or (Get-Process -Id $owner).ProcessName -ne 'electron') {throw 'Not our test window'}
function Test-PinFlag { [bool]([PinTest]::GetWindowLongW($h, -20) -band 8) }
if (!(Test-PinFlag)) {throw 'Missing initial topmost flag'}
# HWND_NOTOPMOST, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE
if (![PinTest]::SetWindowPos($h, [IntPtr](-2), 0, 0, 0, 0, 19)) {throw 'Cannot simulate loss'}
if (Test-PinFlag) {throw 'Loss not observed'}
Start-Sleep -Milliseconds 750
if ([PinTest]::GetForegroundWindow() -eq $h) {throw 'Stole focus'}
Test-PinFlag`;
    const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', code], {
      windowsHide: true, timeout: 12000,
    });
    assert.equal(stdout.trim(), 'True', label + ': native TOPMOST must recover without a click');
    assert(win.isAlwaysOnTop());
    console.log('PASS Windows TOPMOST recovery:', label);
  }

  const open = async id => {
    await manager.createNoteWindow(id, undefined, true);
    const win = manager.noteWindows.get(id);
    win.setOpacity(0);
    await win.loadURL('data:text/html,PinSlip%20test');
    await wait(250);
    return win;
  };
  const [note, other, third] = await Promise.all(['pin-test', 'manual-unpin', 'third'].map(open));
  assert([note, other, third].every(w => w.isAlwaysOnTop()), 'All three restored notes must start pinned');
  console.log('PASS three simultaneous startup pins');
  manager.setNotePin('manual-unpin', false);
  await checkRecovery(note, 'expanded');
  setCollapsed(note, 'pin-test', true);
  await wait(400);
  await checkRecovery(note, 'collapsed');
  manager.toggleDesktopNotes();
  note.setAlwaysOnTop(false);
  manager.reassertPinnedNotes();
  assert(!note.isVisible() && !note.isAlwaysOnTop());
  manager.toggleDesktopNotes();
  await wait(350);
  assert(note.isVisible() && note.isAlwaysOnTop());
  assert(!other.isAlwaysOnTop(), 'Manual unpin survives show and recovery');
  // 即使当前桌面常规置顶正常，也要强制走一次真实 Go 管道与 SWP_NOOWNERZORDER。
  manager.setNotePin('pin-test', false);
  const normal = note.setAlwaysOnTop.bind(note);
  note.setAlwaysOnTop = on => { if (!on) normal(false); };
  manager.setNotePin('pin-test', true);
  manager.setNotePin('pin-test', false);
  await wait(350);
  assert(!note.isAlwaysOnTop(), 'A late native pin cannot undo a manual unpin');
  manager.setNotePin('pin-test', true);
  await wait(350);
  assert(note.isAlwaysOnTop(), 'Go fallback must recover a silent Electron failure');
  normal(false);
  manager.reassertPinnedNotes();
  await wait(350);
  assert(note.isAlwaysOnTop(), 'System recovery uses the requested state');
  const log = fs.readFileSync(path.join(process.env.PINSLIP_NOTE_WINDOW_TEST_DIR, 'window-pin.log'), 'utf8');
  assert(!log.includes('pin-test') && !log.includes('manual-unpin'), 'Note IDs must not be logged');
  const events = log.trim().split('\n').map(row => JSON.parse(row));
  assert(events.some(row => row.event === 'manual' && !row.wanted && !row.after));
  assert(events.some(row => row.event === 'system' && row.wanted && !row.before));
  assert(events.some(row => row.event === 'native' && row.wanted && !row.before && row.after));
  console.log('PASS native fallback: ordered cancellation, Go pipe, system and readback');
  console.log('PASS Windows TOPMOST: hidden, restored, system, manual unpin, anonymous log');
  manager.quitting = true;
  note.destroy();
  other.destroy();
  third.destroy();
}

async function run() {
  const { app, screen, BrowserWindow } = require('electron');
  const temp = process.env.PINSLIP_NOTE_WINDOW_TEST_DIR;
  assert(temp && path.basename(temp).startsWith(TEMP_PREFIX), 'Run through pnpm test:note-window');
  app.setPath('userData', temp);
  app.disableHardwareAcceleration();
  // 各用例之间会销毁全部窗口，不能因此提前退出而跳过后续用例。
  app.on('window-all-closed', () => {});
  await app.whenReady();

  const ts = require(path.join(DESKTOP, 'node_modules', 'typescript'));
  Module._extensions['.ts'] = (module, filename) => {
    const result = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
      },
      fileName: filename,
    });
    module._compile(result.outputText, filename);
  };

  const noteWindowFile = path.join(DESKTOP, 'src', 'main', 'windows', 'note-window.ts');
  const load = Module._load;
  // 只替换组手柄轮询的光标坐标，避免自动化移动用户的鼠标。
  const cursor = { x: 200, y: 100 };
  Module._load = function (request, parent, isMain) {
    if (request === 'electron' && parent?.filename === path.join(path.dirname(noteWindowFile), 'group-manager.ts')) {
      return { screen: {
        getCursorScreenPoint: () => ({ ...cursor }),
        getDisplayNearestPoint: p => screen.getDisplayNearestPoint(p),
      } };
    }
    if (parent?.filename === noteWindowFile && request === './view-helper') {
      // 仅替换页面加载：其余建窗、状态记忆、吸附及折叠/展开均运行实际代码。
      return {
        loadView() {},
        viewWebPreferences: () => ({ contextIsolation: true, nodeIntegration: false, sandbox: false }),
      };
    }
    return load.call(this, request, parent, isMain);
  };

  const area = screen.getPrimaryDisplay().workArea;
  const expanded = { x: area.x + 100, y: area.y + 100, width: 340, height: 420 };
  fs.writeFileSync(path.join(temp, 'window-state.json'), JSON.stringify({
    'note:restored': { ...expanded, height: 64, collapsed: true, expanded },
  }));

  const { createNoteWindow, setNoteWindowCollapsed } = require(noteWindowFile);
  const { COLLAPSE_ANIM_MS } = require(path.join(DESKTOP, 'src', 'shared', 'anim.ts'));
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  if (process.platform === 'win32' && process.env.PINSLIP_PIN_CHECK === '1') {
    await testWindowsPin(noteWindowFile, setNoteWindowCollapsed, wait);
    return app.exit(0);
  }
  if (process.platform === 'linux' && process.env.PINSLIP_X11_CHECK === '1') {
    // 用 WM 暴露的属性和根窗口坐标核对实际状态，避免只测 Electron 的请求值。
    const { execFileSync } = require('node:child_process');
    const win = createNoteWindow({ noteId: 'linux-x11', index: 0, alwaysOnTop: true });
    await win.loadURL('data:text/html,<p>PinSlip X11 test</p>');
    await wait(350);
    const id = String(win.getNativeWindowHandle().readUInt32LE());
    const inspect = () => execFileSync('xprop', ['-id', id, '_NET_WM_STATE'], {encoding: 'utf8'});
    const above = () => inspect().includes('_NET_WM_STATE_ABOVE');
    const checkLocation = (x, y) => {
      const info = execFileSync('xwininfo', ['-id', id], {encoding: 'utf8'});
      const left = Number(info.match(/Absolute upper-left X:\s*(-?\d+)/)?.[1]);
      const top = Number(info.match(/Absolute upper-left Y:\s*(-?\d+)/)?.[1]);
      assert.deepEqual([left, top], [x, y], 'X11 window root position');
    };
    assert(win.isVisible());
    assert(above(), 'Initial pin reaches window manager');
    win.setPosition(280, 215); await wait(350);
    checkLocation(280, 215);
    win.setAlwaysOnTop(false); await wait(250);
    assert(!above(), 'Unpin reaches window manager');
    win.setAlwaysOnTop(true); await wait(250);
    assert(above(), 'Pin reaches window manager');
    win.hide(); await wait(120); win.showInactive(); await wait(350);
    checkLocation(280, 215);
    assert(above(), 'Pin retained after hide/show');
    win.destroy();
    console.log('PASS Linux X11: mapped, positioned, unpinned, pinned and restored at 280,215');
    return app.exit(0);
  }
  if (process.env.PINSLIP_TEST_SCALE) {
    // Windows 分层窗口按像素判断透明穿透。仅验证窗口位置会漏掉内侧阴影拦截点击。
    const probe = new BrowserWindow({ width: 340, height: 200, show: false, frame: false, transparent: true,
      webPreferences: { offscreen: true, backgroundThrottling: false } });
    await probe.loadURL('data:text/html,<div class="sticky-note-shell"><div class="sticky-note__groupframe"></div><div class="sticky-note"></div></div>');
    await probe.webContents.insertCSS(fs.readFileSync(path.join(DESKTOP, 'src/renderer/src/styles/global.css'), 'utf8'));
    for (const role of ['first', 'middle', 'last']) {
      await probe.webContents.executeJavaScript(`
        document.querySelector('.sticky-note').className = 'sticky-note is-grouped is-active is-group-${role}';
        document.querySelector('.sticky-note__groupframe').className = 'sticky-note__groupframe is-frame-${role}';
      `);
      await wait(250);
      const capture = await probe.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true });
      const pixels = require('electron').nativeImage.createFromBuffer(capture.toPNG());
      const { width, height } = pixels.getSize();
      const data = pixels.toBitmap();
      const alpha = (x,y) => data[(y*width+x)*4+3];
      const margin = Math.round(width / 340 * 16);
      assert(width > 0 && alpha(width>>1,height>>1) === 255, 'Opaque card');
      const edges = [];
      if (role !== 'first') edges.push(y => y);
      if (role !== 'last') edges.push(y => height-1-y);
      for (const edge of edges) {
        for (let y=0;y<margin-1;y++) {
          for (let x=margin+1;x<width-margin-1;x++) {
            if (alpha(x,edge(y))) assert.fail(`${role} inner shadow at (${x},${edge(y)}), alpha=${alpha(x,edge(y))}`);
          }
        }
      }
    }
    // 直接定位到过渡的中间帧，避免用定时器采样导致低帧率机器漏检。
    const deltas = await probe.webContents.executeJavaScript(`(async () => {
      const card = document.querySelector('.sticky-note');
      const frame = document.querySelector('.sticky-note__groupframe');
      const samples = [];
      for (const collapsed of [true, false]) {
        card.classList.add('is-collapse-anim');
        card.classList.toggle('is-collapsed', collapsed);
        const anim = card.getAnimations().find(a => a.transitionProperty === 'height');
        anim.pause();
        for (const step of [0.15, 0.4, 0.75]) {
          anim.currentTime = anim.effect.getTiming().duration * step;
          const c = card.getBoundingClientRect(), f = frame.getBoundingClientRect();
          samples.push([c.height, c.top - f.top, f.bottom - c.bottom]);
        }
        anim.finish();
        card.getBoundingClientRect();
      }
      return samples;
    })()`);
    for (const [height, top, bottom] of deltas) {
      assert(height > 32 && height < 169 && top === 4 && bottom === 4, JSON.stringify(deltas));
    }
    probe.destroy();
    const { GroupManager } = require(path.join(path.dirname(noteWindowFile), 'group-manager.ts'));
    const { cardRect } = require(path.join(path.dirname(noteWindowFile), 'snap.ts'));
    const ids = ['a', 'b', 'c', 'd', 'e'];
    const wins = new Map();
    const group = new GroupManager({
      getWindow: id => wins.get(id),
      goProcess: { request: async url => ({ ok: true, json: async () => url === '/api/groups'
        ? { groups: [{ id: 'g', members: ids }] } : ids.map(id => ({ id, group: 'g' })) }) },
    });
    await group.load();
    const check = () => {
      // 透明窗口的报告外框在 175% 下可能多包一行 DIP，卡片实际按客户区布局。
      const rects = [...wins.values()].map(w => {
        const [width, height] = w.getContentSize();
        return cardRect({ ...w.getBounds(), width, height });
      });
      const gaps = rects.slice(1).map((c, i) => c.y - rects[i].y - rects[i].height);
      assert(gaps.every(g => g > 0 && g === gaps[0]), JSON.stringify(rects));
      assert(rects.every(c => c.x === rects[0].x && c.width === rects[0].width), JSON.stringify(rects));
      return rects;
    };
    for (const [index, id] of ids.entries()) {
      const w = createNoteWindow({ noteId: id, index, alwaysOnTop: false });
      wins.set(id, w);
      w.setBounds({ x: 80 + index * 8, y: 40 + index * 10, width: 340, height: 200 });
      await wait(90);
      if (![1, 2, 4].includes(index)) continue;
      if (index === 2) { w.setSize(380, 200); await wait(150); }
      const stack = () => group.restackOf('a', undefined, { instant: true });
      stack(); await wait(160);
      const first = check();
      if (index === 1) {
        const head = wins.get('a');
        const committed = () => group.restackOf('a');
        for (const delay of [40, 0]) {
          setNoteWindowCollapsed(head, 'a', true, committed);
          group.restackOf('a', 64);
          if (delay) await wait(delay);
          setNoteWindowCollapsed(head, 'a', false, committed);
          await wait(COLLAPSE_ANIM_MS + 120);
          assert.deepEqual(check(), first, 'Cancelled collapse restores group spacing');
          assert(head.isResizable(), 'Cancelled collapse permits resize');
          assert.deepEqual(head.getMinimumSize(), [220, 160]);
          const { getWindowStateRaw } = require(path.join(path.dirname(noteWindowFile), 'window-state.ts'));
          assert(!getWindowStateRaw('note:a')?.collapsed, 'Cancelled state not persisted');
        }
      }
      if (index === 2) {
        group.removeMember('b');
        assert.equal(group.getState('b'), null);
        assert.deepEqual(group.membersOf('a'), ['a', 'c', 'd', 'e']);
        await wait(250);
        group.addMember('b', 'g', 'a');
        assert.equal(group.groupOf('b'), 'g');
        await wait(250);
        assert.deepEqual(check(), first, 'Member rejoined at the same position');
        for (let n = 0; n < 20; n++) {
          group.beginDrag('a');
          cursor.x += (n % 2 ? -32 : 32);
          await wait(55);
          group.endDrag('a');
          await wait(25);
          const current = check();
          assert.equal(current[0].x, first[0].x + (n % 2 ? 0 : 32));
        }
        assert.deepEqual(check(), first, 'Dragging did not change group dimensions');
      }
      for (let n = 0; n < 20; n++) { stack(); await wait(12); }
      assert.deepEqual(check(), first);
    }
    // 不显示真实窗口，模拟临时缺席、会话只开一张、关闭时服务查询阻塞。
    const visible = new Set(['a', 'b', 'c']);
    const roles = new Map();
    let resolveLookup;
    const lookup = new Promise(resolve => { resolveLookup = resolve; });
    const writes = [];
    const fixture = new GroupManager({
      getWindow: id => ({ isDestroyed: () => false, isVisible: () => visible.has(id),
        isMinimized: () => false, webContents: { send: (_, state) => roles.set(id, state?.role) } }),
      goProcess: { request: async (url, init) => {
        if (init?.method === 'PUT') { writes.push(url); return { ok: true }; }
        if (url === '/api/notes') return { ok: true, json: async () => ['a','b','c'].map(id => ({ id, group:'g' })) };
        if (url === '/api/groups') return { ok: true, json: async () => ({groups:[{id:'g',members:['a','b','c']}]}) };
        return lookup;
      } },
    });
    // 几何已由上面的真实窗口覆盖，此处只测试角色与写回时序。
    fixture.restack = () => {};
    await fixture.load();
    assert.equal(roles.get('b'), 'middle');
    visible.delete('a'); visible.delete('b'); fixture.refreshVisibleRoles('c');
    assert.equal(roles.get('c'), 'solo');
    visible.add('b'); fixture.refreshVisibleRoles('b');
    assert.equal(roles.get('b'), 'first'); assert.equal(roles.get('c'), 'last');
    const closing = ['a','b'].map(id => fixture.handleWindowClosed(id));
    assert.equal(fixture.groupOf('c'), null);
    assert.equal(roles.get('c'), undefined);
    resolveLookup({ok:false,status:404});
    await Promise.all(closing);
    assert(!writes.includes('/api/notes/a') && !writes.includes('/api/notes/b'));
    for (const w of wins.values()) w.destroy();
    console.log('PASS group layout', screen.getPrimaryDisplay().scaleFactor);
    return app.exit(0);
  }
  let failures = 0;
  for (const mode of ['fresh', 'collapse-expand', 'restore-collapsed-expand']) {
    const id = mode === 'restore-collapsed-expand' ? 'restored' : mode;
    let win;
    try {
      win = createNoteWindow({ noteId: id, index: 0, alwaysOnTop: false });
      await wait(100);
      // 隐藏测试不加载页面，先触发一次真实移动，让尺寸记忆/自校准完成初始化。
      const initial = win.getBounds();
      win.setPosition(initial.x + 1, initial.y);
      await wait(100);
      if (mode === 'collapse-expand') {
        setNoteWindowCollapsed(win, id, true);
        await wait(COLLAPSE_ANIM_MS + 100);
        assert.equal(win.isResizable(), false, 'Collapsed note must not be resizable');
      }
      if (mode !== 'fresh') {
        setNoteWindowCollapsed(win, id, false);
        await wait(COLLAPSE_ANIM_MS + 100);
      }
      const minimum = win.getMinimumSize();
      win.setSize(100, 64);
      await wait(100);
      const bounds = win.getBounds();
      console.log(`${mode}: minimum=${minimum.join('x')}, undersized request -> ${bounds.width}x${bounds.height}`);
      assert.equal(win.isResizable(), true, 'Expanded note must be resizable');
      assert.deepEqual(minimum, [220, 160], 'Expanded note minimum must be restored');
      assert(bounds.width >= 220 && bounds.height >= 160, 'Expanded note must reject undersized requests');
      console.log(`PASS ${mode}`);
    } catch (error) {
      failures += 1;
      console.error(`FAIL ${mode}: ${error.message}`);
    } finally {
      if (win && !win.isDestroyed()) win.destroy();
    }
  }
  console.log(`Note window lifecycle: ${3 - failures}/3 passed (Electron ${process.versions.electron}, ${process.platform})`);
  // 真实 Electron 焦点验证：页面加载替身仅隔离编辑器，显示路径运行实际便签工厂。
  const foreground = new BrowserWindow({ width: 240, height: 180, show: false });
  let note;
  try {
    await foreground.loadURL('data:text/html,<p>focus anchor</p>');
    foreground.show(); foreground.focus();
    await wait(200);
    assert(foreground.isFocused(), 'Foreground anchor must be focused before restore');
    note = createNoteWindow({ noteId: 'inactive-focus', index: 0, alwaysOnTop: true, showInactive: true });
    let focusEvents = 0;
    note.on('focus', () => focusEvents++);
    note.emit('ready-to-show');
    await wait(300);
    assert(note.isVisible(), 'Restored note must be visible');
    assert.equal(focusEvents, 0, 'Restored note must not request focus');
    assert(foreground.isFocused(), 'Restore must preserve foreground focus');
    note.destroy();
    note = createNoteWindow({ noteId: 'manual-focus', index: 0, alwaysOnTop: true });
    note.emit('ready-to-show');
    await wait(300);
    assert(note.isFocused(), 'Manual note must still become focused');
    console.log('PASS real Electron restore keeps foreground focus; manual open gets focus');
  } catch (error) {
    failures++;
    console.error('FAIL note focus:', error);
  } finally {
    if (note && !note.isDestroyed()) note.destroy();
    foreground.destroy();
  }
  app.exit(failures ? 1 : 0);
}

if (process.versions.electron && !process.env.ELECTRON_RUN_AS_NODE) {
  run().catch((error) => {
    console.error(error);
    require('electron').app.exit(1);
  });
} else {
  if (process.argv.includes('--pins')) {
    assert.equal(process.platform, 'win32', 'Windows only');
    process.env.PINSLIP_PIN_CHECK = '1';
    launchElectron();
  } else if (process.argv.includes('--groups')) {
    for (const scale of ['1', '1.25', '1.5', '1.75', '2']) {
      process.env.PINSLIP_TEST_SCALE = scale;
      launchElectron();
      if (process.exitCode) break;
    }
  } else launchElectron();
}
