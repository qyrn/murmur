import { app, BrowserWindow, Tray, Menu, nativeImage, ipcMain, session } from 'electron'
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { getActiveWindow } from './activeWindow'
import { primaryWorkArea } from './displayGeometry'
import { registerGlobalHotkey, releaseGlobalHotkeyOnQuit, unregisterGlobalHotkey } from './globalHotkey'
import { applyLaunchAtStartup } from './launchAtStartup'
import { launcherPath } from './launcherPath'
import { withoutInheritedFds } from './withoutInheritedFds'
import { initFileLogging } from './logger'
import { checkForUpdatesAtLaunch, checkForUpdatesManually, supportsAutoUpdate } from './updater'
import {
  loadSettings,
  saveSettings,
  loadDictionary,
  saveDictionary,
  loadShortcuts,
  saveShortcuts
} from './settingsStore'
import { loadHistory, appendHistoryEntry, updateHistoryText } from './historyStore'
import { captureScreenshots, prepareScreenshotSwitches } from './screenshotMode'
import { watchFullscreenApps } from './fullscreenGuard'
import { ensureWhisperServer, isServerOnCpu, restartWhisperServerOnCpu, stopWhisperServer } from './whisperServer'
import {
  hasFailedDictation,
  loadLatestFailedDictation,
  removeFailedDictation,
  saveFailedDictation,
  type DictationKind
} from './failedDictations'
import { downloadModel, findModelFile, installedModels } from './modelStore'
import { transcribeAudio, transcribeHandsFreeAudio, transcribeVoiceCommand } from './transcribe'
import type { DictationVocabulary } from './transcribe'
import { containsStopPhrase, containsWakePhrase, resemblesCommand } from './voiceCommands'
import { removeHallucinations } from './hallucinationFilter'
import { recordCommandAttempt } from './commandLog'
import { pasteIntoActiveWindow } from './textInjector'
import { convertToWav16kMono } from './audioConvert'
import { applyInterfaceLanguage, interfaceLanguage, t } from './interfaceLanguage'
import {
  IpcChannel,
  type AppState,
  type DictationSettings,
  type HandsFreeActivity,
  type HandsFreeMode,
  type HandsFreeStatus,
  type OverlayPosition
} from '../shared/types'

const XWAYLAND_OZONE_SWITCH = '--ozone-platform=x11'
const MAX_CORRECTED_TEXT_LENGTH = 20000

const needsXwaylandRelaunch = process.platform === 'linux' && !process.argv.includes(XWAYLAND_OZONE_SWITCH)

const isPrimaryInstance = !needsXwaylandRelaunch && app.requestSingleInstanceLock()

if (needsXwaylandRelaunch) {
  spawn(...withoutInheritedFds(launcherPath, [...process.argv.slice(1), XWAYLAND_OZONE_SWITCH]), {
    cwd: '/',
    detached: true,
    stdio: 'ignore'
  }).unref()
}
if (!isPrimaryInstance) {
  app.exit(0)
}

if (process.platform === 'linux') {
  app.disableHardwareAcceleration()
}

if (isPrimaryInstance) {
  initFileLogging()
}

if (process.env['MURMUR_SCREENSHOT']) {
  prepareScreenshotSwitches()
}

process.on('uncaughtException', (err) => {
  console.error('[debug] uncaughtException', err)
})
process.on('unhandledRejection', (err) => {
  console.error('[debug] unhandledRejection', err)
})
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => app.quit())
}
app.on('before-quit', () => {
  console.error('[debug] before-quit', new Error('stack').stack)
})
app.on('render-process-gone', (_event, contents, details) => {
  console.error('[debug] render-process-gone', contents.getURL(), details)
})
app.on('child-process-gone', (_event, details) => {
  console.error('[debug] child-process-gone', details)
})

