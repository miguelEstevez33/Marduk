import fs from 'node:fs/promises'
import exifr from 'exifr'
import { parseBuffer } from 'music-metadata'
import { getDocumentProxy } from 'unpdf'
import { MetadataExtractionError, extractErrorInfo } from './errors.js'

export const IMAGE_EXTENSIONS = new Set([
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
  '.tif',
  '.tiff',
  '.heic',
  '.heif',
  '.avif',
  '.jfif'
])

export const AUDIO_EXTENSIONS = new Set([
  '.mp3',
  '.flac',
  '.wav',
  '.ogg',
  '.oga',
  '.m4a',
  '.m4b',
  '.m4r',
  '.aac',
  '.wma',
  '.opus',
  '.aiff',
  '.aif',
  '.alac'
])

const DEFAULT_PDF_MAX_PAGES = 3
const DEFAULT_MAX_FILE_SIZE_BYTES = 15 * 1024 * 1024
const DEFAULT_MAX_TEXT_CHARS = 8000
const DEFAULT_MEDIA_MAX_BYTES = 50 * 1024 * 1024
const DATE_PLACEHOLDERS = ['YYYY', 'MM', 'DD']
const AUDIO_PLACEHOLDERS = ['artist', 'album', 'genre']

/**
 * Checks that a file exists and does not exceed maxFileSizeBytes.
 *
 * @param {string} filePath
 * @param {number} maxFileSizeBytes
 * @returns {Promise<import('node:fs').Stats>}
 */
async function assertFileWithinSizeLimit(filePath, maxFileSizeBytes) {
  let stats
  try {
    stats = await fs.stat(filePath)
  } catch (error) {
    const info = extractErrorInfo(error)
    throw new MetadataExtractionError(`Cannot stat file for inspection: ${info.message}`, {
      filePath,
      code: info.code
    })
  }

  if (stats.size > maxFileSizeBytes) {
    throw new MetadataExtractionError(
      `File exceeds max inspection size (${stats.size} > ${maxFileSizeBytes} bytes)`,
      { filePath, size: stats.size, maxFileSizeBytes }
    )
  }

  return stats
}

/**
 * Extracts text from the first N pages of a PDF file into memory without keeping handles open.
 *
 * @param {string} filePath
 * @param {{ maxPages?: number, maxFileSizeBytes?: number, maxTextChars?: number }} [options]
 * @returns {Promise<string>}
 */
export async function extractPdfText(filePath, options = {}) {
  const maxPages = options.maxPages ?? DEFAULT_PDF_MAX_PAGES
  const maxFileSizeBytes = options.maxFileSizeBytes ?? DEFAULT_MAX_FILE_SIZE_BYTES
  const maxTextChars = options.maxTextChars ?? DEFAULT_MAX_TEXT_CHARS

  await assertFileWithinSizeLimit(filePath, maxFileSizeBytes)

  let doc = null
  try {
    const buffer = await fs.readFile(filePath)
    const uint8 = new Uint8Array(buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength))
    doc = await getDocumentProxy(uint8)

    const pageLimit = Math.min(doc.numPages, maxPages)
    const chunks = []
    let totalChars = 0

    for (let pageNumber = 1; pageNumber <= pageLimit; pageNumber += 1) {
      const page = await doc.getPage(pageNumber)
      const content = await page.getTextContent()
      const pageText = content.items
        .map((item) => (typeof item?.str === 'string' ? item.str : ''))
        .filter((text) => text.length > 0)
        .join(' ')

      if (pageText.length > 0) {
        chunks.push(pageText)
        totalChars += pageText.length + 1
      }

      if (totalChars >= maxTextChars) {
        break
      }
    }

    return chunks.join('\n').trim().slice(0, maxTextChars)
  } catch (error) {
    if (error instanceof MetadataExtractionError) {
      throw error
    }
    const info = extractErrorInfo(error)
    throw new MetadataExtractionError(`Failed to extract PDF text: ${info.message}`, {
      filePath,
      code: info.code
    })
  } finally {
    if (doc) {
      if (typeof doc.destroy === 'function') {
        await doc.destroy().catch(() => {})
      } else if (typeof doc.cleanup === 'function') {
        await doc.cleanup().catch(() => {})
      }
      if (typeof doc.loadingTask?.destroy === 'function') {
        await doc.loadingTask.destroy().catch(() => {})
      }
    }
  }
}

