import { app, BrowserWindow } from 'electron';
import electronUpdater, { type BaseUpdater } from 'electron-updater';
import { IPC } from '../shared/ipc-channels';
import type { UpdateSnapshot, UpdateState } from '../shared/types';
import { tMain } from './i18n';
import { getUpdateMode, setUpdateMode } from './settings';

const GITHUB_FEED = { provider: 'github' as const, owner: 'homerious', repo: 'pinslip' };
const MIRROR_FEED = { provider: 'generic' as const, url: 'https://pinslip-1256167691.cos.ap-guangzhou.myqcloud.com/' };
type Feed = typeof GITHUB_FEED | typeof MIRROR_FEED;
type CheckResult = NonNullable<Awaited<ReturnType<BaseUpdater['checkForUpdates']>>>;
interface Candidate { feed: Feed; result: CheckResult }
interface CheckTask { background: boolean; discarded: boolean; done?: Promise<void> }
interface DownloadTask { automatic: boolean; cancelled: boolean; result: CheckResult; done?: Promise<void> }

let updater: BaseUpdater | undefined;
let startupTimer: ReturnType<typeof setTimeout> | undefined;
let checking: CheckTask | undefined;
let downloading: DownloadTask | undefined;
let candidate: Candidate | undefined;
let downloadedVersion: string | undefined;
let installReserved = false;
let state: UpdateState = { status: 'idle' };

export function getUpdateState(): UpdateSnapshot {
  const support = updater ? 'available' : app.isPackaged ? 'external' : 'development';
  return { mode: getUpdateMode(), support, state };
}

function setState(next: UpdateState): void {
  state = next;
  const snapshot = getUpdateState();
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(IPC.UpdateState, snapshot);
  }
}

function reportError(error: unknown): void {
  const message = error instanceof Error && error.message ? error.message : tMain('update.genericError');
  setState({ status: 'error', message });
}

export function changeUpdateMode(mode: unknown): void {
  if (!updater) return;
  setUpdateMode(mode);
  const current = getUpdateMode();
  if (current === 'manual') {
    clearTimeout(startupTimer);
    startupTimer = undefined;
    if (checking?.background) checking.discarded = true;
  }
  if (current !== 'automatic' && downloading?.automatic) {
    downloading.cancelled = true;
    downloading.result.cancellationToken?.cancel();
  }
  setState(state);
}

async function checkFeed(client: BaseUpdater, feed: Feed): Promise<Candidate> {
  client.setFeedURL(feed);
  const result = await client.checkForUpdates();
  if (!result) throw new Error(tMain('update.hintExternal'));
  return { feed, result };
}

async function runCheck(client: BaseUpdater, task: CheckTask): Promise<void> {
  let autoDownload = false;
  try {
    let found: Candidate;
    try {
      found = await checkFeed(client, GITHUB_FEED);
    } catch {
      if (task.discarded) return;
      found = await checkFeed(client, MIRROR_FEED);
    }
    if (task.discarded) return;
    const version = found.result.updateInfo.version;
    if (found.result.isUpdateAvailable) {
      candidate = found;
      if (downloadedVersion === version) {
        setState({ status: 'downloaded', version });
      } else {
        setState({ status: 'available', version });
        autoDownload = getUpdateMode() === 'automatic';
      }
    } else {
      candidate = undefined;
      setState({ status: 'latest', version });
    }
  } catch (error) {
    if (!task.discarded && !task.background) reportError(error);
  } finally {
    checking = undefined;
  }
  if (autoDownload) await startDownload(true);
}

function startCheck(background: boolean): Promise<void> | undefined {
  if (!updater || downloading || installReserved) return;
  if (checking) {
    if (background) return;
    if (checking.discarded) return checking.done?.then(() => startCheck(false));
    checking.background = false;
    setState({ status: 'checking' });
    return checking.done;
  }
  const task: CheckTask = { background, discarded: false };
  checking = task;
  if (!background) setState({ status: 'checking' });
  task.done = runCheck(updater, task);
  return task.done;
}