let tray: Tray | null = null
let settingsWindow: BrowserWindow | null = null
let overlayWindow: BrowserWindow | null = null
let appState: AppState = 'idle'
let fullscreenAppActive = false
let hotkeyRegistered = false
let handsFreeMode: HandsFreeMode = 'off'
let handsFreeDictating = false
let hotkeyStartedFromOpenMicrophone = false
let handsFreeHearing = false
let lastHeardCommand: string | null = null
let settings: DictationSettings = loadSettings()
let recordingStartedAt: number | null = null

const overlayVisibleStates: ReadonlySet<AppState> = new Set([
  'recording',
  'transcribing',
  'loading-model',
  'downloading-model',
  'error'
])

const trayIconFor: Record<AppState, string> = {
  idle: 'idle.png',
  'loading-model': 'transcribing.png',
  'downloading-model': 'transcribing.png',
  recording: 'recording.png',
  transcribing: 'transcribing.png',
  error: 'error.png'
}

function resourcesRoot(): string {
  return app.isPackaged ? process.resourcesPath : join(__dirname, '../../resources')
}

function trayIconPath(): string {
  const fileName = appState === 'idle' && handsFreeMode === 'standby' ? 'listening.png' : trayIconFor[appState]
  return join(resourcesRoot(), 'tray', fileName)
}

function refreshTrayIcon(): void {
  tray?.setImage(nativeImage.createFromPath(trayIconPath()))
}

function appIconPath(): string {
  return join(resourcesRoot(), process.platform === 'win32' ? 'icon.ico' : 'icon.png')
}

function setAppState(state: AppState): void {
  console.log(`[debug] setAppState(${state})`)
  appState = state
  if (state === 'idle') {
    syncHotkeyWithFullscreen()
  }
  syncHandsFree()
  refreshTrayIcon()
  tray?.setToolTip(`murmur : ${state}`)
  overlayWindow?.webContents.send(IpcChannel.OverlayState, state)
  if (overlayVisibleStates.has(state)) {
    if (overlayWindow) {
      placeOverlay(overlayWindow, settings.overlayPosition)
      overlayWindow.setAlwaysOnTop(true, 'screen-saver')
      overlayWindow.showInactive()
      overlayWindow.setIgnoreMouseEvents(true)
    }
  } else {
    overlayWindow?.hide()
  }
}

const OVERLAY_WIDTH = 220
const OVERLAY_HEIGHT = 64
const OVERLAY_MARGIN = 64

function overlayCoords(position: OverlayPosition): { x: number; y: number } {
  const workArea = primaryWorkArea()
  const centerX = Math.round(workArea.x + (workArea.width - OVERLAY_WIDTH) / 2)
  switch (position) {
    case 'bottom-left':
      return { x: workArea.x + OVERLAY_MARGIN, y: workArea.y + workArea.height - OVERLAY_HEIGHT - OVERLAY_MARGIN }
    case 'bottom-right':
      return {
        x: workArea.x + workArea.width - OVERLAY_WIDTH - OVERLAY_MARGIN,
        y: workArea.y + workArea.height - OVERLAY_HEIGHT - OVERLAY_MARGIN
      }
    case 'top-center':
      return { x: centerX, y: workArea.y + OVERLAY_MARGIN }
    case 'bottom-center':
    default:
      return { x: centerX, y: workArea.y + workArea.height - OVERLAY_HEIGHT - OVERLAY_MARGIN }
  }
}

function placeOverlay(win: BrowserWindow, position: OverlayPosition): void {
  win.setBounds({ ...overlayCoords(position), width: OVERLAY_WIDTH, height: OVERLAY_HEIGHT })
  win.setIgnoreMouseEvents(true)
}

function pushOverlayConfig(): void {
  overlayWindow?.webContents.send(IpcChannel.OverlayConfig, {
    accentColor: settings.accentColor,
    showWaveform: settings.showWaveform,
    language: interfaceLanguage()
  })
}

