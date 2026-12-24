import { app, type BrowserWindow } from 'electron';
import { appendFile, rename, stat } from 'node:fs/promises';
import { join } from 'node:path';

const WM_WINDOWPOSCHANGED = 0x0047;
const RETRY_MS = [250, 1000, 3000];
const WINDOW_MS = 10_000;
const LOG_LIMIT = 128 * 1024;

type Trigger = 'create' | 'manual' | 'show' | 'restore' | 'focus' | 'blur' | 'system'
  | 'layer' | 'retry' | 'limited' | 'hook-failed' | 'native' | 'native-unavailable';

// 串行写入，最多保留两份。只允许固定事件名和进程内临时编号，不传笔记 id 或异常文本。
let pending = Promise.resolve();
function logPin(windowId: number, event: Trigger, wanted: boolean, before: boolean, after: boolean, attempt = 0) {
  const line = JSON.stringify({ time: new Date().toISOString(), windowId, event, wanted, before, after, attempt }) + '\n';
  pending = pending.then(async () => {
    const file = join(app.getPath('userData'), 'window-pin.log');
    const size = await stat(file).then(s => s.size, (e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') return 0;
      throw e;
    });
    if (size + Buffer.byteLength(line) > LOG_LIMIT) await rename(file, file + '.1');
    await appendFile(file, line, 'utf8');
  }).catch(() => { /* 诊断写入失败不能影响置顶 */ });
}

/** 每个 Windows 便签独立持有用户意图，系统层级只用于校验。 */
export class WindowsNotePin {
  private timer?: NodeJS.Timeout;
  private reason: Trigger = 'layer';
  private attempts: number[] = [];
  private limited = false;
  private disposed = false;

  private nativeUsed = false;
  private verifying = false;

  constructor(
    private readonly win: BrowserWindow,
    private wanted: boolean,
    private readonly nativePin: (pinned: boolean) => boolean,
  ) {
    const actual = win.isAlwaysOnTop();
    logPin(win.id, 'create', wanted, actual, actual);
    win.on('focus', () => this.schedule('focus'));
    win.on('blur', () => this.schedule('blur'));
    win.on('restore', () => this.schedule('restore'));
    win.on('hide', () => this.cancel());
    win.on('minimize', () => this.cancel());
    win.once('closed', () => this.dispose());
    // 外部 SetWindowPos 不一定触发 Electron 的 always-on-top-changed。
    // HWND 销毁时钩子自动清理。避免在 Win32 消息栈内读写窗口或每帧设置层级。
    try {
      win.hookWindowMessage(WM_WINDOWPOSCHANGED, () => this.schedule('layer'));
    } catch {
      logPin(win.id, 'hook-failed', wanted, actual, actual);
    }
  }

  set(wanted: boolean): void {
    this.wanted = wanted;
    this.cancel();
    this.attempts = [];
    this.limited = false;
    this.apply('manual', 0);
  }

  private apply(event: Trigger, attempt: number): void {
    const win = this.win;
    const before = win.isAlwaysOnTop();
    win.setAlwaysOnTop(this.wanted);
    const after = win.isAlwaysOnTop();
    logPin(win.id, event, this.wanted, before, after, attempt);
    // 管道按 FIFO 执行。用过原生路径的窗口后续手动切换也发送最终选择，
    // 避免已写进管道、尚未执行的旧请求覆盖用户刚刚取消的图钉。
    if (after === this.wanted && !(this.nativeUsed && event === 'manual')) return;
    this.cancel();
    if (this.nativePin(this.wanted)) {
      this.nativeUsed = true;
      this.verifying = true;
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.verifying = false;
        if (this.disposed || win.isDestroyed()) return;
        const actual = win.isAlwaysOnTop();
        logPin(win.id, 'native', this.wanted, after, actual, attempt);
        if (!actual && this.wanted) this.retry(attempt);
      }, 150);
    } else {
      logPin(win.id, 'native-unavailable', this.wanted, after, after, attempt);
      if (this.wanted) this.retry(attempt);
    }
  }

  private retry(attempt: number): void {
    const delay = RETRY_MS[Math.max(0, attempt - 1)];
    if (delay !== undefined) this.schedule('retry', delay);
  }

  private cancel(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.verifying = false;
  }

  dispose(): void {
    this.disposed = true;
    this.cancel();
  }

  private schedule(event: Trigger, delay = 100): void {
    if (this.disposed || !this.wanted) return;
    // 连续移动时合并消息。焦点变化比通用层级消息更利于诊断。
    if (this.timer) {
      if (this.reason === 'layer') this.reason = event;
      return;
    }
    this.reason = event;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.check(this.reason);
    }, delay);
  }

  check(event: Trigger): void {
    const win = this.win;
    if (this.disposed || this.verifying || !this.wanted || win.isDestroyed() || !win.isVisible() || win.isMinimized()) return;
    if (win.isAlwaysOnTop()) {
      // 保留切换前台时的观测值，便于区分置顶丢失与其他置顶窗口遮挡。
      if (event !== 'layer' && event !== 'show') logPin(win.id, event, true, true, true);
      return;
    }

    // 系统拦截、对方持续抢序或本次修复回流的消息共享同一个限额。
    const now = performance.now();
    this.attempts = this.attempts.filter(at => now - at < WINDOW_MS);
    if (this.attempts.length > RETRY_MS.length) {
      if (!this.limited) logPin(win.id, 'limited', true, false, false, this.attempts.length);
      this.limited = true;
      return;
    }
    this.limited = false;
    this.attempts.push(now);
    this.apply(event, this.attempts.length);
  }
}
