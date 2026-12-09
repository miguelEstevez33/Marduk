import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { describe, it, beforeEach, afterEach } from 'node:test'
import { loadDotEnv, parseEnvContent } from '../src/envLoader.js'

describe('envLoader', () => {
  let tempDir

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'daemon-env-test-'))
  })

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true })
  })

  it('parses comments, export prefixes, quotes, equal signs, and ignores invalid keys', () => {
    const raw = [
      '# Comentario',
      '',
      'PLAIN_KEY=simple_value',
      'export EXPORTED_KEY="line1\\nline2"',
      "SINGLE_QUOTED='valor # literal'",
      'WITH_EQUALS=abc=def=123 # comentario inline',
      'EMPTY_KEY=',
      '123_INVALID=nope'
    ].join('\n')

    const parsed = parseEnvContent(raw)

    assert.equal(parsed.PLAIN_KEY, 'simple_value')
    assert.equal(parsed.EXPORTED_KEY, 'line1\nline2')
    assert.equal(parsed.SINGLE_QUOTED, 'valor # literal')
    assert.equal(parsed.WITH_EQUALS, 'abc=def=123')
    assert.equal(parsed.EMPTY_KEY, '')
    assert.equal('123_INVALID' in parsed, false)
  })

  it('loads .env without overwriting existing env vars and handles missing .env', async () => {
    const missingRes = await loadDotEnv(tempDir, { env: {} })
    assert.equal(missingRes.loaded, false)
    assert.deepEqual(missingRes.keysLoaded, [])

    await fs.writeFile(
      path.join(tempDir, '.env'),
      'GEMINI_API_KEY=from-dotenv\nVIRUSTOTAL_API_KEY=vt-from-dotenv\nEMPTY_VAR=\n',
      'utf8'
    )

    const targetEnv = { GEMINI_API_KEY: 'already-set-in-system' }
    const loadRes = await loadDotEnv(tempDir, { env: targetEnv })

    assert.equal(loadRes.loaded, true)
    assert.deepEqual(loadRes.keysLoaded, ['VIRUSTOTAL_API_KEY'])
    assert.equal(targetEnv.GEMINI_API_KEY, 'already-set-in-system')
    assert.equal(targetEnv.VIRUSTOTAL_API_KEY, 'vt-from-dotenv')
    assert.equal('EMPTY_VAR' in targetEnv, false)
  })
})
