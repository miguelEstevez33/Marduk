import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { describe, it, beforeEach, afterEach } from 'node:test'
import { SecurityScanError } from '../src/errors.js'
import {
  detectDoubleExtension,
  inspectFileSecurity,
  lookupVirusTotalHash
} from '../src/securityScanner.js'

describe('securityScanner', () => {
  let tempDir

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'daemon-sec-test-'))
  })

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true })
  })

  it('detects disguised double extensions and allows normal compound extensions', () => {
    // Arrange & Act & Assert
    const disguised = detectDoubleExtension('factura_enero.pdf.exe')
    const scriptDisguised = detectDoubleExtension('foto_vacaciones.jpg.ps1')
    const videoDisguised = detectDoubleExtension('pelicula.mp4.exe')
    const archiveDisguised = detectDoubleExtension('archivo.7z.scr')
    const normalArchive = detectDoubleExtension('codigo_fuente.tar.gz')
    const singleExt = detectDoubleExtension('instalador.exe')

    assert.equal(disguised.detected, true)
    assert.equal(disguised.baitExtension, '.pdf')
    assert.equal(disguised.finalExtension, '.exe')
    assert.equal(scriptDisguised.detected, true)
    assert.equal(videoDisguised.detected, true)
    assert.equal(videoDisguised.baitExtension, '.mp4')
    assert.equal(videoDisguised.finalExtension, '.exe')
    assert.equal(archiveDisguised.detected, true)
    assert.equal(archiveDisguised.baitExtension, '.7z')
    assert.equal(archiveDisguised.finalExtension, '.scr')
    assert.equal(normalArchive.detected, false)
    assert.equal(singleExt.detected, false)
  })

  it('quarantines risky extensions and disguised double-extension files', async () => {
    // Arrange
    const downloadsDir = path.join(tempDir, 'Downloads')
    await fs.mkdir(downloadsDir, { recursive: true })
    const ps1Path = path.join(downloadsDir, 'activar.ps1')
    const fakePdfPath = path.join(downloadsDir, 'comprobante.pdf.exe')
    const cleanPdfPath = path.join(downloadsDir, 'apunte.pdf')
    await fs.writeFile(ps1Path, 'Write-Host hi', 'utf8')
    await fs.writeFile(fakePdfPath, 'MZ', 'utf8')
    await fs.writeFile(cleanPdfPath, '%PDF', 'utf8')

    const secConfig = {
      quarantineEnabled: true,
      quarantineDir: 'Downloads\\_Cuarentena',
      riskyExtensions: ['.ps1', '.bat'],
      doubleExtensionCheck: true,
      virusTotal: { enabled: false }
    }

    // Act
    const resPs1 = await inspectFileSecurity(ps1Path, secConfig, tempDir, {
      readZoneFn: async () => ({ zoneId: 3, fromInternet: true })
    })
    const resFake = await inspectFileSecurity(fakePdfPath, secConfig, tempDir, {
      readZoneFn: async () => ({ zoneId: null, fromInternet: false })
    })
    const resClean = await inspectFileSecurity(cleanPdfPath, secConfig, tempDir)

    // Assert
    assert.equal(resPs1.action, 'quarantine')
    assert.equal(resPs1.fromInternet, true)
    assert.equal(resPs1.quarantineDir, path.join(downloadsDir, '_Cuarentena'))
    assert.equal(resFake.action, 'quarantine')
    assert.match(resFake.reasons[0], /Doble extension/)
    assert.equal(resClean.action, 'allow')
  })

  it('queries VirusTotal v3 by SHA-256 with x-apikey header and flags malicious hashes', async () => {
    // Arrange
    let capturedHeaders = null
    const maliciousFetch = async (_url, init) => {
      capturedHeaders = init.headers
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: { attributes: { last_analysis_stats: { malicious: 5, suspicious: 1 } } }
        })
      }
    }
    const notFoundFetch = async () => ({ ok: false, status: 404 })

    // Act
    const vtFlagged = await lookupVirusTotalHash(
      'abc123',
      { apiKeyEnvVar: 'VT_KEY', timeoutMs: 2000, maliciousThreshold: 1 },
      { fetchFn: maliciousFetch, env: { VT_KEY: 'secret-vt' } }
    )
    const vtMissing = await lookupVirusTotalHash(
      'abc123',
      { apiKeyEnvVar: 'VT_KEY', timeoutMs: 2000, maliciousThreshold: 1 },
      { fetchFn: notFoundFetch, env: { VT_KEY: 'secret-vt' } }
    )

    // Assert
    assert.equal(capturedHeaders['x-apikey'], 'secret-vt')
    assert.equal(vtFlagged.flagged, true)
    assert.equal(vtFlagged.malicious, 5)
    assert.equal(vtMissing.found, false)
    assert.equal(vtMissing.flagged, false)
    await assert.rejects(
      () => lookupVirusTotalHash('abc', { apiKeyEnvVar: 'NO_KEY', timeoutMs: 1000, maliciousThreshold: 1 }, { env: {} }),
      SecurityScanError
    )
  })

  it('absorbs VirusTotal errors inside inspectFileSecurity without blocking downloads', async () => {
    // Arrange
    const exePath = path.join(tempDir, 'setup.exe')
    await fs.writeFile(exePath, 'MZ-installer', 'utf8')
    const warnings = []

    // Act
    const result = await inspectFileSecurity(
      exePath,
      {
        quarantineEnabled: true,
        quarantineDir: 'Downloads\\_Cuarentena',
        riskyExtensions: ['.ps1'],
        doubleExtensionCheck: true,
        virusTotal: {
          enabled: true,
          apiKeyEnvVar: 'MISSING_VT_KEY',
          timeoutMs: 1000,
          maliciousThreshold: 1,
          scanExtensions: ['.exe'],
          maxFileSizeBytes: 1024 * 1024
        }
      },
      tempDir,
      {
        env: {},
        logger: {
          warn: async (msg) => {
            warnings.push(msg)
          }
        }
      }
    )

    // Assert
    assert.equal(result.action, 'allow')
    assert.equal(warnings.length, 1)
  })
})