function createOverlayWindow(): BrowserWindow {
  const { x, y } = overlayCoords(settings.overlayPosition)

  const win = new BrowserWindow({
    width: OVERLAY_WIDTH,
    height: OVERLAY_HEIGHT,
    x,
    y,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    movable: false,
    hasShadow: false,
    focusable: false,
    show: false,
    webPreferences: {
      preload: join(__dirname, '../preload/overlay.mjs'),
      sandbox: false,
      backgroundThrottling: false
    }
  })
  win.setAlwaysOnTop(true, 'screen-saver')
  win.setIgnoreMouseEvents(true)
  win.webContents.on('did-fail-load', (_event, errorCode, errorDescription) => {
    console.error(`[overlay] did-fail-load ${errorCode} ${errorDescription}`)
  })
  win.webContents.on('render-process-gone', (_event, details) => {
    console.error('[overlay] render-process-gone', details)
  })
  win.webContents.on('console-message', (event) => {
    if (event.level === 'error' || event.level === 'warning') {
      console.error(`[overlay] ${event.message}`)
    }
  })
  win.webContents.on('did-finish-load', () => {
    pushOverlayConfig()
    win.webContents.send(IpcChannel.OverlayState, appState)
    syncHandsFree(true)
  })
  if (process.env['ELECTRON_RENDERER_URL']) {
    win.loadURL(`${process.env['ELECTRON_RENDERER_URL']}/overlay/index.html`)
  } else {
    win.loadFile(join(__dirname, '../renderer/overlay/index.html'))
  }
  return win
}

function createSettingsWindow(): void {
  if (settingsWindow) {
    settingsWindow.focus()
    return
  }
  settingsWindow = new BrowserWindow({
    width: 700,
    height: 780,
    title: t('window.title'),
    icon: appIconPath(),
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: false,
    webPreferences: {
      preload: join(__dirname, '../preload/settings.mjs'),
      sandbox: false
    }
  })
  if (process.env['ELECTRON_RENDERER_URL']) {
    settingsWindow.loadURL(`${process.env['ELECTRON_RENDERER_URL']}/settings/index.html`)
  } else {
    settingsWindow.loadFile(join(__dirname, '../renderer/settings/index.html'))
  }
  settingsWindow.on('closed', () => {
    settingsWindow = null
  })
}

function showTransientError(): void {
  setAppState('error')
  setTimeout(() => setAppState('idle'), 2000)
}

async function downloadSelectedModel(): Promise<boolean> {
  setAppState('downloading-model')
  overlayWindow?.webContents.send(IpcChannel.ModelDownloadProgress, 0)
  try {
    await downloadModel(settings.model, (percent) => {
      overlayWindow?.webContents.send(IpcChannel.ModelDownloadProgress, percent)
      tray?.setToolTip(`murmur : ${settings.model} ${percent}%`)
    })
    console.log(`[debug] modèle ${settings.model} téléchargé`)
    setAppState('idle')
    return true
  } catch (err) {
    console.error(`[debug] échec du téléchargement du modèle ${settings.model} :`, err)
    showTransientError()
    return false
  }
}

async function toggleDictation(): Promise<void> {
  if (appState === 'idle' && !findModelFile(settings.model)) {
    if (await downloadSelectedModel()) {
      void startWhisperServerAtLaunch()
    }
    return
  }
  if (appState === 'idle') {
    hotkeyStartedFromOpenMicrophone = handsFreeMode !== 'off'
    try {
      setAppState('loading-model')
      await ensureWhisperServer(settings.model)
      setAppState('recording')
      recordingStartedAt = Date.now()
      overlayWindow?.webContents.send(IpcChannel.ToggleDictation, 'start')
    } catch (err) {
      console.error(err)
      showTransientError()
    }
    return
  }

  if (appState === 'recording') {
    const channel = handsFreeDictating ? IpcChannel.HandsFreeFinish : IpcChannel.ToggleDictation
    overlayWindow?.webContents.send(channel, 'stop')
  }
}

function desiredHandsFreeMode(): HandsFreeMode {
  if (fullscreenAppActive || appState !== 'idle') {
    return 'off'
  }
  if (settings.handsFreeEnabled) {
    return 'standby'
  }
  return settings.keepMicrophoneOpen ? 'ready' : 'off'
}

