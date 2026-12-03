import { app, BrowserWindow, nativeTheme, net, powerMonitor, protocol, screen } from 'electron';
import { electronApp, optimizer } from '@electron-toolkit/utils';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { WindowManager } from './windows/window-manager';
import { GoProcess, VAULT_NOT_SET } from './services/go-process';
import { registerIpcHandlers } from './ipc';
import { createTray } from './tray';
import { initAutoStart } from './autostart';
import { getVaultPath, getAdvanced } from './settings';
import { initMainI18n } from './i18n';
import { registerShortcuts, unregisterShortcuts } from './shortcuts';
import { startVaultWatch, stopVaultWatch } from './services/vault-watch';
import { initAutoUpdater, installSavedUpdate, releaseUpdateInstall, reserveUpdateInstall } from './updater';
import { flushWindowState } from './windows/window-state';
import { shouldShowManager } from './startup';
import { IPC } from '../shared/ipc-channels';

// Electron 45 在运行应用 JS 前已选择 Ozone 后端；自动选择也会写入 commandLine。
// 只有原始 argv 能识别用户覆盖。Linux 运行时内置 Node 24 的 execve，保持 PID、
// AppImage 挂载和原启动参数，在拿单实例锁及启动服务前用 X11 重新进入一次。
if (
  process.platform === 'linux' &&
  (process.env.XDG_SESSION_TYPE === 'wayland' || process.env.WAYLAND_DISPLAY) &&
  process.env.DISPLAY &&
  app.commandLine.getSwitchValue('ozone-platform') === 'wayland' &&
  !process.argv.slice(1).some(arg => arg === '--ozone-platform' || arg.startsWith('--ozone-platform='))
) {
  process.execve!(process.execPath, [process.execPath, '--ozone-platform=x11', ...process.argv.slice(1)], process.env);
}

// 只做装配：app 生命周期 + 各模块注册，业务逻辑分散到各模块
const goProcess = new GoProcess((port) => {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(IPC.RuntimePortChanged, port);
  }
});
let windowManager: WindowManager;
let startupComplete = false;
let pendingShowManager = false;
let quitPending = false;

// 单实例锁：重复启动（任务栏固定图标/安装后自动运行 + 托盘常驻）时，
// 第二实例直接退出；普通启动唤起管理器，--hidden 保持当前窗口状态。
// 没有这把锁时每个实例都会建托盘图标 + 在记忆的同一位置开主窗口，
// 半透明面板下两个窗口叠成「文字重影」，难以察觉是多开了实例。
// 未拿到锁时 app.quit()，whenReady 不会触发，后续注册全部无副作用。
if (!app.requestSingleInstanceLock()) {
  app.quit();
}
app.on('second-instance', (_event, argv) => {
  if (argv.includes('--hidden')) return;
  if (startupComplete) windowManager.showMainWindow();
  else pendingShowManager = true;
});

