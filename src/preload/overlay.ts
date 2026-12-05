import { contextBridge, ipcRenderer } from 'electron'
import { IpcChannel } from '../shared/types'
import type { AppState, DictationSettings, HandsFreeCommand, OverlayConfig } from '../shared/types'

const overlayApi = {
  onStateChange: (callback: (state: AppState) => void): void => {
    ipcRenderer.on(IpcChannel.OverlayState, (_event, state: AppState) => callback(state))
  },
  onAudioLevel: (callback: (level: number) => void): void => {
    ipcRenderer.on(IpcChannel.AudioLevel, (_event, level: number) => callback(level))
  },
  onDownloadProgress: (callback: (percent: number) => void): void => {
    ipcRenderer.on(IpcChannel.ModelDownloadProgress, (_event, percent: number) => callback(percent))
  },
  onConfig: (callback: (config: OverlayConfig) => void): void => {
    ipcRenderer.on(IpcChannel.OverlayConfig, (_event, config: OverlayConfig) => callback(config))
  }
}

const recorderApi = {
  onToggle: (callback: (action: 'start' | 'stop') => void): void => {
    ipcRenderer.on(IpcChannel.ToggleDictation, (_event, action: 'start' | 'stop') => callback(action))
  },
  getMicrophoneDeviceId: async (): Promise<string | null> => {
    const settings = (await ipcRenderer.invoke(IpcChannel.GetSettings)) as DictationSettings
    return settings.microphoneDeviceId
  },
  sendRecordingStopped: (audio: ArrayBuffer): void => {
    ipcRenderer.send(IpcChannel.RecordingStopped, audio)
  },
  sendRecordingError: (message: string): void => {
    ipcRenderer.send(IpcChannel.RecordingError, message)
  },
  onHandsFreeMode: (callback: (command: HandsFreeCommand) => void): void => {
    ipcRenderer.on(IpcChannel.HandsFreeMode, (_event, command: HandsFreeCommand) => callback(command))
  },
  onHandsFreeFinish: (callback: () => void): void => {
    ipcRenderer.on(IpcChannel.HandsFreeFinish, () => callback())
  },
  checkWakePhrase: (wav: ArrayBuffer, voiceAboveNoiseDb: number | null): Promise<boolean> =>
    ipcRenderer.invoke(IpcChannel.HandsFreeCheckWake, wav, voiceAboveNoiseDb),
  checkStopPhrase: (wav: ArrayBuffer, voiceAboveNoiseDb: number | null): Promise<boolean> =>
    ipcRenderer.invoke(IpcChannel.HandsFreeCheckStop, wav, voiceAboveNoiseDb),
  sendHandsFreeHearing: (hearing: boolean): void => {
    ipcRenderer.send(IpcChannel.HandsFreeHearing, hearing)
  },
  sendHandsFreeAudio: (wav: ArrayBuffer): void => {
    ipcRenderer.send(IpcChannel.HandsFreeAudio, wav)
  }
}

contextBridge.exposeInMainWorld('overlayApi', overlayApi)
contextBridge.exposeInMainWorld('recorderApi', recorderApi)

export type OverlayApi = typeof overlayApi
export type RecorderApi = typeof recorderApi