function handsFreeActivity(): HandsFreeActivity {
  if (!settings.handsFreeEnabled) {
    return 'disabled'
  }
  if (handsFreeDictating) {
    return 'dictating'
  }
  if (handsFreeMode === 'off') {
    return 'paused'
  }
  return handsFreeHearing ? 'hearing' : 'standby'
}

function handsFreeStatus(): HandsFreeStatus {
  return { activity: handsFreeActivity(), lastHeard: lastHeardCommand }
}

function publishHandsFreeStatus(): void {
  settingsWindow?.webContents.send(IpcChannel.HandsFreeStatus, handsFreeStatus())
}

function hotkeyIsRecordingFromHandsFreeStream(): boolean {
  return hotkeyStartedFromOpenMicrophone && (appState === 'loading-model' || appState === 'recording')
}

function syncHandsFree(force = false): void {
  if (handsFreeDictating || hotkeyIsRecordingFromHandsFreeStream()) {
    return
  }
  const mode = desiredHandsFreeMode()
  if (mode === handsFreeMode && !force) {
    return
  }
  handsFreeMode = mode
  handsFreeHearing = false
  overlayWindow?.webContents.send(IpcChannel.HandsFreeMode, {
    mode,
    silenceSeconds: settings.handsFreeSilenceSeconds
  })
  refreshTrayIcon()
  publishHandsFreeStatus()
}

function roundedDecibels(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value * 10) / 10 : null
}

interface HeardCommand {
  text: string
  recognized: boolean
}

async function listenForCommand(
  command: 'start' | 'stop',
  wav: ArrayBuffer,
  voiceAboveNoiseDb: number | null,
  matches: (text: string) => boolean
): Promise<HeardCommand> {
  let raw = ''
  try {
    raw = (await transcribeVoiceCommand(wav)).trim()
  } catch (err) {
    console.error('[mains libres] transcription de commande impossible', err)
  }
  const text = removeHallucinations(raw).trim()
  const recognized = matches(text)
  if (recognized || resemblesCommand(text)) {
    recordCommandAttempt({ timestamp: Date.now(), command, heard: raw, recognized, voiceAboveNoiseDb })
  }
  return { text, recognized }
}

async function checkWakePhrase(wav: ArrayBuffer, voiceAboveNoiseDb: number | null): Promise<boolean> {
  if (desiredHandsFreeMode() !== 'standby') {
    return false
  }
  const heard = await listenForCommand('start', wav, voiceAboveNoiseDb, containsWakePhrase)
  if (heard.text.length > 0) {
    lastHeardCommand = heard.text
    publishHandsFreeStatus()
  }
  if (!heard.recognized || desiredHandsFreeMode() !== 'standby') {
    return false
  }
  console.log('[mains libres] murmur start entendu')
  handsFreeDictating = true
  recordingStartedAt = Date.now()
  setAppState('recording')
  publishHandsFreeStatus()
  return true
}

async function checkStopPhrase(wav: ArrayBuffer, voiceAboveNoiseDb: number | null): Promise<boolean> {
  if (!handsFreeDictating) {
    return false
  }
  return (await listenForCommand('stop', wav, voiceAboveNoiseDb, containsStopPhrase)).recognized
}

function loadVocabulary(): DictationVocabulary {
  return {
    dictionary: loadDictionary(),
    shortcuts: loadShortcuts(),
    recentDictations: loadHistory().map((entry) => entry.text)
  }
}

async function handleRecordingStopped(audio: ArrayBuffer): Promise<void> {
  setAppState('transcribing')
  let wav: ArrayBuffer
  try {
    const audioBuffer = Buffer.from(audio)
    const source = audioBuffer.subarray(0, 4).toString('latin1') === 'RIFF' ? 'flux mains libres' : 'micro dédié'
    console.log(`[debug] audio recu du renderer (${source}) : ${audioBuffer.byteLength} octets`)
    const converted = await convertToWav16kMono(audioBuffer)
    console.log(`[debug] wav converti : ${converted.byteLength} octets`)
    wav = converted.buffer.slice(converted.byteOffset, converted.byteOffset + converted.byteLength) as ArrayBuffer
  } catch (err) {
    console.error(err)
    showTransientError()
    return
  }
  return completeDictation(wav, 'dictation', null)
}

