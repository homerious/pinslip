import { contextBridge, ipcRenderer } from 'electron';
import { IPC } from '../shared/ipc-channels';
import type { ElectronAPI, ExportImagePayload, GroupState, ResolvedAdvancedSettings, UpdateSnapshot } from '../shared/types';

// preload 是主进程与渲染进程之间的唯一桥梁：
// 这里实现的 ElectronAPI 就是渲染进程能触达主进程的全部能力白名单。
const api: ElectronAPI = {
  getRuntimeInfo: () => ipcRenderer.invoke(IPC.RuntimeInfo),
  onRuntimePortChanged: (cb) => {
    const listener = (_event: Electron.IpcRendererEvent, port: number) => cb(port);
    ipcRenderer.on(IPC.RuntimePortChanged, listener);
    return () => ipcRenderer.removeListener(IPC.RuntimePortChanged, listener);
  },
  createNote: (noteId, folder) => ipcRenderer.invoke(IPC.WindowCreate, noteId, folder),
  takeInitialNoteContent: () => ipcRenderer.invoke(IPC.NoteTakeInitialContent),
  closeNote: (noteId, discard) => ipcRenderer.invoke(IPC.WindowClose, noteId, discard),
  onNoteFlushRequested: (save, resume) => {
    const listener = (_event: Electron.IpcRendererEvent, requestId: number): void => {
      Promise.resolve().then(save).then(
        () => ipcRenderer.send(IPC.NoteFlushResult, requestId, true),
        () => ipcRenderer.send(IPC.NoteFlushResult, requestId, false),
      );
    };
    ipcRenderer.on(IPC.NoteFlush, listener);
    ipcRenderer.on(IPC.NoteResumeEditing, resume);
    ipcRenderer.send(IPC.NoteSaveReady, true);
    return () => {
      ipcRenderer.removeListener(IPC.NoteFlush, listener);
      ipcRenderer.removeListener(IPC.NoteResumeEditing, resume);
      ipcRenderer.send(IPC.NoteSaveReady, false);
    };
  },
  isDevToolsOpen: () => ipcRenderer.invoke(IPC.WindowDevToolsOpen),
  setNotePin: (noteId, pinned) => ipcRenderer.invoke(IPC.WindowSetPin, noteId, pinned),
  onNoteMenuPinChanged: (cb) => {
    const listener = (_e: Electron.IpcRendererEvent, pinned: boolean) => cb(pinned);
    ipcRenderer.on(IPC.NoteMenuPinChanged, listener);
    return () => ipcRenderer.removeListener(IPC.NoteMenuPinChanged, listener);
  },
  setNoteCollapsed: (noteId, collapsed) =>
    ipcRenderer.invoke(IPC.NoteSetCollapsed, noteId, collapsed),
  listWindows: () => ipcRenderer.invoke(IPC.WindowList),
  showMainWindow: () => ipcRenderer.invoke(IPC.MainWindowShow),
  resetManagerLayout: () => ipcRenderer.invoke(IPC.MainWindowResetLayout),
  noteResizeBegin: (noteId) => ipcRenderer.invoke(IPC.NoteResizeBegin, noteId),
  noteResize: (noteId, dx, dy, edge) => ipcRenderer.invoke(IPC.NoteResize, noteId, dx, dy, edge),
  noteResizeEnd: (noteId) => ipcRenderer.invoke(IPC.NoteResizeEnd, noteId),
  chooseVault: () => ipcRenderer.invoke(IPC.SettingsChooseVault),
  openVaultFolder: () => ipcRenderer.invoke(IPC.SettingsOpenVault),
  openTrashFolder: () => ipcRenderer.invoke(IPC.SettingsOpenTrash),
  openNoteFolder: (folder) => ipcRenderer.invoke(IPC.NoteOpenFolder, folder),
  getAutoStart: () => ipcRenderer.invoke(IPC.SettingsGetAutoStart),
  setAutoStart: (enabled) => ipcRenderer.invoke(IPC.SettingsSetAutoStart, enabled),
  getLanguage: () => ipcRenderer.invoke(IPC.SettingsGetLanguage),
  setLanguage: (lang) => ipcRenderer.invoke(IPC.SettingsSetLanguage, lang),
  getAdvanced: () => ipcRenderer.invoke(IPC.SettingsGetAdvanced),
  setAdvanced: (patch) => ipcRenderer.invoke(IPC.SettingsSetAdvanced, patch),
  onLanguageChanged: (cb) => {
    const listener = (_e: Electron.IpcRendererEvent, lang: string): void => cb(lang);
    ipcRenderer.on(IPC.LanguageChanged, listener);
    return () => ipcRenderer.removeListener(IPC.LanguageChanged, listener);
  },
  onAdvancedChanged: (cb) => {
    const listener = (_e: Electron.IpcRendererEvent, advanced: ResolvedAdvancedSettings): void =>
      cb(advanced);
    ipcRenderer.on(IPC.AdvancedChanged, listener);
    return () => ipcRenderer.removeListener(IPC.AdvancedChanged, listener);
  },
  getOsDark: () => ipcRenderer.invoke(IPC.SettingsGetOsDark),
  onOsThemeChanged: (cb) => {
    const listener = (_e: Electron.IpcRendererEvent, osDark: boolean): void => cb(osDark);
    ipcRenderer.on(IPC.OsThemeChanged, listener);
    return () => ipcRenderer.removeListener(IPC.OsThemeChanged, listener);
  },
  desktopNotesHidden: () => ipcRenderer.invoke(IPC.DesktopVisibility),
  toggleDesktopNotes: () => ipcRenderer.invoke(IPC.DesktopToggle),
  onDesktopVisibility: (cb) => {
    const listener = (_e: Electron.IpcRendererEvent, hidden: boolean) => cb(hidden);
    ipcRenderer.on(IPC.DesktopVisibility, listener);
    return () => ipcRenderer.removeListener(IPC.DesktopVisibility, listener);
  },
  notifyNotesChanged: (key) => ipcRenderer.send(IPC.NotesChanged, key),
  onNotesChanged: (cb) => {
    const listener = (_e: Electron.IpcRendererEvent, key?: string): void => cb(key);
    ipcRenderer.on(IPC.NotesChanged, listener);
    return () => ipcRenderer.removeListener(IPC.NotesChanged, listener);
  },
  getGroupState: (noteId) => ipcRenderer.invoke(IPC.GroupGetState, noteId),
  onGroupHover: (cb) => {
    const listener = (_e: Electron.IpcRendererEvent, active: boolean): void => cb(active);
    ipcRenderer.on(IPC.GroupHover, listener);
    return () => ipcRenderer.removeListener(IPC.GroupHover, listener);
  },
  onGroupState: (cb) => {
    const listener = (_e: Electron.IpcRendererEvent, state: GroupState | null): void => cb(state);
    ipcRenderer.on(IPC.GroupState, listener);
    return () => ipcRenderer.removeListener(IPC.GroupState, listener);
  },
  groupDragBegin: (noteId) => ipcRenderer.invoke(IPC.GroupDragBegin, noteId),
  groupDragEnd: (noteId) => ipcRenderer.invoke(IPC.GroupDragEnd, noteId),
  groupRename: (noteId, name) => ipcRenderer.invoke(IPC.GroupRename, noteId, name),
  groupDissolve: (noteId) => ipcRenderer.invoke(IPC.GroupDissolve, noteId),
  checkUpdate: () => ipcRenderer.invoke(IPC.UpdateCheck),
  setUpdateMode: (mode) => ipcRenderer.invoke(IPC.UpdateSetMode, mode),
  downloadUpdate: () => ipcRenderer.invoke(IPC.UpdateDownload),
  installUpdate: () => ipcRenderer.invoke(IPC.UpdateInstall),
  getUpdateState: () => ipcRenderer.invoke(IPC.UpdateGetState),
  onUpdateState: (cb) => {
    const listener = (_e: Electron.IpcRendererEvent, snapshot: UpdateSnapshot): void => cb(snapshot);
    ipcRenderer.on(IPC.UpdateState, listener);
    return () => ipcRenderer.removeListener(IPC.UpdateState, listener);
  },
  openDownloadPage: () => ipcRenderer.invoke(IPC.UpdateOpenDownload),
  openWebsite: (page) => ipcRenderer.invoke(IPC.OpenWebsite, page),
  exportNoteImage: (payload) => ipcRenderer.invoke(IPC.ExportImage, payload),
  onExportPayload: (cb) => {
    const listener = (_e: Electron.IpcRendererEvent, payload: ExportImagePayload): void =>
      cb(payload);
    ipcRenderer.on(IPC.ExportPayload, listener);
    return () => ipcRenderer.removeListener(IPC.ExportPayload, listener);
  },
  exportReady: (height) => ipcRenderer.send(IPC.ExportReady, height),
  exportViewReady: () => ipcRenderer.send(IPC.ExportViewReady),
};

contextBridge.exposeInMainWorld('api', api);
