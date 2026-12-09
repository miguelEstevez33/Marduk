import fs from 'node:fs/promises'
import { constants as fsConstants } from 'node:fs'
import path from 'node:path'
import { isIdenticalFile } from './duplicateDetector.js'
import { FileMoveError, PathValidationError, extractErrorInfo } from './errors.js'
import { assertNonEmptySafeString, resolveSafePath } from './pathUtils.js'

const RETRIABLE_FS_CODES = new Set(['EBUSY', 'EPERM', 'EACCES'])
const MAX_COLLISION_ATTEMPTS = 10000
const DEFAULT_RETRY_ATTEMPTS = 4
const DEFAULT_RETRY_BASE_DELAY_MS = 500

/**
 * Formats a Date into local YYYY-MM-DD.
 *
 * @param {Date} date
 * @returns {string}
 */
export function formatDateStamp(date) {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

/**
 * Checks whether a path currently exists on disk.
 *
 * @param {string} targetPath
 * @returns {Promise<boolean>}
 */
async function pathExists(targetPath) {
  try {
    await fs.access(targetPath)
    return true
  } catch (error) {
    const info = extractErrorInfo(error)
    if (info.code === 'ENOENT') {
      return false
    }
    throw error
  }
}

/**
 * Resolves a non-colliding destination path inside destinationDir.
 * Appends _YYYY-MM-DD_N before the extension when a file already exists.
 *
 * @param {string} destinationDir
 * @param {string} fileName
 * @param {{ now?: () => Date }} [options]
 * @returns {Promise<Readonly<{ destinationPath: string, renamed: boolean }>>}
 */
export async function resolveUniqueDestinationPath(destinationDir, fileName, options = {}) {
  const initialPath = path.join(destinationDir, fileName)
  if (!(await pathExists(initialPath))) {
    return Object.freeze({ destinationPath: initialPath, renamed: false })
  }

  const now = options.now ?? (() => new Date())
  const dateStamp = formatDateStamp(now())
  const extension = path.extname(fileName)
  const baseName = path.basename(fileName, extension)

  for (let counter = 1; counter <= MAX_COLLISION_ATTEMPTS; counter += 1) {
    const candidateName = `${baseName}_${dateStamp}_${counter}${extension}`
    const candidatePath = path.join(destinationDir, candidateName)
    if (!(await pathExists(candidatePath))) {
      return Object.freeze({ destinationPath: candidatePath, renamed: true })
    }
  }

  throw new FileMoveError(
    `Exceeded maximum collision attempts (${MAX_COLLISION_ATTEMPTS}) for ${fileName}`,
    'COLLISION_LIMIT_EXCEEDED',
    { destinationPath: initialPath }
  )
}

/**
 * Delays execution for the specified milliseconds.
 *
 * @param {number} delayMs
 * @returns {Promise<void>}
 */
function sleep(delayMs) {
  return new Promise((resolve) => setTimeout(resolve, delayMs))
}

/**
 * Attempts an atomic rename, falling back to exclusive copy + unlink across volumes (EXDEV).
 *
 * @param {string} sourcePath
 * @param {string} destinationPath
 * @returns {Promise<void>}
 */
async function transferFile(sourcePath, destinationPath) {
  try {
    await fs.rename(sourcePath, destinationPath)
  } catch (error) {
    const info = extractErrorInfo(error)
    if (info.code !== 'EXDEV') {
      throw error
    }
    await fs.copyFile(sourcePath, destinationPath, fsConstants.COPYFILE_EXCL)
    await fs.unlink(sourcePath)
  }
}

/**
 * Validates that a filesystem path string is non-empty and free of null bytes.
 *
 * @param {string} value
 * @param {string} label
 * @returns {string}
 */
function assertValidPathString(value, label) {
  assertNonEmptySafeString(value, label)
  return path.resolve(value)
}

/**
 * Validates an optional target file name (single path segment without separators or traversal).
 *
 * @param {string} targetFileName
 * @returns {string}
 */
function assertValidTargetFileName(targetFileName) {
  if (
    typeof targetFileName !== 'string' ||
    targetFileName.trim().length === 0 ||
    targetFileName.includes('\0') ||
    targetFileName.includes('/') ||
    targetFileName.includes('\\') ||
    targetFileName === '.' ||
    targetFileName === '..' ||
    path.basename(targetFileName) !== targetFileName
  ) {
    throw new PathValidationError('targetFileName is invalid', { targetFileName })
  }
  return targetFileName
}

/**
 * Handles an identical collision according to deduplication settings.
 * Returns a move-result object when handled as duplicate, or null to proceed with normal move.
 *
 * @param {{
 *   sourcePath: string,
 *   destinationDir: string,
 *   targetFileName: string,
 *   sourceFileName: string,
 *   ruleName: string,
 *   deduplication?: {
 *     enabled?: boolean,
 *     action?: 'move' | 'delete' | 'rename',
 *     duplicatesDir?: string,
 *     duplicatesDirPath?: string,
 *     maxHashFileSizeBytes?: number
 *   },
 *   baseDir?: string,
 *   now?: () => Date
 * }} params
 * @returns {Promise<Readonly<object> | null>}
 */
async function resolveDuplicateIfAny({
  sourcePath,
  destinationDir,
  targetFileName,
  sourceFileName,
  ruleName,
  deduplication,
  baseDir,
  now
}) {
  if (!deduplication?.enabled || deduplication.action === 'rename') {
    return null
  }

  const initialPath = path.join(destinationDir, targetFileName)
  if (!(await pathExists(initialPath))) {
    return null
  }

  const check = await isIdenticalFile(sourcePath, initialPath, {
    maxHashFileSizeBytes: deduplication.maxHashFileSizeBytes
  })
  if (!check.identical) {
    return null
  }

  if (deduplication.action === 'delete') {
    await fs.unlink(sourcePath)
    return Object.freeze({
      moved: false,
      duplicate: true,
      duplicateAction: 'deleted',
      matchedExistingPath: initialPath,
      sha256: check.sha256,
      sourcePath,
      destinationPath: initialPath,
      renamed: false,
      ruleName
    })
  }

  const dupDir = deduplication.duplicatesDirPath ??
    (baseDir && deduplication.duplicatesDir
      ? resolveSafePath(baseDir, deduplication.duplicatesDir)
      : null)

  if (!dupDir || dupDir.toLowerCase() === destinationDir.toLowerCase()) {
    return null
  }

  await fs.mkdir(dupDir, { recursive: true })
  const dupResolved = await resolveUniqueDestinationPath(dupDir, targetFileName, { now })
  await transferFile(sourcePath, dupResolved.destinationPath)

  return Object.freeze({
    moved: true,
    duplicate: true,
    duplicateAction: 'moved_to_duplicates',
    matchedExistingPath: initialPath,
    sha256: check.sha256,
    sourcePath,
    destinationPath: dupResolved.destinationPath,
    renamed: dupResolved.renamed || targetFileName !== sourceFileName,
    ruleName
  })
}

/**
 * Moves a file to destinationDir safely, handling collisions, SHA-256 deduplication,
 * EXDEV cross-device moves, and transient Windows file-lock retries (EBUSY/EPERM/EACCES).
 *
 * @param {{
 *   sourcePath: string,
 *   destinationDir: string,
 *   ruleName: string,
 *   targetFileName?: string,
 *   deduplication?: {
 *     enabled?: boolean,
 *     action?: 'move' | 'delete' | 'rename',
 *     duplicatesDir?: string,
 *     duplicatesDirPath?: string,
 *     maxHashFileSizeBytes?: number
 *   },
 *   baseDir?: string,
 *   retryAttempts?: number,
 *   retryBaseDelayMs?: number,
 *   now?: () => Date
 * }} params
 * @returns {Promise<Readonly<{
 *   moved: boolean,
 *   reason?: string,
 *   duplicate?: boolean,
 *   duplicateAction?: string,
 *   matchedExistingPath?: string,
 *   sha256?: string | null,
 *   sourcePath: string,
 *   destinationPath: string,
 *   renamed: boolean,
 *   ruleName: string
 * }>>}
 */
export async function moveFile(params) {
  const sourcePath = assertValidPathString(params?.sourcePath, 'sourcePath')
  const destinationDir = assertValidPathString(params?.destinationDir, 'destinationDir')
  const ruleName = params?.ruleName ?? 'Sin regla'
  const retryAttempts = params?.retryAttempts ?? DEFAULT_RETRY_ATTEMPTS
  const retryBaseDelayMs = params?.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS
  const sourceFileName = path.basename(sourcePath)
  const targetFileName = params?.targetFileName !== undefined
    ? assertValidTargetFileName(params.targetFileName)
    : sourceFileName

  if (
    path.dirname(sourcePath).toLowerCase() === destinationDir.toLowerCase() &&
    sourceFileName.toLowerCase() === targetFileName.toLowerCase()
  ) {
    return Object.freeze({
      moved: false,
      reason: 'ALREADY_IN_DESTINATION',
      sourcePath,
      destinationPath: sourcePath,
      renamed: false,
      ruleName
    })
  }

  await fs.mkdir(destinationDir, { recursive: true })
  let lastDestinationPath = path.join(destinationDir, targetFileName)

  for (let attempt = 1; attempt <= retryAttempts; attempt += 1) {
    try {
      const duplicateResult = await resolveDuplicateIfAny({
        sourcePath,
        destinationDir,
        targetFileName,
        sourceFileName,
        ruleName,
        deduplication: params.deduplication,
        baseDir: params.baseDir,
        now: params.now
      })
      if (duplicateResult) {
        return duplicateResult
      }

      const resolved = await resolveUniqueDestinationPath(destinationDir, targetFileName, {
        now: params.now
      })
      lastDestinationPath = resolved.destinationPath
      await transferFile(sourcePath, resolved.destinationPath)
      return Object.freeze({
        moved: true,
        duplicate: false,
        sourcePath,
        destinationPath: resolved.destinationPath,
        renamed: resolved.renamed || targetFileName !== sourceFileName,
        ruleName
      })
    } catch (error) {
      const info = extractErrorInfo(error)
      const isRetriable = RETRIABLE_FS_CODES.has(info.code) || info.code === 'EEXIST'

      if (attempt < retryAttempts && isRetriable) {
        const delayMs = retryBaseDelayMs * 2 ** (attempt - 1)
        await sleep(delayMs)
        continue
      }

      throw new FileMoveError(
        `Failed to move "${sourceFileName}": ${info.message}`,
        info.code === 'ENOENT' ? 'SOURCE_NOT_FOUND' : 'FILE_MOVE_ERROR',
        {
          sourcePath,
          destinationPath: lastDestinationPath,
          fsCode: info.code,
          cause: error
        }
      )
    }
  }

  throw new FileMoveError(`Exhausted move retries for "${sourceFileName}"`, 'FILE_MOVE_ERROR', {
    sourcePath,
    destinationPath: lastDestinationPath
  })
}