function handleHandsFreeAudio(wav: ArrayBuffer): Promise<void> {
  handsFreeDictating = false
  console.log(`[mains libres] audio recu : ${wav.byteLength} octets`)
  return completeDictation(wav, 'handsfree', null)
}

function transcribeByKind(wav: ArrayBuffer, kind: DictationKind): Promise<string> {
  const vocabulary = loadVocabulary()
  return kind === 'handsfree' ? transcribeHandsFreeAudio(wav, vocabulary) : transcribeAudio(wav, vocabulary)
}

async function transcribeWithCpuFallback(wav: ArrayBuffer, kind: DictationKind): Promise<string> {
  try {
    await ensureWhisperServer(settings.model)
    return await transcribeByKind(wav, kind)
  } catch (err) {
    if (isServerOnCpu()) {
      throw err
    }
    console.error('[debug] transcription GPU échouée, repli sur le CPU :', err)
    await restartWhisperServerOnCpu(settings.model)
    return transcribeByKind(wav, kind)
  }
}

function keepFailedDictation(wav: ArrayBuffer, kind: DictationKind): void {
  try {
    console.error(`[debug] dictée ratée gardée : ${saveFailedDictation(wav, kind)}`)
    refreshTrayMenu()
  } catch (err) {
    console.error('[debug] impossible de garder la dictée ratée :', err)
  }
}

async function completeDictation(wav: ArrayBuffer, kind: DictationKind, retriedPath: string | null): Promise<void> {
  try {
    setAppState('transcribing')
    const text = await transcribeWithCpuFallback(wav, kind)
    console.log(`[debug] texte transcrit : ${text.length} caractères`)

    const trimmed = text.trim()
    const durationMs = recordingStartedAt ? Date.now() - recordingStartedAt : 0
    recordingStartedAt = null
    const appName = trimmed.length > 0 ? ((await getActiveWindow())?.appName ?? 'Inconnue') : null

    if (settings.autoPaste && trimmed.length > 0) {
      await pasteIntoActiveWindow(`${trimmed} `)
      console.log('[debug] pasteIntoActiveWindow termine')
    } else {
      console.log('[debug] pas de collage : autoPaste=', settings.autoPaste, 'texte vide=', trimmed.length === 0)
    }

    if (appName !== null) {
      appendHistoryEntry({
        timestamp: Date.now(),
        wordCount: trimmed.split(/\s+/).filter(Boolean).length,
        durationMs,
        appName,
        text: trimmed
      })
    }
    if (retriedPath !== null) {
      removeFailedDictation(retriedPath)
      refreshTrayMenu()
    }
  } catch (err) {
    console.error(err)
    if (retriedPath === null) {
      keepFailedDictation(wav, kind)
    }
    showTransientError()
    return
  }
  setAppState('idle')
}

async function retryFailedDictation(): Promise<void> {
  if (appState !== 'idle') {
    return
  }
  const failed = loadLatestFailedDictation()
  if (!failed) {
    refreshTrayMenu()
    return
  }
  console.log(`[debug] nouvel essai de la dictée ratée : ${failed.path}`)
  await completeDictation(failed.wav, failed.kind, failed.path)
}

const HOTKEY_DEBOUNCE_MS = 400
let lastHotkeyTriggerAt = 0

function onHotkeyPressed(): void {
  const now = Date.now()
  if (now - lastHotkeyTriggerAt < HOTKEY_DEBOUNCE_MS) {
    return
  }
  lastHotkeyTriggerAt = now
  console.log(`[debug] raccourci ${settings.hotkey} déclenché, état actuel : ${appState}`)
  void toggleDictation()
}

