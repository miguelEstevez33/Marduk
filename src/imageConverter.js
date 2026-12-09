import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import sharp from 'sharp'
import { computeFileSha256 } from './duplicateDetector.js'
import { ImageConversionError, extractErrorInfo } from './errors.js'
import { moveFile, resolveUniqueDestinationPath } from './fileMover.js'
import { assertNonEmptySafeString, resolveSafePath } from './pathUtils.js'

const RETRIABLE_FS_CODES = new Set(['EBUSY', 'EPERM', 'EACCES'])
const DEFAULT_MAX_FILE_SIZE_BYTES = 50 * 1024 * 1024
const DEFAULT_QUALITY = 92
const DEFAULT_RETRY_ATTEMPTS = 4
const DEFAULT_RETRY_BASE_DELAY_MS = 500
const DEFAULT_MAX_HASH_SIZE_BYTES = 256 * 1024 * 1024

/**
 * Maps a configured targetFormat ('png' | 'jpg') to its file extension.
 *
 * @param {'png' | 'jpg'} targetFormat
 * @returns {'.png' | '.jpg'}
 */
export function getTargetExtension(targetFormat) {
  return targetFormat === 'jpg' ? '.jpg' : '.png'
}

/**
 * Returns true if the given file extension should be converted under conversionConfig.
 *
 * @param {string} extension
 * @param {{
 *   enabled?: boolean,
 *   sourceExtensions?: ReadonlyArray<string>,
 *   targetFormat?: 'png' | 'jpg'
 * }} [conversionConfig]
 * @returns {boolean}
 */
export function shouldConvertImage(extension, conversionConfig) {
  if (!conversionConfig?.enabled || typeof extension !== 'string') {
    return false
  }

  const normalizedExt = extension.toLowerCase()
  const targetFormat = conversionConfig.targetFormat ?? 'png'

  if (targetFormat === 'png' && normalizedExt === '.png') {
    return false
  }
  if (targetFormat === 'jpg' && (normalizedExt === '.jpg' || normalizedExt === '.jpeg')) {
    return false
  }

  return (conversionConfig.sourceExtensions ?? []).includes(normalizedExt)
}

/**
 * Replaces a filename's extension with the converted target extension.
 *
 * @param {string} fileName
 * @param {'png' | 'jpg'} targetFormat
 * @returns {string}
 */
export function buildConvertedFileName(fileName, targetFormat) {
  const ext = path.extname(fileName)
  const stem = ext.length > 0 ? fileName.slice(0, fileName.length - ext.length) : fileName
  return `${stem}${getTargetExtension(targetFormat)}`
}

/**
 * Converts an in-memory image buffer to PNG or JPG using sharp.
 *
 * @param {Buffer} inputBuffer
 * @param {{ targetFormat?: 'png' | 'jpg', quality?: number }} [options]
 * @returns {Promise<Buffer>}
 */
export async function convertImageBuffer(inputBuffer, options = {}) {
  const targetFormat = options.targetFormat ?? 'png'
  const quality = options.quality ?? DEFAULT_QUALITY

  try {
    const pipeline = sharp(inputBuffer).rotate().keepMetadata()
    if (targetFormat === 'jpg') {
      return await pipeline
        .flatten({ background: { r: 255, g: 255, b: 255 } })
        .jpeg({ quality, mozjpeg: true })
        .toBuffer()
    }
    return await pipeline.png({ compressionLevel: 6 }).toBuffer()
  } catch (error) {
    const info = extractErrorInfo(error)
    throw new ImageConversionError(`Failed to convert image to ${targetFormat}: ${info.message}`, {
      targetFormat,
      code: info.code
    })
  }
}

function sleep(delayMs) {
  return new Promise((resolve) => setTimeout(resolve, delayMs))
}

async function unlinkWithRetries(targetPath, retryAttempts, retryBaseDelayMs) {
  for (let attempt = 1; attempt <= retryAttempts; attempt += 1) {
    try {
      await fs.unlink(targetPath)
      return
    } catch (error) {
      const info = extractErrorInfo(error)
      if (info.code === 'ENOENT') {
        return
      }
      if (attempt < retryAttempts && RETRIABLE_FS_CODES.has(info.code)) {
        await sleep(retryBaseDelayMs * 2 ** (attempt - 1))
        continue
      }
      throw error
    }
  }
}

