import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { describe, it, beforeEach, afterEach } from 'node:test'
import { parseRulesConfig } from '../src/config.js'
import { createLogger } from '../src/logger.js'
import { createDownloadWatcher } from '../src/watcher.js'

/**
 * Polls until predicate returns true or throws on timeout.
 *
 * @param {() => Promise<boolean>} predicate
 * @param {number} timeoutMs
 */
async function waitUntil(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) {
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 60))
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`)
}

describe('watcher integration', () => {
  let tempDir
  let downloadsDir
  let logPath
  let logger
  let watcher

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'daemon-watcher-test-'))
    downloadsDir = path.join(tempDir, 'Downloads')
    logPath = path.join(tempDir, 'logs', 'movimientos.log')
    await fs.mkdir(downloadsDir, { recursive: true })
    logger = createLogger({ logFilePath: logPath })
  })

  afterEach(async () => {
    if (watcher) {
      await watcher.stop()
      watcher = null
    }
    await logger.flush()
    await fs.rm(tempDir, { recursive: true, force: true })
  })

  it('watches real directory, ignores temp files, moves completed files, and avoids loops', async () => {
    // Arrange
    const config = parseRulesConfig(
      {
        settings: {
          watchDir: 'Downloads',
          ignoreInitial: true,
          stabilityThresholdMs: 150,
          pollIntervalMs: 50,
          ignoredExtensions: ['.crdownload', '.part', '.tmp', '.opdownload'],
          ignoredFiles: ['desktop.ini']
        },
        rules: [
          {
            name: 'Estudios',
            destination: 'Documents\\Estudios',
            extensions: ['.pdf'],
            keywords: ['universidad', 'parcial']
          },
          {
            name: 'Instaladores',
            destination: 'Downloads\\Instaladores',
            extensions: ['.exe']
          }
        ]
      },
      { baseDir: tempDir }
    )

    watcher = createDownloadWatcher({
      getConfig: () => config,
      logger
    })
    await watcher.start()

    const tempDownload = path.join(downloadsDir, 'setup.exe.crdownload')
    const facultadPdf = path.join(downloadsDir, 'parcial_universidad.pdf')
    const installerExe = path.join(downloadsDir, 'app_setup.exe')

    // Act
    await fs.writeFile(tempDownload, 'partial', 'utf8')
    await fs.writeFile(facultadPdf, 'pdf-content', 'utf8')
    await fs.writeFile(installerExe, 'exe-content', 'utf8')

    // Assert
    const expectedPdf = path.join(tempDir, 'Documents', 'Estudios', 'parcial_universidad.pdf')
    const expectedExe = path.join(tempDir, 'Downloads', 'Instaladores', 'app_setup.exe')

    await waitUntil(async () => {
      try {
        await fs.access(expectedPdf)
        await fs.access(expectedExe)
        return true
      } catch {
        return false
      }
    })

    // Temp download must remain untouched in Downloads
    await fs.access(tempDownload)
    await logger.flush()
    const logContent = await fs.readFile(logPath, 'utf8')
    assert.match(logContent, /Archivo organizado/)
  })

  it('absorbs move errors without crashing the watcher process', async () => {
    // Arrange
    const config = parseRulesConfig(
      {
        settings: {
          stabilityThresholdMs: 120,
          pollIntervalMs: 50
        },
        rules: [
          {
            name: 'Documentos',
            destination: 'Documents\\Descargas',
            extensions: ['.txt']
          }
        ]
      },
      { baseDir: tempDir }
    )

    watcher = createDownloadWatcher({
      getConfig: () => config,
      logger,
      moveFileFn: async () => {
        const err = new Error('Simulated EPERM')
        err.code = 'EPERM'
        throw err
      }
    })
    await watcher.start()

    const sampleFile = path.join(downloadsDir, 'nota.txt')
    await fs.writeFile(sampleFile, 'hello', 'utf8')

    // Act & Assert
    await waitUntil(async () => {
      await logger.flush()
      try {
        const content = await fs.readFile(logPath, 'utf8')
        return content.includes('Error al organizar archivo') && content.includes('EPERM')
      } catch {
        return false
      }
    })
  })

  it('classifies generic PDF by extracted content and organizes images into {YYYY}-{MM} without lock errors', async () => {
    // Arrange
    const stream = 'BT /F1 12 Tf 72 720 Td (Universidad Nacional Catedra) Tj ET'
    const objects = [
      '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
      '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
      '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj',
      `4 0 obj << /Length ${Buffer.byteLength(stream)} >> stream\n${stream}\nendstream endobj`,
      '5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj'
    ]
    let pdf = '%PDF-1.4\n'
    const offsets = [0]
    for (const obj of objects) {
      offsets.push(Buffer.byteLength(pdf))
      pdf += `${obj}\n`
    }
    const xrefOffset = Buffer.byteLength(pdf)
    pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
    for (let i = 1; i < offsets.length; i += 1) {
      pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`
    }
    pdf += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`

    const config = parseRulesConfig(
      {
        settings: {
          stabilityThresholdMs: 120,
          pollIntervalMs: 50
        },
        rules: [
          {
            name: 'Estudios',
            destination: 'Documents\\Estudios',
            extensions: ['.pdf'],
            contentKeywords: ['Universidad Nacional']
          },
          {
            name: 'Imágenes',
            destination: 'Downloads\\Imagenes\\{YYYY}-{MM}',
            extensions: ['.png']
          }
        ]
      },
      { baseDir: tempDir }
    )

    watcher = createDownloadWatcher({
      getConfig: () => config,
      logger
    })
    await watcher.start()

    const genericPdf = path.join(downloadsDir, 'documento (1).pdf')
    const samplePng = path.join(downloadsDir, 'captura.png')

    // Act
    await fs.writeFile(genericPdf, Buffer.from(pdf, 'latin1'))
    await fs.writeFile(samplePng, Buffer.from('not-exif-png', 'utf8'))
    const stats = await fs.stat(samplePng)
    const year = String(stats.mtime.getFullYear())
    const month = String(stats.mtime.getMonth() + 1).padStart(2, '0')

    const expectedPdf = path.join(tempDir, 'Documents', 'Estudios', 'documento (1).pdf')
    const expectedPng = path.join(tempDir, 'Downloads', 'Imagenes', `${year}-${month}`, 'captura.png')

    // Assert
    await waitUntil(async () => {
      try {
        await fs.access(expectedPdf)
        await fs.access(expectedPng)
        return true
      } catch {
        return false
      }
    })

    await logger.flush()
    const logContent = await fs.readFile(logPath, 'utf8')
    assert.match(logContent, /metodo="content"/)
  })

  it('watches multiple folders, pauses/resumes, quarantines threats, deduplicates, and records undoable history', async () => {
    // Arrange
    const desktopDir = path.join(tempDir, 'Desktop')
    await fs.mkdir(desktopDir, { recursive: true })
    const { createHistoryStore } = await import('../src/historyStore.js')
    const historyStore = createHistoryStore({
      historyFilePath: path.join(tempDir, 'logs', 'historial.json')
    })

    const config = parseRulesConfig(
      {
        settings: {
          watchDirs: ['Downloads', 'Desktop'],
          stabilityThresholdMs: 100,
          pollIntervalMs: 50,
          deduplication: {
            enabled: true,
            action: 'move',
            duplicatesDir: 'Downloads\\_Duplicados'
          },
          security: {
            quarantineEnabled: true,
            quarantineDir: 'Downloads\\_Cuarentena',
            doubleExtensionCheck: true
          }
        },
        rules: [
          {
            name: 'Docs',
            destination: 'Documents\\Descargas',
            sourceDirs: ['Downloads'],
            extensions: ['.txt']
          },
          {
            name: 'Capturas Escritorio',
            destination: 'Pictures\\Capturas',
            sourceDirs: ['Desktop'],
            extensions: ['.png']
          }
        ]
      },
      { baseDir: tempDir }
    )

    watcher = createDownloadWatcher({
      getConfig: () => config,
      logger,
      historyStore
    })
    await watcher.start()

    // Pause blocks real-time processing
    watcher.pause()
    assert.equal(watcher.isPaused(), true)
    const pausedRes = await watcher.processFile(path.join(downloadsDir, 'pausado.txt'))
    assert.equal(pausedRes.status, 'paused')
    watcher.resume()
    assert.equal(watcher.isPaused(), false)

    // Pre-seed a file in Documents\Descargas to trigger SHA-256 deduplication
    const docsDest = path.join(tempDir, 'Documents', 'Descargas')
    await fs.mkdir(docsDest, { recursive: true })
    await fs.writeFile(path.join(docsDest, 'nota.txt'), 'mismo contenido', 'utf8')

    // Act
    await fs.writeFile(path.join(downloadsDir, 'nota.txt'), 'mismo contenido', 'utf8')
    await fs.writeFile(path.join(downloadsDir, 'factura.pdf.exe'), 'MZ', 'utf8')
    await fs.writeFile(path.join(desktopDir, 'screen.png'), 'png', 'utf8')

    const expectedDup = path.join(downloadsDir, '_Duplicados', 'nota.txt')
    const expectedQuarantine = path.join(downloadsDir, '_Cuarentena', 'factura.pdf.exe')
    const expectedPng = path.join(tempDir, 'Pictures', 'Capturas', 'screen.png')

    // Assert
    await waitUntil(async () => {
      try {
        await fs.access(expectedDup)
        await fs.access(expectedQuarantine)
        await fs.access(expectedPng)
        return true
      } catch {
        return false
      }
    })

    const recent = await historyStore.getRecent(10)
    assert.equal(recent.length, 3)

    // Undo latest movement from Desktop
    const undoRes = await historyStore.undoLast({ count: 1 })
    assert.equal(undoRes.undoneCount, 1)
    await historyStore.flush()
  })

  it('converts WebP downloads to PNG in {YYYY}\\{MM}, supports undo, and falls back on corrupt WebP', async () => {
    // Arrange
    const { default: sharp } = await import('sharp')
    const { createHistoryStore } = await import('../src/historyStore.js')
    const historyStore = createHistoryStore({
      historyFilePath: path.join(tempDir, 'logs', 'historial.json')
    })

    const validWebpBuf = await sharp({
      create: { width: 6, height: 6, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 0.5 } }
    })
      .webp()
      .toBuffer()

    const config = parseRulesConfig(
      {
        settings: {
          stabilityThresholdMs: 100,
          pollIntervalMs: 50,
          imageConversion: {
            enabled: true,
            sourceExtensions: ['.webp'],
            targetFormat: 'png',
            deleteOriginal: true
          }
        },
        rules: [
          {
            name: 'Imágenes',
            destination: 'Downloads\\Imagenes\\{YYYY}\\{MM}',
            extensions: ['.webp', '.png']
          }
        ]
      },
      { baseDir: tempDir }
    )

    watcher = createDownloadWatcher({
      getConfig: () => config,
      logger,
      historyStore
    })
    await watcher.start()

    const validWebpPath = path.join(downloadsDir, 'sticker.webp')
    const corruptWebpPath = path.join(downloadsDir, 'rota.webp')

    // Act
    await fs.writeFile(validWebpPath, validWebpBuf)
    await fs.writeFile(corruptWebpPath, Buffer.from('corrupt-webp-data', 'utf8'))

    const stats = await fs.stat(validWebpPath)
    const year = String(stats.mtime.getFullYear())
    const month = String(stats.mtime.getMonth() + 1).padStart(2, '0')
    const expectedPng = path.join(downloadsDir, 'Imagenes', year, month, 'sticker.png')
    const expectedFallbackWebp = path.join(downloadsDir, 'Imagenes', year, month, 'rota.webp')

    // Assert
    await waitUntil(async () => {
      try {
        await fs.access(expectedPng)
        await fs.access(expectedFallbackWebp)
        await logger.flush()
        const currentLog = await fs.readFile(logPath, 'utf8')
        return (
          currentLog.includes('convertidoDesde=".webp"') &&
          currentLog.includes('No se pudo convertir imagen; se mueve archivo original')
        )
      } catch {
        return false
      }
    })

    await assert.rejects(() => fs.access(validWebpPath))
    const logContent = await fs.readFile(logPath, 'utf8')
    assert.match(logContent, /convertidoDesde="\.webp"/)
    assert.match(logContent, /No se pudo convertir imagen; se mueve archivo original/)

    // Undo restores sticker.png to Downloads
    const undoRes = await historyStore.undoLast({ count: 2 })
    assert.equal(undoRes.undoneCount, 2)
    await fs.access(path.join(downloadsDir, 'sticker.png'))
    await historyStore.flush()
  })
})