/**
 * Extracts a bounded UTF-8 text preview from a plain-text file.
 *
 * @param {string} filePath
 * @param {{ maxFileSizeBytes?: number, maxTextChars?: number }} [options]
 * @returns {Promise<string>}
 */
export async function extractPlainText(filePath, options = {}) {
  const maxFileSizeBytes = options.maxFileSizeBytes ?? DEFAULT_MAX_FILE_SIZE_BYTES
  const maxTextChars = options.maxTextChars ?? DEFAULT_MAX_TEXT_CHARS

  const stats = await assertFileWithinSizeLimit(filePath, maxFileSizeBytes)
  if (stats.size === 0) {
    return ''
  }

  const bytesToRead = Math.min(stats.size, maxTextChars * 4)
  let handle = null
  try {
    handle = await fs.open(filePath, 'r')
    const buffer = Buffer.allocUnsafe(bytesToRead)
    const { bytesRead } = await handle.read(buffer, 0, bytesToRead, 0)
    return buffer.subarray(0, bytesRead).toString('utf8').slice(0, maxTextChars)
  } catch (error) {
    if (error instanceof MetadataExtractionError) {
      throw error
    }
    const info = extractErrorInfo(error)
    throw new MetadataExtractionError(`Failed to read plain text preview: ${info.message}`, {
      filePath,
      code: info.code
    })
  } finally {
    if (handle) {
      await handle.close().catch(() => {})
    }
  }
}

/**
 * Dispatches bounded text extraction based on file extension and contentInspection settings.
 *
 * @param {string} filePath
 * @param {string} extension
 * @param {{
 *   enabled?: boolean,
 *   pdfMaxPages?: number,
 *   maxFileSizeBytes?: number,
 *   maxTextChars?: number,
 *   textExtensions?: ReadonlyArray<string>
 * }} [contentConfig]
 * @returns {Promise<string>}
 */
export async function extractTextContent(filePath, extension, contentConfig = {}) {
  if (contentConfig.enabled === false) {
    return ''
  }

  const normalizedExt = extension.toLowerCase()
  const maxFileSizeBytes = contentConfig.maxFileSizeBytes ?? DEFAULT_MAX_FILE_SIZE_BYTES
  const maxTextChars = contentConfig.maxTextChars ?? DEFAULT_MAX_TEXT_CHARS

  if (normalizedExt === '.pdf') {
    return extractPdfText(filePath, {
      maxPages: contentConfig.pdfMaxPages ?? DEFAULT_PDF_MAX_PAGES,
      maxFileSizeBytes,
      maxTextChars
    })
  }

  const textExts = contentConfig.textExtensions ?? []
  if (textExts.includes(normalizedExt)) {
    return extractPlainText(filePath, { maxFileSizeBytes, maxTextChars })
  }

  return ''
}

/**
 * Extracts EXIF capture/creation date from an image buffer if available.
 *
 * @param {string} filePath
 * @param {number} [maxFileSizeBytes]
 * @returns {Promise<Date | null>}
 */
export async function extractImageDate(filePath, maxFileSizeBytes = DEFAULT_MEDIA_MAX_BYTES) {
  await assertFileWithinSizeLimit(filePath, maxFileSizeBytes)

  try {
    const buffer = await fs.readFile(filePath)
    const exif = await exifr.parse(buffer, ['DateTimeOriginal', 'CreateDate', 'ModifyDate'])
    if (!exif || typeof exif !== 'object') {
      return null
    }

    const candidate = exif.DateTimeOriginal ?? exif.CreateDate ?? exif.ModifyDate ?? null
    if (candidate instanceof Date && !Number.isNaN(candidate.getTime())) {
      return candidate
    }
    return null
  } catch (error) {
    const info = extractErrorInfo(error)
    throw new MetadataExtractionError(`Failed to extract EXIF metadata: ${info.message}`, {
      filePath,
      code: info.code
    })
  }
}

