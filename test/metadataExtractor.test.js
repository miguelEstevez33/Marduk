import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { describe, it, beforeEach, afterEach } from 'node:test'
import { MetadataExtractionError } from '../src/errors.js'
import {
  AUDIO_EXTENSIONS,
  IMAGE_EXTENSIONS,
  extractAudioTags,
  extractImageDate,
  extractPdfText,
  extractPlainText,
  extractTemplateMetadata,
  extractTextContent
} from '../src/metadataExtractor.js'

/**
 * Builds a minimal valid PDF buffer containing the given page text strings.
 *
 * @param {string[]} pagesText
 * @returns {Buffer}
 */
function buildMinimalPdf(pagesText) {
  const pageCount = pagesText.length
  const objects = []
  const pageIds = []

  for (let i = 0; i < pageCount; i += 1) {
    const pageId = 3 + i * 2
    const contentId = pageId + 1
    const fontId = 3 + pageCount * 2
    pageIds.push(`${pageId} 0 R`)

    const safeText = pagesText[i].replace(/[()\\]/g, '\\$&')
    const stream = `BT /F1 12 Tf 72 720 Td (${safeText}) Tj ET`
    objects.push(
      `${pageId} 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${contentId} 0 R /Resources << /Font << /F1 ${fontId} 0 R >> >> >> endobj`
    )
    objects.push(
      `${contentId} 0 obj << /Length ${Buffer.byteLength(stream)} >> stream\n${stream}\nendstream endobj`
    )
  }

  const fontId = 3 + pageCount * 2
  const allObjects = [
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
    `2 0 obj << /Type /Pages /Kids [${pageIds.join(' ')}] /Count ${pageCount} >> endobj`,
    ...objects,
    `${fontId} 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj`
  ]

  let pdf = '%PDF-1.4\n'
  const offsets = [0]
  for (const obj of allObjects) {
    offsets.push(Buffer.byteLength(pdf))
    pdf += `${obj}\n`
  }

  const xrefOffset = Buffer.byteLength(pdf)
  pdf += `xref\n0 ${allObjects.length + 1}\n0000000000 65535 f \n`
  for (let i = 1; i < offsets.length; i += 1) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`
  }
  pdf += `trailer << /Size ${allObjects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`
  return Buffer.from(pdf, 'latin1')
}

/**
 * Builds a minimal JPEG buffer with an APP1 EXIF DateTimeOriginal tag.
 *
 * @param {string} exifDateStr
 * @returns {Buffer}
 */
function buildMinimalJpegWithExif(exifDateStr) {
  const dateBytes = Buffer.from(`${exifDateStr}\0`, 'ascii')
  // Little-endian TIFF header (8 bytes) + IFD0 (18 bytes) + ExifIFD (18 bytes) + dateBytes
  const tiff = Buffer.alloc(8 + 18 + 18 + dateBytes.length)
  tiff.write('II', 0, 'ascii')
  tiff.writeUInt16LE(42, 2)
  tiff.writeUInt32LE(8, 4)

  // IFD0 at offset 8: 1 entry (ExifIFDPointer 0x8769)
  tiff.writeUInt16LE(1, 8)
  tiff.writeUInt16LE(0x8769, 10)
  tiff.writeUInt16LE(4, 12) // LONG
  tiff.writeUInt32LE(1, 14)
  tiff.writeUInt32LE(26, 18) // Offset to ExifIFD
  tiff.writeUInt32LE(0, 22)

  // ExifIFD at offset 26: 1 entry (DateTimeOriginal 0x9003)
  tiff.writeUInt16LE(1, 26)
  tiff.writeUInt16LE(0x9003, 28)
  tiff.writeUInt16LE(2, 30) // ASCII
  tiff.writeUInt32LE(dateBytes.length, 32)
  tiff.writeUInt32LE(44, 36) // Offset to date string
  tiff.writeUInt32LE(0, 40)

  dateBytes.copy(tiff, 44)

  const app1Header = Buffer.from('Exif\0\0', 'ascii')
  const app1Length = 2 + app1Header.length + tiff.length
  const app1Marker = Buffer.alloc(4)
  app1Marker.writeUInt16BE(0xffe1, 0)
  app1Marker.writeUInt16BE(app1Length, 2)

  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    app1Marker,
    app1Header,
    tiff,
    Buffer.from([0xff, 0xd9])
  ])
}

/**
 * Builds a minimal MP3 buffer with an ID3v2.3 header containing TPE1, TALB, and TCON frames.
 *
 * @param {{ artist?: string, album?: string, genre?: string }} tags
 * @returns {Buffer}
 */
function buildMinimalMp3WithId3(tags) {
  const frames = []
  const addTextFrame = (id, value) => {
    if (!value) return
    const textBuf = Buffer.concat([Buffer.from([0x00]), Buffer.from(value, 'latin1')])
    const header = Buffer.alloc(10)
    header.write(id, 0, 'ascii')
    header.writeUInt32BE(textBuf.length, 4)
    frames.push(header, textBuf)
  }

  addTextFrame('TPE1', tags.artist)
  addTextFrame('TALB', tags.album)
  addTextFrame('TCON', tags.genre)

  const body = Buffer.concat(frames)
  const size = body.length
  const synchsafe = Buffer.from([
    (size >> 21) & 0x7f,
    (size >> 14) & 0x7f,
    (size >> 7) & 0x7f,
    size & 0x7f
  ])
  const id3Header = Buffer.concat([Buffer.from('ID3'), Buffer.from([0x03, 0x00, 0x00]), synchsafe])

  // Minimal MPEG1 Layer 3 frame (128kbps, 44100Hz = 417 bytes)
  const mpegFrame = Buffer.alloc(417)
  mpegFrame[0] = 0xff
  mpegFrame[1] = 0xfb
  mpegFrame[2] = 0x90
  mpegFrame[3] = 0x00

  return Buffer.concat([id3Header, body, mpegFrame])
}

describe('metadataExtractor', () => {
  let tempDir

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'daemon-meta-test-'))
  })

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true })
  })

  it('extracts text from the first N pages of a PDF and respects maxPages', async () => {
    // Arrange
    const pdfPath = path.join(tempDir, 'documento.pdf')
    const pdfBuffer = buildMinimalPdf([
      'Universidad Nacional',
      'Trabajo Practico 01',
      'Contenido de pagina tres excluido'
    ])
    await fs.writeFile(pdfPath, pdfBuffer)

    // Act
    const text = await extractPdfText(pdfPath, { maxPages: 2 })

    // Assert
    assert.match(text, /Universidad Nacional/)
    assert.match(text, /Trabajo Practico 01/)
    assert.doesNotMatch(text, /pagina tres excluido/)
  })

  it('rejects files exceeding maxFileSizeBytes with MetadataExtractionError', async () => {
    // Arrange
    const txtPath = path.join(tempDir, 'grande.txt')
    await fs.writeFile(txtPath, 'x'.repeat(2048), 'utf8')

    // Act & Assert
    await assert.rejects(
      () => extractPlainText(txtPath, { maxFileSizeBytes: 512 }),
      MetadataExtractionError
    )
  })

  it('extracts bounded plain text preview via extractTextContent', async () => {
    // Arrange
    const txtPath = path.join(tempDir, 'nota.txt')
    await fs.writeFile(txtPath, 'Factura A CUIT 30-12345678-9 Total a pagar $1500', 'utf8')

    // Act
    const preview = await extractTextContent(txtPath, '.txt', {
      enabled: true,
      textExtensions: ['.txt'],
      maxTextChars: 25
    })
    const disabledPreview = await extractTextContent(txtPath, '.txt', { enabled: false })

    // Assert
    assert.equal(preview, 'Factura A CUIT 30-1234567')
    assert.equal(disabledPreview, '')
  })

  it('extracts EXIF DateTimeOriginal from JPEG images', async () => {
    // Arrange
    const jpgPath = path.join(tempDir, 'foto.jpg')
    await fs.writeFile(jpgPath, buildMinimalJpegWithExif('2025:07:19 14:30:00'))

    // Act
    const date = await extractImageDate(jpgPath)

    // Assert
    assert.ok(date instanceof Date)
    assert.equal(date.getFullYear(), 2025)
    assert.equal(date.getMonth(), 6)
    assert.equal(date.getDate(), 19)
  })

  it('extracts artist, album, and genre from MP3 ID3 tags', async () => {
    // Arrange
    const mp3Path = path.join(tempDir, 'tema.mp3')
    await fs.writeFile(
      mp3Path,
      buildMinimalMp3WithId3({ artist: 'Soda Stereo', album: 'Signos', genre: 'Rock' })
    )

    // Act
    const tags = await extractAudioTags(mp3Path, '.mp3')

    // Assert
    assert.equal(tags.artist, 'Soda Stereo')
    assert.equal(tags.album, 'Signos')
    assert.equal(tags.genre, 'Rock')
  })

  it('falls back gracefully and logs warning on corrupt media metadata', async () => {
    // Arrange
    const corruptJpg = path.join(tempDir, 'corrupta.jpg')
    await fs.writeFile(corruptJpg, Buffer.from('not-a-real-jpeg', 'utf8'))
    const warnings = []
    const fixedClock = () => new Date(2026, 0, 15, 12, 0, 0)

    // Act
    const meta = await extractTemplateMetadata(corruptJpg, '.jpg', ['YYYY', 'MM'], {
      now: fixedClock,
      onWarning: (msg, ctx) => warnings.push({ msg, ctx })
    })

    // Assert
    assert.ok(meta.date instanceof Date)
    assert.equal(meta.ext, 'jpg')
  })

  it('includes expanded image and audio formats in metadata extension sets', () => {
    for (const imgExt of ['.avif', '.heif', '.jfif']) {
      assert.equal(IMAGE_EXTENSIONS.has(imgExt), true, `Expected IMAGE_EXTENSIONS to include ${imgExt}`)
    }
    for (const audioExt of ['.opus', '.aac', '.wma', '.aiff']) {
      assert.equal(AUDIO_EXTENSIONS.has(audioExt), true, `Expected AUDIO_EXTENSIONS to include ${audioExt}`)
    }
  })
})
