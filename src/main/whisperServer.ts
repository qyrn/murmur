import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { dirname, join } from 'node:path'
import { existsSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import type { WhisperModel } from '../shared/types'
import { engineRoot } from './enginePaths'
import { findModelFile } from './modelStore'

const SERVER_PORT = 8178
const SERVER_HOST = '127.0.0.1'
const PARENT_DEATH_WRAPPER = '/usr/bin/setpriv'
const READY_TIMEOUT_MS = 30000
const CPU_FALLBACK_DURATION_MS = 10 * 60 * 1000
const CPU_MAX_THREADS = 8

type ComputeDevice = 'gpu' | 'cpu'

const isWindows = process.platform === 'win32'
const serverBinary = join(engineRoot, `whisper.cpp/build/bin/whisper-server${isWindows ? '.exe' : ''}`)
const setupScriptName = isWindows ? 'setup-whisper.ps1' : 'setup-whisper.sh'

function serverEnvironment(): NodeJS.ProcessEnv {
  if (isWindows) {
    return process.env
  }
  const libraryDir = dirname(serverBinary)
  const existing = process.env['LD_LIBRARY_PATH']
  return { ...process.env, LD_LIBRARY_PATH: existing ? `${libraryDir}:${existing}` : libraryDir }
}

function deviceArgs(device: ComputeDevice): string[] {
  if (device === 'gpu') {
    return []
  }
  return ['--no-gpu', '--threads', String(Math.min(availableParallelism(), CPU_MAX_THREADS))]
}

function serverCommand(modelFile: string, device: ComputeDevice): { command: string; args: string[] } {
  const serverArgs = [
    '--model',
    modelFile,
    '--host',
    SERVER_HOST,
    '--port',
    String(SERVER_PORT),
    '--language',
    'fr',
    ...deviceArgs(device)
  ]
  if (isWindows || !existsSync(PARENT_DEATH_WRAPPER)) {
    return { command: serverBinary, args: serverArgs }
  }
  return { command: PARENT_DEATH_WRAPPER, args: ['--pdeathsig', 'KILL', '--', serverBinary, ...serverArgs] }
}

let serverProcess: ChildProcessWithoutNullStreams | null = null
let readyPromise: Promise<void> | null = null
let currentModel: WhisperModel | null = null
let currentDevice: ComputeDevice | null = null
let cpuFallbackUntil = 0

function preferredDevice(): ComputeDevice {
  return Date.now() < cpuFallbackUntil ? 'cpu' : 'gpu'
}

export function isServerOnCpu(): boolean {
  return currentDevice === 'cpu'
}

export function serverBaseUrl(): string {
  return `http://${SERVER_HOST}:${SERVER_PORT}`
}

async function serverAnswers(): Promise<boolean> {
  try {
    const response = await fetch(`${serverBaseUrl()}/`, { method: 'GET' })
    return response.ok || response.status === 404
  } catch {
    return false
  }
}

async function waitForHealth(timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await serverAnswers()) {
      return
    }
    await new Promise((r) => setTimeout(r, 300))
  }
  throw new Error('whisper-server ne répond pas après le délai imparti')
}

function forgetServer(proc: ChildProcessWithoutNullStreams): void {
  if (serverProcess === proc) {
    stopWhisperServer()
  }
}

function failureOnExit(proc: ChildProcessWithoutNullStreams): Promise<never> {
  return new Promise((_resolvePromise, rejectPromise) => {
    proc.on('error', rejectPromise)
    proc.on('exit', (code, signal) => {
      forgetServer(proc)
      rejectPromise(new Error(`whisper-server s'est arrêté (${signal ?? `code ${code}`})`))
    })
  })
}

function startServer(modelFile: string, model: WhisperModel, device: ComputeDevice): Promise<void> {
  stopWhisperServer()
  const { command, args } = serverCommand(modelFile, device)
  const proc = spawn(command, args, { stdio: 'pipe', env: serverEnvironment() })
  proc.stdout.on('data', (chunk: Buffer) => console.log('[whisper-server]', chunk.toString().trim()))
  proc.stderr.on('data', (chunk: Buffer) => console.log('[whisper-server]', chunk.toString().trim()))

  const ready = Promise.race([waitForHealth(READY_TIMEOUT_MS), failureOnExit(proc)]).catch((err: unknown) => {
    forgetServer(proc)
    throw err
  })
  serverProcess = proc
  currentModel = model
  currentDevice = device
  readyPromise = ready
  return ready
}

function modelFileFor(model: WhisperModel): string {
  if (!existsSync(serverBinary)) {
    throw new Error(`whisper-server introuvable : ${serverBinary}. Lance scripts/${setupScriptName} d'abord.`)
  }
  const modelFile = findModelFile(model)
  if (!modelFile) {
    throw new Error(`Modèle ${model} introuvable, il sera téléchargé à la prochaine dictée.`)
  }
  return modelFile
}

export async function ensureWhisperServer(model: WhisperModel): Promise<void> {
  const device = preferredDevice()
  if (serverProcess && currentModel === model && currentDevice === device && readyPromise) {
    return readyPromise
  }
  const modelFile = modelFileFor(model)
  if (device === 'cpu') {
    return startServer(modelFile, model, 'cpu')
  }
  try {
    await startServer(modelFile, model, 'gpu')
  } catch (err) {
    console.error('[debug] whisper-server ne démarre pas sur le GPU, repli sur le CPU :', err)
    await restartWhisperServerOnCpu(model)
  }
}

export function restartWhisperServerOnCpu(model: WhisperModel): Promise<void> {
  cpuFallbackUntil = Date.now() + CPU_FALLBACK_DURATION_MS
  return startServer(modelFileFor(model), model, 'cpu')
}

export function stopWhisperServer(): void {
  serverProcess?.kill()
  serverProcess = null
  readyPromise = null
  currentModel = null
  currentDevice = null
}