/**
 * Extracts artist, album, and genre tags from an audio file buffer.
 *
 * @param {string} filePath
 * @param {string} extension
 * @param {number} [maxFileSizeBytes]
 * @returns {Promise<Readonly<{ artist: string | null, album: string | null, genre: string | null }>>}
 */
export async function extractAudioTags(filePath, extension, maxFileSizeBytes = DEFAULT_MEDIA_MAX_BYTES) {
  await assertFileWithinSizeLimit(filePath, maxFileSizeBytes)

  try {
    const buffer = await fs.readFile(filePath)
    const metadata = await parseBuffer(buffer, { path: filePath, size: buffer.length })
    const common = metadata?.common ?? {}
    const genreList = Array.isArray(common.genres)
      ? common.genres
      : Array.isArray(common.genre)
        ? common.genre
        : []
    return Object.freeze({
      artist: common.artist ?? common.albumartist ?? null,
      album: common.album ?? null,
      genre: genreList.length > 0 ? genreList[0] : null
    })
  } catch (error) {
    const info = extractErrorInfo(error)
    throw new MetadataExtractionError(`Failed to extract audio tags (${extension}): ${info.message}`, {
      filePath,
      code: info.code
    })
  }
}

/**
 * Resolves a fallback date from file mtime or current clock.
 *
 * @param {string} filePath
 * @param {() => Date} now
 * @returns {Promise<Date>}
 */
async function resolveFallbackDate(filePath, now) {
  try {
    const stats = await fs.stat(filePath)
    if (stats.mtime instanceof Date && !Number.isNaN(stats.mtime.getTime())) {
      return stats.mtime
    }
  } catch {
    // Fall back to current time if stat fails.
  }
  return now()
}

/**
 * Extracts only the metadata required by the placeholders present in a destination template.
 * Absorbs extraction errors safely via onWarning and returns clean fallbacks.
 *
 * @param {string} filePath
 * @param {string} extension
 * @param {ReadonlyArray<string>} placeholders
 * @param {{
 *   now?: () => Date,
 *   onWarning?: (message: string, context: Record<string, unknown>) => void
 * }} [options]
 * @returns {Promise<Readonly<{
 *   date: Date,
 *   artist: string | null,
 *   album: string | null,
 *   genre: string | null,
 *   ext: string
 * }>>}
 */
export async function extractTemplateMetadata(filePath, extension, placeholders, options = {}) {
  const now = options.now ?? (() => new Date())
  const onWarning = options.onWarning
  const normalizedExt = extension.toLowerCase()
  const placeholderSet = new Set(placeholders)

  const needsDate = DATE_PLACEHOLDERS.some((key) => placeholderSet.has(key))
  const needsAudio = AUDIO_PLACEHOLDERS.some((key) => placeholderSet.has(key))

  let date = now()
  if (needsDate) {
    let exifDate = null
    if (IMAGE_EXTENSIONS.has(normalizedExt)) {
      try {
        exifDate = await extractImageDate(filePath)
      } catch (error) {
        const info = extractErrorInfo(error)
        onWarning?.('No se pudo leer fecha EXIF de imagen; se usa fecha del archivo', {
          archivo: filePath,
          codigo: info.code,
          detalle: info.message
        })
      }
    }
    date = exifDate ?? (await resolveFallbackDate(filePath, now))
  }

  let audioTags = { artist: null, album: null, genre: null }
  if (needsAudio && AUDIO_EXTENSIONS.has(normalizedExt)) {
    try {
      audioTags = await extractAudioTags(filePath, normalizedExt)
    } catch (error) {
      const info = extractErrorInfo(error)
      onWarning?.('No se pudieron leer etiquetas de audio; se usa valor por defecto', {
        archivo: filePath,
        codigo: info.code,
        detalle: info.message
      })
    }
  }

  return Object.freeze({
    date,
    artist: audioTags.artist,
    album: audioTags.album,
    genre: audioTags.genre,
    ext: normalizedExt.replace(/^\.+/, '')
  })
}
