import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { describe, it, beforeEach, afterEach } from 'node:test'
import { parseRulesConfig } from '../src/config.js'
import { TtlCleanupError } from '../src/errors.js'
import { createTtlScheduler, runTtlSweep, sendToRecycleBin } from '../src/ttlCleaner.js'

describe('ttlCleaner', () => {
  let tempDir
  let installersDir

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'daemon-ttl-test-'))
    installersDir = path.join(tempDir, 'Downloads', 'Instaladores')
    await fs.mkdir(installersDir, { recursive: true })
  })

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true })
  })

  it('passes DAEMON_TARGET_PATH cleanly via env to PowerShell in sendToRecycleBin', async () => {
    // Arrange
    let capturedArgs = null
    let capturedEnv = null
    const targetFile = path.join(installersDir, 'old & setup.exe')

    // Act
    await sendToRecycleBin(targetFile, {
      execFileFn: async (_file, args, opts) => {
        capturedArgs = args
        capturedEnv = opts.env
      }
    })

    // Assert
    assert.ok(capturedArgs.includes('-Command'))
    assert.equal(capturedEnv.DAEMON_TARGET_PATH, path.resolve(targetFile))
    await assert.rejects(
      () =>
        sendToRecycleBin(targetFile, {
          execFileFn: async () => {
            throw new Error('PS error')
          }
        }),
      TtlCleanupError
    )
  })

  it('cleans only expired matching extensions and supports recycle, delete, and dryRun', async () => {
    // Arrange
    const now = new Date(2026, 11, 4, 12, 0, 0)
    const oldExe = path.join(installersDir, 'viejo.exe')
    const freshExe = path.join(installersDir, 'nuevo.exe')
    const oldZip = path.join(installersDir, 'archivo.zip')
    await fs.writeFile(oldExe, 'exe', 'utf8')
    await fs.writeFile(freshExe, 'exe', 'utf8')
    await fs.writeFile(oldZip, 'zip', 'utf8')

    const fortyDaysAgo = new Date(now.getTime() - 40 * 86_400_000)
    const twoDaysAgo = new Date(now.getTime() - 2 * 86_400_000)
    await fs.utimes(oldExe, fortyDaysAgo, fortyDaysAgo)
    await fs.utimes(oldZip, fortyDaysAgo, fortyDaysAgo)
    await fs.utimes(freshExe, twoDaysAgo, twoDaysAgo)

    const config = parseRulesConfig(
      {
        settings: {
          ttlPolicies: {
            enabled: true,
            policies: [
              {
                name: 'Instaladores viejos',
                directory: 'Downloads\\Instaladores',
                extensions: ['.exe'],
                maxAgeDays: 30,
                action: 'recycle'
              },
              {
                name: 'Carpeta inexistente',
                directory: 'Downloads\\NoExiste',
                extensions: [],
                maxAgeDays: 10,
                action: 'delete'
              }
            ]
          }
        },
        rules: [{ name: 'Ok', destination: 'Downloads\\Ok', extensions: ['.exe'] }]
      },
      { baseDir: tempDir }
    )

    const recycled = []
    // Act 1: dryRun
    const dryRes = await runTtlSweep(config, {
      dryRun: true,
      now: () => now,
      recycleFn: async (p) => recycled.push(p)
    })
    assert.equal(dryRes.cleaned, 1)
    assert.equal(recycled.length, 0)

    // Act 2: real recycle sweep
    const realRes = await runTtlSweep(config, {
      now: () => now,
      recycleFn: async (p) => recycled.push(p)
    })
    assert.equal(realRes.cleaned, 1)
    assert.deepEqual(recycled, [oldExe])

    // Act 3: delete action on oldZip via scheduler.runNow
    const deleteConfig = parseRulesConfig(
      {
        settings: {
          ttlPolicies: {
            enabled: true,
            policies: [
              {
                name: 'Borrar zips viejos',
                directory: 'Downloads\\Instaladores',
                extensions: ['.zip'],
                maxAgeDays: 15,
                action: 'delete'
              }
            ]
          }
        },
        rules: [{ name: 'Ok', destination: 'Downloads\\Ok', extensions: ['.zip'] }]
      },
      { baseDir: tempDir }
    )
    const scheduler = createTtlScheduler({
      getConfig: () => deleteConfig,
      now: () => now
    })
    scheduler.start()
    const delRes = await scheduler.runNow()
    scheduler.stop()

    assert.equal(delRes.cleaned, 1)
    await assert.rejects(() => fs.access(oldZip))
    await fs.access(freshExe)
  })
})