export async function checkForUpdate(): Promise<void> {
  clearTimeout(startupTimer);
  startupTimer = undefined;
  await startCheck(false);
}

async function runDownload(client: BaseUpdater, target: Candidate, task: DownloadTask): Promise<void> {
  const version = target.result.updateInfo.version;
  try {
    try {
      await client.downloadUpdate(task.automatic ? task.result.cancellationToken : undefined);
    } catch (error) {
      if (task.cancelled || target.feed === MIRROR_FEED) throw error;
      candidate = undefined;
      const mirror = await checkFeed(client, MIRROR_FEED);
      if (task.cancelled) return;
      if (!mirror.result.isUpdateAvailable || mirror.result.updateInfo.version !== version) throw error;
      candidate = mirror;
      task.result = mirror.result;
      await client.downloadUpdate(task.automatic ? task.result.cancellationToken : undefined);
    }
    // 取消与写入缓存可能同时完成。下载成功的包仍可由用户主动安装。
    downloadedVersion = version;
    setState({ status: 'downloaded', version });
  } catch (error) {
    if (!task.cancelled) reportError(error);
  } finally {
    downloading = undefined;
    if (task.cancelled && downloadedVersion !== version) {
      setState(candidate ? { status: 'available', version } : { status: 'idle' });
    }
  }
}

function startDownload(automatic: boolean): Promise<void> | undefined {
  if (downloading) return downloading.done;
  if (!updater || !candidate || checking || state.status !== 'available') return;
  downloadedVersion = undefined;
  const task: DownloadTask = { automatic, cancelled: false, result: candidate.result };
  downloading = task;
  setState({ status: 'downloading', percent: 0 });
  task.done = runDownload(updater, candidate, task);
  return task.done;
}

export async function downloadUpdate(): Promise<void> {
  await startDownload(false);
}

function canInstallUpdate(): boolean {
  return !!updater && !checking && !downloading && state.status === 'downloaded';
}

export function reserveUpdateInstall(): boolean {
  if (!canInstallUpdate() || installReserved) return false;
  installReserved = true;
  return true;
}

export function releaseUpdateInstall(): void {
  installReserved = false;
}

/** 只由应用退出流程调用。便签保存成功后同步决定是否启动安装。 */
export function installSavedUpdate(explicit: boolean): boolean {
  if (!updater || !canInstallUpdate() || (!explicit && getUpdateMode() !== 'automatic')) return false;
  let installError: unknown;
  const captureError = (error: Error) => { installError = error; };
  updater.once('error', captureError);
  try {
    // 由库安排安装成功后的退出。遇到同步安装错误时，库会重置自身状态以便重试。
    updater.quitAndInstall(!explicit, explicit);
    if (!installError) return true;
    reportError(installError);
  } catch (error) {
    reportError(error);
  } finally {
    updater.removeListener('error', captureError);
  }
  return false;
}

export function initAutoUpdater(): void {
  if (!app.isPackaged || updater) return;
  // 当前 macOS 发行版仅提供未签名的 DMG，原生应用内更新需要签名和 ZIP。
  const client = electronUpdater.autoUpdater;
  const supported = client instanceof electronUpdater.NsisUpdater || client instanceof electronUpdater.DebUpdater
    || (client instanceof electronUpdater.AppImageUpdater && !!process.env.APPIMAGE);
  if (!supported) return;
  updater = client;
  client.autoDownload = false;
  client.autoInstallOnAppQuit = false;
  // 检查与下载错误由调用中的 Promise 处理。保留监听以满足 EventEmitter 的错误契约。
  client.on('error', () => {});
  client.on('download-progress', progress => {
    if (downloading && !downloading.cancelled) {
      setState({ status: 'downloading', percent: Math.round(progress.percent) });
    }
  });
  if (getUpdateMode() !== 'manual') {
    startupTimer = setTimeout(() => {
      startupTimer = undefined;
      if (getUpdateMode() !== 'manual') void startCheck(true);
    }, 15_000);
  }
}
