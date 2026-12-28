import type {
  ElectronAPI as CanonicalElectronAPI,
  ElectronAppInfo,
  ElectronBackendStatus,
  ElectronRendererEventPayloads,
} from '@shared/types/electron';

export type {
  CanonicalElectronAPI as ElectronAPI,
  ElectronAppInfo,
  ElectronBackendStatus,
  ElectronRendererEventPayloads,
};

declare global {
  type ElectronAPI = CanonicalElectronAPI;

  interface Window {
    electronAPI?: ElectronAPI;
  }
}
