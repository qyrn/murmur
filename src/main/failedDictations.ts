import { app } from 'electron'
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export type DictationKind = 'dictation' | 'handsfree'

export interface FailedDictation {
  path: string
  kind: DictationKind
  wav: ArrayBuffer
}

const FAILED_DIRECTORY_NAME = 'failed-dictations'
const FAILED_FILE_PATTERN = /^(dictation|handsfree)-(\d+)\.wav$/

function failedDirectory(): string {
  return join(app.getPath('userData'), FAILED_DIRECTORY_NAME)
}

export function saveFailedDictation(wav: ArrayBuffer, kind: DictationKind): string {
  const directory = failedDirectory()
  mkdirSync(directory, { recursive: true })
  const path = join(directory, `${kind}-${Date.now()}.wav`)
  writeFileSync(path, Buffer.from(wav))
  return path
}

function latestFailedFileName(): { fileName: string; kind: DictationKind } | null {
  let latest: { fileName: string; kind: DictationKind; savedAt: number } | null = null
  let fileNames: string[]
  try {
    fileNames = readdirSync(failedDirectory())
  } catch {
    return null
  }
  for (const fileName of fileNames) {
    const match = FAILED_FILE_PATTERN.exec(fileName)
    if (!match) {
      continue
    }
    const savedAt = Number(match[2])
    if (!latest || savedAt > latest.savedAt) {
      latest = { fileName, kind: match[1] as DictationKind, savedAt }
    }
  }
  return latest
}

export function hasFailedDictation(): boolean {
  return latestFailedFileName() !== null
}

export function loadLatestFailedDictation(): FailedDictation | null {
  const latest = latestFailedFileName()
  if (!latest) {
    return null
  }
  const path = join(failedDirectory(), latest.fileName)
  const content = readFileSync(path)
  const wav = content.buffer.slice(content.byteOffset, content.byteOffset + content.byteLength) as ArrayBuffer
  return { path, kind: latest.kind, wav }
}

export function removeFailedDictation(path: string): void {
  rmSync(path, { force: true })
}