async function writeBufferExclusivelyWithRetries(
  destinationDir,
  baseFileName,
  outputBuffer,
  { retryAttempts, retryBaseDelayMs, now }
) {
  for (let attempt = 1; attempt <= retryAttempts; attempt += 1) {
    try {
      const resolved = await resolveUniqueDestinationPath(destinationDir, baseFileName, { now })
      await fs.writeFile(resolved.destinationPath, outputBuffer, { flag: 'wx' })
      return resolved
    } catch (error) {
      const info = extractErrorInfo(error)
      const isRetriable = RETRIABLE_FS_CODES.has(info.code) || info.code === 'EEXIST'
      if (attempt < retryAttempts && isRetriable) {
        await sleep(retryBaseDelayMs * 2 ** (attempt - 1))
        continue
      }
      throw error
    }
  }
  throw new ImageConversionError(`Exhausted write retries for "${baseFileName}"`)
}

async function checkBufferDuplicate(outputBuffer, existingPath, maxHashBytes) {
  let existingStats
  try {
    existingStats = await fs.stat(existingPath)
  } catch (error) {
    const info = extractErrorInfo(error)
    if (info.code === 'ENOENT') {
      return { identical: false, sha256: null }
    }
    throw error
  }

  if (existingStats.size !== outputBuffer.length || outputBuffer.length > maxHashBytes) {
    return { identical: false, sha256: null }
  }

  const outputHash = crypto.createHash('sha256').update(outputBuffer).digest('hex')
  const existingHash = await computeFileSha256(existingPath)
  return { identical: outputHash === existingHash, sha256: outputHash }
}

async function finalizeOriginalSource(sourcePath, destinationDir, ruleName, opts) {
  if (opts.deleteOriginal) {
    await unlinkWithRetries(sourcePath, opts.retryAttempts, opts.retryBaseDelayMs)
    return
  }

  await moveFile({
    sourcePath,
    destinationDir,
    ruleName,
    retryAttempts: opts.retryAttempts,
    retryBaseDelayMs: opts.retryBaseDelayMs,
    now: opts.now
  })
}

