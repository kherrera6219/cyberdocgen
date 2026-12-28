import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type {
  ElectronAPI,
  ElectronAppInfo,
  ElectronBackendStatus,
  ElectronRendererEventPayloads,
} from '../shared/types/electron.js';

function onRendererEvent<K extends keyof ElectronRendererEventPayloads>(
  channel: K,
  callback: (payload: ElectronRendererEventPayloads[K]) => void,
): () => void {
  const listener = (_event: IpcRendererEvent, payload: ElectronRendererEventPayloads[K]) => {
    callback(payload);
  };

  ipcRenderer.on(channel, listener);
  return () => {
    ipcRenderer.removeListener(channel, listener);
  };
}

const electronAPI: ElectronAPI = {
  readFile: (filePath: string) => ipcRenderer.invoke('read-file', filePath) as Promise<string>,
  writeFile: (filePath: string, data: string) =>
    ipcRenderer.invoke('write-file', filePath, data) as Promise<void>,
  getAppInfo: () => ipcRenderer.invoke('get-app-info') as Promise<ElectronAppInfo>,
  selectBackupDestination: (defaultPath?: string) =>
    ipcRenderer.invoke('select-backup-destination', defaultPath) as Promise<string | null>,
  selectRestoreSource: () => ipcRenderer.invoke('select-restore-source') as Promise<string | null>,
  onMenuNewDocument: (callback: () => void) =>
    onRendererEvent('menu-new-document', () => callback()),
  onMenuSettings: (callback: () => void) =>
    onRendererEvent('menu-settings', () => callback()),
  onMenuBackupDatabase: (callback: (filePath: string) => void) =>
    onRendererEvent('menu-backup-database', callback),
  onMenuRestoreDatabase: (callback: (filePath: string) => void) =>
    onRendererEvent('menu-restore-database', callback),
  onMenuDatabaseInfo: (callback: () => void) =>
    onRendererEvent('menu-database-info', () => callback()),
  onUpdateAvailable: (callback: (info: unknown) => void) =>
    onRendererEvent('update-available', callback),
  onUpdateDownloadProgress: (callback: (progress: unknown) => void) =>
    onRendererEvent('update-download-progress', callback),
  onUpdateDownloaded: (callback: (info: unknown) => void) =>
    onRendererEvent('update-downloaded', callback),
  onUpdateError: (callback: (message: string) => void) =>
    onRendererEvent('update-error', callback),
  onBackendStatus: (callback: (status: ElectronBackendStatus) => void) =>
    onRendererEvent('backend-status', callback),
  // Window controls
  minimizeWindow: () => ipcRenderer.send('window-minimize'),
  maximizeWindow: () => ipcRenderer.send('window-maximize'),
  closeWindow: () => ipcRenderer.send('window-close'),
};

contextBridge.exposeInMainWorld('electronAPI', electronAPI);
