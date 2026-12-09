import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { describe, it, beforeEach, afterEach } from 'node:test'
import { parseCliFlags, runCli } from '../src/cli.js'

describe('cli', () => {
  let tempDir
  let originalBaseDir

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'daemon-cli-test-'))
    originalBaseDir = process.env.DAEMON_BASE_DIR
    process.env.DAEMON_BASE_DIR = tempDir

    await fs.mkdir(path.join(tempDir, 'Downloads'), { recursive: true })
    await fs.writeFile(
      path.join(tempDir, 'rules.json'),
      JSON.stringify({
        settings: {
          watchDirs: ['Downloads'],
          history: { enabled: true, file: 'logs/historial.json', maxEntries: 50 },
          ttlPolicies: {
            enabled: false,
            policies: [
              { name: 'Old', directory: 'Downloads', extensions: ['.tmp'], maxAgeDays: 1, action: 'delete' }
            ]
          }
        },
        rules: [
          { name: 'Docs', destination: 'Documents\\Descargas', extensions: ['.txt'] }
        ]
      }),
      'utf8'
    )
  })

  afterEach(async () => {
    if (originalBaseDir === undefined) {
      delete process.env.DAEMON_BASE_DIR
    } else {
      process.env.DAEMON_BASE_DIR = originalBaseDir
    }
    await fs.rm(tempDir, { recursive: true, force: true })
  })

  it('parses CLI flags cleanly', () => {
    assert.deepEqual(parseCliFlags(['--dry-run', '--batch', '--count', '4', '--limit', '10']), {
      dryRun: true,
      batch: true,
      count: 4,
      limit: 10
    })
  })

  it('runs help, organize, history, undo, clean-ttl, and unknown commands cleanly', async () => {
    // Arrange
    await fs.writeFile(path.join(tempDir, 'Downloads', 'apunte.txt'), 'hola', 'utf8')
    const out = []
    const err = []
    const io = {
      projectRoot: tempDir,
      stdout: (t) => out.push(t),
      stderr: (t) => err.push(t)
    }

    // Act & Assert
    assert.equal(await runCli(['help'], io), 0)
    assert.equal(await runCli(['organize', '--dry-run'], io), 0)
    await fs.access(path.join(tempDir, 'Downloads', 'apunte.txt'))

    assert.equal(await runCli(['organize'], io), 0)
    await fs.access(path.join(tempDir, 'Documents', 'Descargas', 'apunte.txt'))

    assert.equal(await runCli(['history', '--limit', '5'], io), 0)
    assert.match(out.join(''), /apunte\.txt/)

    assert.equal(await runCli(['undo', '--batch'], io), 0)
    await fs.access(path.join(tempDir, 'Downloads', 'apunte.txt'))

    assert.equal(await runCli(['clean-ttl', '--dry-run'], io), 0)
    assert.equal(await runCli(['unknown-cmd'], io), 1)
    assert.match(err.join(''), /Comando desconocido/)
  })
})