async function registerHotkey(): Promise<void> {
  hotkeyRegistered = true
  const ok = await registerGlobalHotkey(settings.hotkey, onHotkeyPressed)
  hotkeyRegistered = ok
  console.log(`[debug] enregistrement du raccourci ${settings.hotkey} : ${ok ? 'OK' : 'ECHEC'}`)
  if (!ok) {
    console.error(`Impossible d'enregistrer le raccourci ${settings.hotkey}`)
  }
}

function syncHotkeyWithFullscreen(): void {
  const blocked = settings.disableHotkeyInFullscreen && fullscreenAppActive && appState === 'idle'
  if (blocked && hotkeyRegistered) {
    void unregisterGlobalHotkey()
    hotkeyRegistered = false
    console.log('[debug] app plein écran au premier plan, raccourci libéré')
  } else if (!blocked && !hotkeyRegistered) {
    void registerHotkey()
  }
}

function registerIpcHandlers(): void {
  ipcMain.handle(IpcChannel.IsPackaged, () => app.isPackaged)
  ipcMain.handle(IpcChannel.GetAppVersion, () => app.getVersion())
  ipcMain.handle(IpcChannel.GetInstalledModels, () => installedModels())
  ipcMain.handle(IpcChannel.GetSettings, () => settings)
  ipcMain.handle(IpcChannel.GetInterfaceLanguage, () => interfaceLanguage())
  ipcMain.handle(IpcChannel.SetSettings, (_event, next: DictationSettings) => {
    const previousPosition = settings.overlayPosition
    settings = next
    saveSettings(settings)
    applyInterfaceLanguage(settings.interfaceLanguage)
    refreshTrayMenu()
    settingsWindow?.setTitle(t('window.title'))
    void registerHotkey().then(syncHotkeyWithFullscreen)
    syncHandsFree(true)
    publishHandsFreeStatus()
    applyLaunchAtStartup(settings.launchAtStartup)
    pushOverlayConfig()
    if (overlayWindow && next.overlayPosition !== previousPosition) {
      placeOverlay(overlayWindow, next.overlayPosition)
    }
  })
  ipcMain.handle(IpcChannel.GetDictionary, () => loadDictionary())
  ipcMain.handle(IpcChannel.SetDictionary, (_event, entries) => {
    saveDictionary(entries)
  })
  ipcMain.handle(IpcChannel.GetShortcuts, () => loadShortcuts())
  ipcMain.handle(IpcChannel.SetShortcuts, (_event, shortcuts) => {
    saveShortcuts(shortcuts)
  })
  ipcMain.on(IpcChannel.RecordingStopped, (_event, audio: ArrayBuffer) => {
    void handleRecordingStopped(audio)
  })
  ipcMain.handle(IpcChannel.HandsFreeCheckWake, (_event, wav: ArrayBuffer, voiceAboveNoiseDb: unknown) =>
    checkWakePhrase(wav, roundedDecibels(voiceAboveNoiseDb))
  )
  ipcMain.handle(IpcChannel.HandsFreeCheckStop, (_event, wav: ArrayBuffer, voiceAboveNoiseDb: unknown) =>
    checkStopPhrase(wav, roundedDecibels(voiceAboveNoiseDb))
  )
  ipcMain.on(IpcChannel.HandsFreeAudio, (_event, wav: ArrayBuffer) => {
    void handleHandsFreeAudio(wav)
  })
  ipcMain.on(IpcChannel.HandsFreeHearing, (_event, hearing: boolean) => {
    handsFreeHearing = hearing
    publishHandsFreeStatus()
  })
  ipcMain.handle(IpcChannel.GetHandsFreeStatus, () => handsFreeStatus())
  ipcMain.on(IpcChannel.RecordingError, (_event, message: string) => {
    console.error('[debug] erreur de capture micro :', message)
    setAppState('error')
    setTimeout(() => setAppState('idle'), 2500)
  })
  ipcMain.handle(IpcChannel.GetHistory, () => loadHistory())
  ipcMain.handle(IpcChannel.UpdateHistoryText, (_event, timestamp: unknown, text: unknown) => {
    const isValidText = typeof text === 'string' && text.trim().length > 0 && text.length <= MAX_CORRECTED_TEXT_LENGTH
    if (typeof timestamp === 'number' && isValidText) {
      updateHistoryText(timestamp, text.trim())
    }
  })
  ipcMain.on(IpcChannel.WindowMinimize, () => settingsWindow?.minimize())
  ipcMain.on(IpcChannel.WindowToggleMaximize, () => {
    if (!settingsWindow) {
      return
    }
    if (settingsWindow.isMaximized()) {
      settingsWindow.unmaximize()
    } else {
      settingsWindow.maximize()
    }
  })
  ipcMain.on(IpcChannel.WindowClose, () => settingsWindow?.close())
}