async function handleConvertedDuplicate({
  outputBuffer,
  sourcePath,
  destinationDir,
  baseFileName,
  ruleName,
  targetFormat,
  deleteOriginal,
  deduplication,
  baseDir,
  retryAttempts,
  retryBaseDelayMs,
  now
}) {
  if (!deduplication?.enabled || deduplication.action === 'rename') {
    return null
  }

  const existingPath = path.join(destinationDir, baseFileName)
  const maxHashBytes = deduplication.maxHashFileSizeBytes ?? DEFAULT_MAX_HASH_SIZE_BYTES
  const dupCheck = await checkBufferDuplicate(outputBuffer, existingPath, maxHashBytes)
  if (!dupCheck.identical) {
    return null
  }

  if (deduplication.action === 'delete') {
    await finalizeOriginalSource(sourcePath, destinationDir, ruleName, {
      deleteOriginal,
      retryAttempts,
      retryBaseDelayMs,
      now
    })
    return Object.freeze({
      moved: false,
      converted: true,
      targetFormat,
      deletedOriginal: deleteOriginal,
      duplicate: true,
      duplicateAction: 'deleted',
      matchedExistingPath: existingPath,
      sha256: dupCheck.sha256,
      sourcePath,
      destinationPath: existingPath,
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
  const dupResolved = await writeBufferExclusivelyWithRetries(dupDir, baseFileName, outputBuffer, {
    retryAttempts,
    retryBaseDelayMs,
    now
  })
  await finalizeOriginalSource(sourcePath, dupDir, ruleName, {
    deleteOriginal,
    retryAttempts,
    retryBaseDelayMs,
    now
  })

  return Object.freeze({
    moved: true,
    converted: true,
    targetFormat,
    deletedOriginal: deleteOriginal,
    duplicate: true,
    duplicateAction: 'moved_to_duplicates',
    matchedExistingPath: existingPath,
    sha256: dupCheck.sha256,
    sourcePath,
    restoreSourcePath: path.join(path.dirname(sourcePath), path.basename(dupResolved.destinationPath)),
    destinationPath: dupResolved.destinationPath,
    renamed: dupResolved.renamed || baseFileName !== path.basename(sourcePath),
    ruleName
  })
}

/**
 * Converts a source image into destinationDir (handling collisions and deduplication)
 * and deletes or relocates the original file only after the converted file is safely written.
 *
 * @param {{
 *   sourcePath: string,
 *   destinationDir: string,
 *   ruleName: string,
 *   targetFileName?: string,
 *   conversionConfig?: {
 *     targetFormat?: 'png' | 'jpg',
 *     quality?: number,
 *     deleteOriginal?: boolean,
 *     maxFileSizeBytes?: number
 *   },
 *   deduplication?: object,
 *   baseDir?: string,
 *   retryAttempts?: number,
 *   retryBaseDelayMs?: number,
 *   now?: () => Date
 * }} params
 * @param {{ convertBufferFn?: typeof convertImageBuffer }} [deps]
 * @returns {Promise<Readonly<object>>}
 */
export async function convertAndMoveImage(params, deps = {}) {
  const sourcePath = path.resolve(assertNonEmptySafeString(params?.sourcePath, 'sourcePath'))
  const destinationDir = path.resolve(assertNonEmptySafeString(params?.destinationDir, 'destinationDir'))
  const ruleName = params?.ruleName ?? 'Sin regla'
  const convConfig = params?.conversionConfig ?? {}
  const targetFormat = convConfig.targetFormat ?? 'png'
  const quality = convConfig.quality ?? DEFAULT_QUALITY
  const deleteOriginal = convConfig.deleteOriginal !== false
  const maxFileSizeBytes = convConfig.maxFileSizeBytes ?? DEFAULT_MAX_FILE_SIZE_BYTES
  const retryAttempts = params?.retryAttempts ?? DEFAULT_RETRY_ATTEMPTS
  const retryBaseDelayMs = params?.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS

  let stats
  try {
    stats = await fs.stat(sourcePath)
  } catch (error) {
    const info = extractErrorInfo(error)
    throw new ImageConversionError(`Cannot access image for conversion: ${info.message}`, {
      sourcePath,
      code: info.code
    })
  }

  if (stats.size > maxFileSizeBytes) {
    throw new ImageConversionError(
      `Image exceeds max conversion size (${stats.size} > ${maxFileSizeBytes} bytes)`,
      { sourcePath, size: stats.size, maxFileSizeBytes }
    )
  }

  const inputBuffer = await fs.readFile(sourcePath)
  const convertFn = deps.convertBufferFn ?? convertImageBuffer
  const outputBuffer = await convertFn(inputBuffer, { targetFormat, quality })

  const sourceFileName = path.basename(sourcePath)
  const baseFileName = buildConvertedFileName(params?.targetFileName ?? sourceFileName, targetFormat)

  await fs.mkdir(destinationDir, { recursive: true })

  const duplicateResult = await handleConvertedDuplicate({
    outputBuffer,
    sourcePath,
    destinationDir,
    baseFileName,
    ruleName,
    targetFormat,
    deleteOriginal,
    deduplication: params?.deduplication,
    baseDir: params?.baseDir,
    retryAttempts,
    retryBaseDelayMs,
    now: params?.now
  })
  if (duplicateResult) {
    return duplicateResult
  }

  const resolved = await writeBufferExclusivelyWithRetries(destinationDir, baseFileName, outputBuffer, {
    retryAttempts,
    retryBaseDelayMs,
    now: params?.now
  })

  await finalizeOriginalSource(sourcePath, destinationDir, ruleName, {
    deleteOriginal,
    retryAttempts,
    retryBaseDelayMs,
    now: params?.now
  })

  return Object.freeze({
    moved: true,
    converted: true,
    targetFormat,
    deletedOriginal: deleteOriginal,
    duplicate: false,
    sourcePath,
    restoreSourcePath: path.join(path.dirname(sourcePath), path.basename(resolved.destinationPath)),
    destinationPath: resolved.destinationPath,
    renamed: resolved.renamed || baseFileName !== sourceFileName,
    ruleName
  })
}
