import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { HistoryError, extractErrorInfo } from './errors.js'
import { moveFile } from './fileMover.js'
import { assertNonEmptySafeString } from './pathUtils.js'

const DEFAULT_MAX_ENTRIES = 200

/**
 * Validates and resolves the history JSON file path.
 *
 * @param {string} historyFilePath
 * @returns {string}
 */
function assertValidHistoryPath(historyFilePath) {
  assertNonEmptySafeString(historyFilePath, 'historyFilePath')
  return path.resolve(historyFilePath)
}

/**
 * Reads and parses the history JSON array from disk.
 *
 * @param {string} resolvedPath
 * @returns {Promise<Array<object>>}
 */
async function readHistoryEntries(resolvedPath) {
  let raw
  try {
    raw = await fs.readFile(resolvedPath, 'utf8')
  } catch (error) {
    const info = extractErrorInfo(error)
    if (info.code === 'ENOENT') {
      return []
    }
    throw new HistoryError(`Failed to read history file: ${info.message}`, {
      historyFilePath: resolvedPath,
      code: info.code
    })
  }

  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    const info = extractErrorInfo(error)
    throw new HistoryError(`Invalid JSON in history file: ${info.message}`, {
      historyFilePath: resolvedPath
    })
  }

  if (!Array.isArray(parsed)) {
    throw new HistoryError('History file must contain a JSON array', {
      historyFilePath: resolvedPath
    })
  }

  return parsed
}

/**
 * Atomically persists history entries via temp file + rename.
 *
 * @param {string} resolvedPath
 * @param {ReadonlyArray<object>} entries
 * @returns {Promise<void>}
 */
async function writeHistoryEntriesAtomic(resolvedPath, entries) {
  const dir = path.dirname(resolvedPath)
  await fs.mkdir(dir, { recursive: true })
  const tempPath = `${resolvedPath}.${process.pid}.tmp`
  await fs.writeFile(tempPath, `${JSON.stringify(entries, null, 2)}\n`, 'utf8')
  await fs.rename(tempPath, resolvedPath)
}

/**
 * Selects active history entries eligible for undo according to options.
 *
 * @param {ReadonlyArray<object>} entries
 * @param {{ count?: number, batch?: boolean, batchId?: string | null }} options
 * @returns {Array<object>}
 */
function selectUndoTargets(entries, { count = 1, batch = false, batchId = null }) {
  const activeReverse = []
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]
    if (
      entry &&
      !entry.undone &&
      typeof entry.sourcePath === 'string' &&
      typeof entry.destinationPath === 'string' &&
      entry.sourcePath !== entry.destinationPath
    ) {
      activeReverse.push(entry)
    }
  }

  if (activeReverse.length === 0) {
    return []
  }

  if (batchId) {
    return activeReverse.filter((entry) => entry.batchId === batchId)
  }

  if (batch) {
    const newestBatchId = activeReverse[0].batchId
    if (newestBatchId) {
      return activeReverse.filter((entry) => entry.batchId === newestBatchId)
    }
    return [activeReverse[0]]
  }

  const limit = Math.max(1, Number.isFinite(count) ? Math.floor(count) : 1)
  return activeReverse.slice(0, limit)
}

/**
 * Creates a sequential, atomic movement history store with undo support.
 *
 * @param {{
 *   historyFilePath: string,
 *   maxEntries?: number,
 *   moveFileFn?: typeof moveFile,
 *   now?: () => Date
 * }} options
 * @returns {Readonly<{
 *   recordMovement: (details: {
 *     sourcePath: string,
 *     destinationPath: string,
 *     ruleName: string,
 *     matchedBy?: string,
 *     renamed?: boolean,
 *     duplicate?: boolean,
 *     quarantined?: boolean,
 *     batchId?: string | null
 *   }) => Promise<Readonly<object>>,
 *   getRecent: (limit?: number) => Promise<ReadonlyArray<Readonly<object>>>,
 *   undoLast: (options?: { count?: number, batch?: boolean, batchId?: string | null }) => Promise<Readonly<{
 *     undoneCount: number,
 *     results: ReadonlyArray<Readonly<object>>,
 *     errors: ReadonlyArray<Readonly<object>>
 *   }>>,
 *   flush: () => Promise<void>
 * }>}
 */
export function createHistoryStore(options) {
  const resolvedPath = assertValidHistoryPath(options?.historyFilePath)
  const maxEntries = options?.maxEntries ?? DEFAULT_MAX_ENTRIES
  const moveFn = options?.moveFileFn ?? moveFile
  const now = options?.now ?? (() => new Date())

  let queue = Promise.resolve()

  function enqueue(task) {
    const run = queue.then(task)
    queue = run.catch(() => {})
    return run
  }

  function recordMovement(details) {
    return enqueue(async () => {
      const entries = await readHistoryEntries(resolvedPath)
      const entry = Object.freeze({
        id: crypto.randomUUID(),
        timestamp: now().toISOString(),
        sourcePath: details.sourcePath,
        destinationPath: details.destinationPath,
        ruleName: details.ruleName,
        matchedBy: details.matchedBy ?? null,
        renamed: Boolean(details.renamed),
        duplicate: Boolean(details.duplicate),
        quarantined: Boolean(details.quarantined),
        batchId: details.batchId ?? null,
        undone: false
      })

      const nextEntries = [...entries, entry].slice(-maxEntries)
      await writeHistoryEntriesAtomic(resolvedPath, nextEntries)
      return entry
    })
  }

  function getRecent(limit = 20) {
    return enqueue(async () => {
      const entries = await readHistoryEntries(resolvedPath)
      const safeLimit = Math.max(1, limit)
      return Object.freeze(
        entries
          .slice(-safeLimit)
          .reverse()
          .map((item) => Object.freeze({ ...item }))
      )
    })
  }

  function undoLast(undoOptions = {}) {
    return enqueue(async () => {
      const entries = await readHistoryEntries(resolvedPath)
      const targets = selectUndoTargets(entries, undoOptions)
      if (targets.length === 0) {
        return Object.freeze({
          undoneCount: 0,
          results: Object.freeze([]),
          errors: Object.freeze([])
        })
      }

      const updatesById = new Map()
      const results = []
      const errors = []

      for (const target of targets) {
        try {
          const restoredDir = path.dirname(target.sourcePath)
          const restoredName = path.basename(target.sourcePath)
          const moveResult = await moveFn({
            sourcePath: target.destinationPath,
            destinationDir: restoredDir,
            ruleName: `Deshacer: ${target.ruleName}`,
            targetFileName: restoredName
          })

          const updated = Object.freeze({
            ...target,
            undone: true,
            undoneAt: now().toISOString(),
            restoredPath: moveResult.destinationPath
          })
          updatesById.set(target.id, updated)
          results.push(updated)
        } catch (error) {
          const info = extractErrorInfo(error)
          errors.push(
            Object.freeze({
              id: target.id,
              destinationPath: target.destinationPath,
              sourcePath: target.sourcePath,
              code: info.code,
              message: info.message
            })
          )
        }
      }

      if (updatesById.size > 0) {
        const nextEntries = entries.map((entry) => updatesById.get(entry.id) ?? entry)
        await writeHistoryEntriesAtomic(resolvedPath, nextEntries)
      }

      return Object.freeze({
        undoneCount: results.length,
        results: Object.freeze(results),
        errors: Object.freeze(errors)
      })
    })
  }

  return Object.freeze({
    recordMovement,
    getRecent,
    undoLast,
    flush: () => queue
  })
}
