/**
 * Canonical Electron IPC Contract
 *
 * Shared between:
 * - electron/preload.ts (implementation exposed via contextBridge)
 * - client/src/types/electron.d.ts (renderer global Window.electronAPI typing)
 * - electron/main.ts (IPC handlers & event emitters)
 */

export interface ElectronAppInfo {
  version: string;
  userDataPath: string;
  exportsPath: string;
  platform: string;
}

export interface ElectronBackendStatus {
  status: 'starting' | 'ready' | 'crashed' | 'restarting' | 'failed';
  port?: number;
  exitCode?: number | null;
  attempt?: number;
  maxAttempts?: number;
  message?: string;
}

export type ElectronRendererEventPayloads = {
  'menu-new-document': void;
  'menu-settings': void;
  'menu-backup-database': string;
  'menu-restore-database': string;
  'menu-database-info': void;
  'update-available': unknown;
  'update-download-progress': unknown;
  'update-downloaded': unknown;
  'update-error': string;
  'backend-status': ElectronBackendStatus;
};

export interface ElectronAPI {
  readFile(filePath: string): Promise<string>;
  writeFile(filePath: string, data: string): Promise<void>;
  getAppInfo(): Promise<ElectronAppInfo>;
  selectBackupDestination(defaultPath?: string): Promise<string | null>;
  selectRestoreSource(): Promise<string | null>;
  onMenuNewDocument(callback: () => void): () => void;
  onMenuSettings(callback: () => void): () => void;
  onMenuBackupDatabase(callback: (filePath: string) => void): () => void;
  onMenuRestoreDatabase(callback: (filePath: string) => void): () => void;
  onMenuDatabaseInfo(callback: () => void): () => void;
  onUpdateAvailable(callback: (info: unknown) => void): () => void;
  onUpdateDownloadProgress(callback: (progress: unknown) => void): () => void;
  onUpdateDownloaded(callback: (info: unknown) => void): () => void;
  onUpdateError(callback: (message: string) => void): () => void;
  onBackendStatus(callback: (status: ElectronBackendStatus) => void): () => void;
  minimizeWindow(): void;
  maximizeWindow(): void;
  closeWindow(): void;
}
