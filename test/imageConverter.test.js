import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { describe, it, beforeEach, afterEach } from 'node:test'
import sharp from 'sharp'
import { ImageConversionError } from '../src/errors.js'
import {
  buildConvertedFileName,
  convertAndMoveImage,
  convertImageBuffer,
  getTargetExtension,
  shouldConvertImage
} from '../src/imageConverter.js'

/**
 * Generates a real WebP image buffer using sharp for deterministic testing.
 *
 * @param {{ r: number, g: number, b: number, alpha?: number }} color
 * @returns {Promise<Buffer>}
 */
async function createTestWebpBuffer(color = { r: 14, g: 165, b: 233, alpha: 0.6 }) {
  return sharp({
    create: {
      width: 8,
      height: 8,
      channels: 4,
      background: color
    }
  })
    .webp()
    .toBuffer()
}

describe('imageConverter', () => {
  let tempDir
  let sourceDir
  let destDir

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'daemon-imgconv-test-'))
    sourceDir = path.join(tempDir, 'Downloads')
    destDir = path.join(tempDir, 'Downloads', 'Imagenes')
    await fs.mkdir(sourceDir, { recursive: true })
  })

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true })
  })

  it('evaluates helper predicates and builds converted filenames cleanly', () => {
    assert.equal(getTargetExtension('png'), '.png')
    assert.equal(getTargetExtension('jpg'), '.jpg')
    assert.equal(buildConvertedFileName('foto.webp', 'png'), 'foto.png')
    assert.equal(buildConvertedFileName('foto.webp', 'jpg'), 'foto.jpg')

    assert.equal(
      shouldConvertImage('.webp', { enabled: true, sourceExtensions: ['.webp'], targetFormat: 'png' }),
      true
    )
    assert.equal(
      shouldConvertImage('.png', { enabled: true, sourceExtensions: ['.webp', '.png'], targetFormat: 'png' }),
      false
    )
    assert.equal(
      shouldConvertImage('.jpeg', { enabled: true, sourceExtensions: ['.webp', '.jpeg'], targetFormat: 'jpg' }),
      false
    )
    assert.equal(
      shouldConvertImage('.webp', { enabled: false, sourceExtensions: ['.webp'], targetFormat: 'png' }),
      false
    )
  })

  it('converts a real WebP to PNG (preserving alpha) and deletes the original WebP', async () => {
    // Arrange
    const webpPath = path.join(sourceDir, 'banner.webp')
    await fs.writeFile(webpPath, await createTestWebpBuffer())

    // Act
    const result = await convertAndMoveImage({
      sourcePath: webpPath,
      destinationDir: destDir,
      ruleName: 'Imágenes',
      conversionConfig: { targetFormat: 'png', quality: 92, deleteOriginal: true }
    })

    // Assert
    assert.equal(result.moved, true)
    assert.equal(result.converted, true)
    assert.equal(result.deletedOriginal, true)
    assert.equal(result.destinationPath, path.join(destDir, 'banner.png'))
    assert.equal(result.restoreSourcePath, path.join(sourceDir, 'banner.png'))

    const outBuf = await fs.readFile(result.destinationPath)
    assert.equal(outBuf.subarray(0, 4).toString('hex'), '89504e47')
    const meta = await sharp(outBuf).metadata()
    assert.equal(meta.format, 'png')
    assert.equal(meta.hasAlpha, true)
    await assert.rejects(() => fs.access(webpPath))
  })

  it('converts a real WebP to JPG and supports deleteOriginal false', async () => {
    // Arrange
    const webpPath = path.join(sourceDir, 'foto.webp')
    await fs.writeFile(webpPath, await createTestWebpBuffer())

    // Act
    const result = await convertAndMoveImage({
      sourcePath: webpPath,
      destinationDir: destDir,
      ruleName: 'Imágenes',
      conversionConfig: { targetFormat: 'jpg', quality: 85, deleteOriginal: false }
    })

    // Assert
    assert.equal(result.destinationPath, path.join(destDir, 'foto.jpg'))
    const jpgBuf = await fs.readFile(result.destinationPath)
    assert.equal(jpgBuf.subarray(0, 2).toString('hex'), 'ffd8')
    // Original .webp was moved to destinationDir rather than deleted
    await fs.access(path.join(destDir, 'foto.webp'))
    await assert.rejects(() => fs.access(webpPath))
  })

  it('handles collisions with date stamp and SHA-256 deduplication (move & delete)', async () => {
    // Arrange
    await fs.mkdir(destDir, { recursive: true })
    const webpBufA = await createTestWebpBuffer({ r: 10, g: 20, b: 30, alpha: 1 })
    const webpBufB = await createTestWebpBuffer({ r: 200, g: 50, b: 50, alpha: 1 })

    const firstPath = path.join(sourceDir, 'meme.webp')
    await fs.writeFile(firstPath, webpBufA)
    await convertAndMoveImage({
      sourcePath: firstPath,
      destinationDir: destDir,
      ruleName: 'Imágenes',
      conversionConfig: { targetFormat: 'png', deleteOriginal: true }
    })

    // Act 1: identical image with deduplication action 'move' -> _Duplicados
    const dupMovePath = path.join(sourceDir, 'meme.webp')
    await fs.writeFile(dupMovePath, webpBufA)
    const dupMoveRes = await convertAndMoveImage({
      sourcePath: dupMovePath,
      destinationDir: destDir,
      ruleName: 'Imágenes',
      baseDir: tempDir,
      conversionConfig: { targetFormat: 'png', deleteOriginal: true },
      deduplication: { enabled: true, action: 'move', duplicatesDir: 'Downloads\\_Duplicados' }
    })
    assert.equal(dupMoveRes.duplicate, true)
    assert.equal(dupMoveRes.duplicateAction, 'moved_to_duplicates')
    assert.equal(dupMoveRes.destinationPath, path.join(sourceDir, '_Duplicados', 'meme.png'))

    // Act 2: identical image with deduplication action 'delete'
    const dupDelPath = path.join(sourceDir, 'meme.webp')
    await fs.writeFile(dupDelPath, webpBufA)
    const dupDelRes = await convertAndMoveImage({
      sourcePath: dupDelPath,
      destinationDir: destDir,
      ruleName: 'Imágenes',
      conversionConfig: { targetFormat: 'png', deleteOriginal: true },
      deduplication: { enabled: true, action: 'delete' }
    })
    assert.equal(dupDelRes.moved, false)
    assert.equal(dupDelRes.duplicate, true)
    assert.equal(dupDelRes.duplicateAction, 'deleted')
    await assert.rejects(() => fs.access(dupDelPath))

    // Act 3: different image with same name renames with _YYYY-MM-DD_1
    const diffPath = path.join(sourceDir, 'meme.webp')
    await fs.writeFile(diffPath, webpBufB)
    const diffRes = await convertAndMoveImage({
      sourcePath: diffPath,
      destinationDir: destDir,
      ruleName: 'Imágenes',
      conversionConfig: { targetFormat: 'png', deleteOriginal: true },
      deduplication: { enabled: true, action: 'move', duplicatesDir: 'Downloads\\_Duplicados' },
      now: () => new Date(2026, 11, 4, 10, 0, 0)
    })
    assert.equal(diffRes.duplicate, false)
    assert.equal(diffRes.renamed, true)
    assert.equal(diffRes.destinationPath, path.join(destDir, 'meme_2026-12-04_1.png'))
  })

  it('throws ImageConversionError on corrupt buffers or oversized files without deleting source', async () => {
    // Arrange
    const corruptPath = path.join(sourceDir, 'rota.webp')
    await fs.writeFile(corruptPath, 'not-a-valid-webp', 'utf8')

    // Act & Assert
    await assert.rejects(
      () => convertImageBuffer(Buffer.from('bad-bytes'), { targetFormat: 'png' }),
      ImageConversionError
    )
    await assert.rejects(
      () =>
        convertAndMoveImage({
          sourcePath: corruptPath,
          destinationDir: destDir,
          ruleName: 'Imágenes',
          conversionConfig: { targetFormat: 'png', deleteOriginal: true }
        }),
      ImageConversionError
    )
    // Source file must still exist intact!
    await fs.access(corruptPath)

    await assert.rejects(
      () =>
        convertAndMoveImage({
          sourcePath: corruptPath,
          destinationDir: destDir,
          ruleName: 'Imágenes',
          conversionConfig: { maxFileSizeBytes: 5 }
        }),
      ImageConversionError
    )
  })
})