app.whenReady().then(() => {
  electronApp.setAppUserModelId('app.pinslip');

  windowManager = new WindowManager(goProcess);

  // pinslip-img://attachments/<name> → vault 内图片（渲染端 img src 专用）。
  // 选自定义协议而非 http://127.0.0.1:<port>：Go 端口每次启动随机，
  // 写进 markdown 会过期；协议由主进程直接从 vault 读文件，与端口无关。
  // 只允许 attachments/ 前缀且拒绝 ..，防目录穿越。
  protocol.handle('pinslip-img', (req) => {
    const vault = getVaultPath();
    const rel = decodeURIComponent(req.url.slice('pinslip-img://'.length));
    if (!vault || !rel.startsWith('attachments/') || rel.includes('..')) {
      return new Response('forbidden', { status: 403 });
    }
    return net
      .fetch(pathToFileURL(path.join(vault, rel)).toString())
      .catch(() => new Response('not found', { status: 404 }));
  });

  // 拉起 Go 本地服务（未设置保险库时静默跳过，等用户选择后启动；
  // 其他失败不阻塞 UI，渲染层会提示服务不可用）
  goProcess.ensureStarted().then(() => {
    // Go 就绪后 notes/inbox 才保证存在；提前监听会在空 vault 上永久跳过目录。
    startVaultWatch(() => windowManager.broadcastNotesChanged());
  }).catch((err) => {
    if (err.message !== VAULT_NOT_SET) {
      console.error('[main] Go 服务启动失败:', err);
    }
  });

  registerIpcHandlers({ windowManager, goProcess, requestUpdateInstall: () => saveAndQuit(true) });
  // OS 深色模式变更广播：managerTheme='system' 时渲染层即时跟进（复用语言广播模式）；
  // main 只供事实，「system ? osDark : 偏好」的合成留在渲染层
  nativeTheme.on('updated', () => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(IPC.OsThemeChanged, nativeTheme.shouldUseDarkColors);
    }
  });
  initMainI18n(); // 主进程 i18n（托盘/更新文案），须在 createTray 之前
  // 置顶自愈触发点（Windows）：睡眠恢复、会话解锁（RDP 重连必经）、显示器
  // 变更后 topmost 可能被系统静默丢弃（见 WindowManager.reassertPinnedNotes）。
  // 显示器事件可能连发，统一 300ms 防抖
  if (process.platform === 'win32') {
    let reassertTimer: NodeJS.Timeout | null = null;
    const scheduleReassert = () => {
      if (reassertTimer) clearTimeout(reassertTimer);
      reassertTimer = setTimeout(() => windowManager.reassertPinnedNotes(), 300);
    };
    powerMonitor.on('resume', scheduleReassert);
    powerMonitor.on('unlock-screen', scheduleReassert);
    screen.on('display-metrics-changed', scheduleReassert);
    screen.on('display-added', scheduleReassert);
    screen.on('display-removed', scheduleReassert);
  }
  // 托盘图标可在「高级设置」关闭：关闭时启动不创建托盘（运行中切换走 IPC 立即应用）
  if (getAdvanced().trayIcon) createTray(windowManager);
  registerShortcuts(windowManager);
  initAutoStart(); // 打包后首次运行默认开启开机自启
  initAutoUpdater(); // 打包后启动 15s 静默检查更新（dev 短路）

  const loginHidden = process.platform === 'darwin' &&
    app.getLoginItemSettings().wasOpenedAtLogin && getAdvanced().autoStartHidden;
  if (pendingShowManager || shouldShowManager(process.argv, !!getVaultPath(), getAdvanced().trayIcon, loginHidden)) {
    windowManager.showMainWindow();
  }
  startupComplete = true;
  // 会话恢复：已设保险库时，重新打开上次退出时开着的便签
  if (getVaultPath()) {
    windowManager.restoreNoteWindows().catch((err) =>
      console.error('[main] 会话恢复失败:', err),
    );
  }

  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window);
  });
});

// 托盘常驻应用：托盘开启时所有窗口关闭不退出，由托盘菜单退出；
// 托盘关闭（高级设置）时没有常驻入口，全部窗口关闭即退出（不做幽灵常驻）
app.on('window-all-closed', () => {
  if (!getAdvanced().trayIcon) app.quit();
});

app.on('before-quit', (event) => {
  if (!windowManager || windowManager.quitting) return;
  event.preventDefault();
  void saveAndQuit(false);
});

async function saveAndQuit(installRequested: boolean): Promise<void> {
  if (quitPending || windowManager.quitting || (installRequested && !reserveUpdateInstall())) return;
  quitPending = true;
  try {
    await windowManager.flushAllNotes();
    const installed = installSavedUpdate(installRequested);
    if (installRequested && !installed) {
      windowManager.noteCloseGuard.resumeAll();
      return;
    }
    windowManager.quitting = true;
    if (!installed) app.quit();
  } catch {
    windowManager.noteCloseGuard.resumeAll();
    windowManager.reportSaveFailure();
  } finally {
    if (installRequested) releaseUpdateInstall();
    quitPending = false;
  }
}

app.on('will-quit', () => {
  unregisterShortcuts();
  stopVaultWatch();
  windowManager?.flushManagerLayout();
  flushWindowState(); // 窗口状态保存有 500ms 防抖，退出前立即落盘避免丢最后一笔
  goProcess.stop();
});

app.on('activate', () => {
  // macOS Dock 点击的惯例是「带回应用窗口」。主窗口的关闭是隐藏不是销毁,
  // 旧逻辑只在 0 窗口时重开——隐藏中的主窗口让 length>0,Dock 点击无反应
  // (onemast 反馈)。activate 是 macOS 语义(Windows 不触发),直接无条件带回。
  windowManager?.showMainWindow();
});