function buildTrayMenu(): Menu {
  return Menu.buildFromTemplate([
    { label: t('tray.toggle'), click: () => void toggleDictation() },
    { label: t('tray.settings'), click: () => createSettingsWindow() },
    { label: t('tray.retryFailedDictation'), click: () => void retryFailedDictation(), visible: hasFailedDictation() },
    { label: t('tray.retryEngine'), click: () => void startWhisperServerAtLaunch() },
    { label: t('tray.checkUpdates'), click: () => checkForUpdatesManually(), visible: supportsAutoUpdate },
    { type: 'separator' },
    { label: t('tray.quit'), click: () => app.quit() }
  ])
}

function refreshTrayMenu(): void {
  tray?.setContextMenu(buildTrayMenu())
}

function createTray(): void {
  tray = new Tray(nativeImage.createFromPath(trayIconPath()))
  tray.setContextMenu(buildTrayMenu())
  tray.setToolTip('murmur : idle')
  tray.on('click', () => void toggleDictation())
}

const STARTUP_RETRY_DELAYS_MS = [2000, 4000, 8000, 15000]

async function startWhisperServerAtLaunch(): Promise<void> {
  if (appState === 'downloading-model') {
    return
  }
  if (!findModelFile(settings.model) && !(await downloadSelectedModel())) {
    return
  }
  for (let attempt = 0; attempt <= STARTUP_RETRY_DELAYS_MS.length; attempt++) {
    try {
      await ensureWhisperServer(settings.model)
      console.log(`[debug] whisper-server prêt (tentative ${attempt + 1})`)
      return
    } catch (err) {
      console.error(`[debug] échec démarrage whisper-server (tentative ${attempt + 1}) :`, err)
      const delay = STARTUP_RETRY_DELAYS_MS[attempt]
      if (delay === undefined) {
        console.error('[debug] abandon après plusieurs tentatives, réessai à la prochaine dictée ou manuellement')
        return
      }
      await new Promise((resolvePromise) => setTimeout(resolvePromise, delay))
    }
  }
}

app.whenReady().then(async () => {
  session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => {
    callback(permission === 'media')
  })
  session.defaultSession.setPermissionCheckHandler((_webContents, permission) => permission === 'media')

  applyInterfaceLanguage(settings.interfaceLanguage)
  registerIpcHandlers()
  createTray()
  overlayWindow = createOverlayWindow()
  const screenshotDir = process.env['MURMUR_SCREENSHOT']
  if (screenshotDir) {
    createSettingsWindow()
    if (settingsWindow) {
      await captureScreenshots({
        outputDir: screenshotDir,
        settingsWindow,
        overlayWindow,
        showRecordingOverlay: () => setAppState('recording')
      })
    }
    app.quit()
    return
  }
  await registerHotkey()
  watchFullscreenApps((active) => {
    fullscreenAppActive = active
    syncHotkeyWithFullscreen()
    syncHandsFree()
  })
  applyLaunchAtStartup(settings.launchAtStartup)
  checkForUpdatesAtLaunch()
  await startWhisperServerAtLaunch()
})

app.on('window-all-closed', () => undefined)

app.on('will-quit', () => {
  releaseGlobalHotkeyOnQuit()
  stopWhisperServer()
})
