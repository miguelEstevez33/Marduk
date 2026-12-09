import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { describe, it, beforeEach, afterEach } from 'node:test'
import { organizeExistingFiles } from '../src/batchOrganizer.js'
import { parseRulesConfig } from '../src/config.js'
import { createHistoryStore } from '../src/historyStore.js'
import { createLogger } from '../src/logger.js'

describe('batchOrganizer', () => {
  let tempDir
  let downloadsDir
  let desktopDir

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'daemon-batch-test-'))
    downloadsDir = path.join(tempDir, 'Downloads')
    desktopDir = path.join(tempDir, 'Desktop')
    await fs.mkdir(downloadsDir, { recursive: true })
    await fs.mkdir(desktopDir, { recursive: true })
  })

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true })
  })

  it('supports dry-run without moving files and full batch organization with batch undo', async () => {
    // Arrange
    const pdfInDownloads = path.join(downloadsDir, 'guia_universidad.pdf')
    const pngInDesktop = path.join(desktopDir, 'captura.png')
    const fakePdfExe = path.join(downloadsDir, 'factura.pdf.exe')
    await fs.writeFile(pdfInDownloads, 'apunte', 'utf8')
    await fs.writeFile(pngInDesktop, 'png-bytes', 'utf8')
    await fs.writeFile(fakePdfExe, 'MZ', 'utf8')

    const config = parseRulesConfig(
      {
        settings: {
          watchDirs: ['Downloads', 'Desktop'],
          security: {
            quarantineEnabled: true,
            quarantineDir: 'Downloads\\_Cuarentena',
            doubleExtensionCheck: true
          }
        },
        rules: [
          {
            name: 'Estudios',
            destination: 'Downloads\\Estudios',
            sourceDirs: ['Downloads'],
            extensions: ['.pdf'],
            keywords: ['universidad']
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

    const logger = createLogger({ logFilePath: path.join(tempDir, 'logs', 'movimientos.log') })
    const historyStore = createHistoryStore({
      historyFilePath: path.join(tempDir, 'logs', 'historial.json')
    })

    // Act 1: dry-run leaves files untouched
    const drySummary = await organizeExistingFiles(config, {
      dryRun: true,
      logger,
      historyStore
    })
    assert.equal(drySummary.scanned, 3)
    assert.equal(drySummary.moved, 2)
    assert.equal(drySummary.quarantined, 1)
    await fs.access(pdfInDownloads)
    await fs.access(pngInDesktop)
    await fs.access(fakePdfExe)

    // Act 2: real batch run
    const realSummary = await organizeExistingFiles(config, {
      dryRun: false,
      logger,
      historyStore
    })
    assert.equal(realSummary.moved, 2)
    assert.equal(realSummary.quarantined, 1)
    await fs.access(path.join(downloadsDir, 'Estudios', 'guia_universidad.pdf'))
    await fs.access(path.join(tempDir, 'Pictures', 'Capturas', 'captura.png'))
    await fs.access(path.join(downloadsDir, '_Cuarentena', 'factura.pdf.exe'))

    // Act 3: undo entire batch
    const undoRes = await historyStore.undoLast({ batch: true })
    assert.equal(undoRes.undoneCount, 3)
    await fs.access(pdfInDownloads)
    await fs.access(pngInDesktop)
    await fs.access(fakePdfExe)
    await logger.flush()
  })
})
