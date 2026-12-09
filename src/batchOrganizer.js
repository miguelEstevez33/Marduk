import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { isIgnoredFile } from './classifier.js'
import { extractErrorInfo } from './errors.js'
import { createDownloadWatcher } from './watcher.js'

const NOOP_LOGGER = Object.freeze({
  info: async () => {},
  warn: async () => {},
  error: async () => {},
  logMovement: async () => {}
})

/**
 * Organizes existing files across all configured watchDirs as a single undoable batch.
 *
 * @param {{
 *   baseDir: string,
 *   watchDir: string,
 *   watchDirs?: ReadonlyArray<string>,
 *   settings: { ignoredExtensions: ReadonlyArray<string>, ignoredFiles: ReadonlyArray<string> }
 * }} config
 * @param {{
 *   dryRun?: boolean,
 *   logger?: object,
 *   historyStore?: object,
 *   notifier?: object,
 *   processFileFn?: (filePath: string, opts: { ignorePaused: boolean, batchId: string, dryRun: boolean }) => Promise<Readonly<object>>,
 *   moveFileFn?: Function,
 *   classifyFileFn?: Function,
 *   securityScannerFn?: Function
 * }} [deps]
 * @returns {Promise<Readonly<{
 *   batchId: string,
 *   dryRun: boolean,
 *   scanned: number,
 *   moved: number,
 *   duplicates: number,
 *   quarantined: number,
 *   skipped: number,
 *   errors: number,
 *   items: ReadonlyArray<Readonly<object>>
 * }>>}
 */
export async function organizeExistingFiles(config, deps = {}) {
  const batchId = crypto.randomUUID()
  const dryRun = Boolean(deps.dryRun)
  const logger = deps.logger ?? NOOP_LOGGER
  const watchDirs = config.watchDirs && config.watchDirs.length > 0
    ? config.watchDirs
    : [config.watchDir]

  const processFn = deps.processFileFn ?? (() => {
    const processor = createDownloadWatcher({
      getConfig: () => config,
      logger,
      historyStore: dryRun ? undefined : deps.historyStore,
      notifier: dryRun ? undefined : deps.notifier,
      moveFileFn: deps.moveFileFn,
      classifyFileFn: deps.classifyFileFn,
      securityScannerFn: deps.securityScannerFn
    })
    return (targetPath, opts) => processor.processFile(targetPath, opts)
  })()

  let scanned = 0
  let moved = 0
  let duplicates = 0
  let quarantined = 0
  let skipped = 0
  let errors = 0
  const items = []

  for (const dirPath of watchDirs) {
    let entries
    try {
      entries = await fs.readdir(dirPath, { withFileTypes: true })
    } catch (error) {
      const info = extractErrorInfo(error)
      if (info.code === 'ENOENT') {
        continue
      }
      errors += 1
      await logger.warn('No se pudo leer carpeta en organización bajo demanda', {
        carpeta: dirPath,
        codigo: info.code
      })
      continue
    }

    for (const entry of entries) {
      if (!entry.isFile() || entry.isSymbolicLink()) {
        continue
      }

      const filePath = path.join(dirPath, entry.name)
      if (isIgnoredFile(filePath, config.settings.ignoredExtensions, config.settings.ignoredFiles)) {
        continue
      }

      scanned += 1
      const outcome = await processFn(filePath, {
        ignorePaused: true,
        batchId,
        dryRun
      })

      if (outcome.status === 'moved' || outcome.status === 'dry_run') {
        moved += 1
      } else if (outcome.status === 'duplicate_moved' || outcome.status === 'duplicate_deleted') {
        duplicates += 1
      } else if (outcome.status === 'quarantined' || outcome.status === 'dry_run_quarantine') {
        quarantined += 1
      } else if (outcome.status === 'error') {
        errors += 1
      } else {
        skipped += 1
      }

      items.push(Object.freeze({ filePath, ...outcome }))
    }
  }

  return Object.freeze({
    batchId,
    dryRun,
    scanned,
    moved,
    duplicates,
    quarantined,
    skipped,
    errors,
    items: Object.freeze(items)
  })
}
