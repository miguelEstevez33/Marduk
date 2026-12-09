import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { describe, it, beforeEach, afterEach } from 'node:test'
import { loadConfig, parseRulesConfig, resolveSafePath } from '../src/config.js'
import { ConfigValidationError, PathValidationError } from '../src/errors.js'

describe('config', () => {
  let tempDir

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'daemon-config-test-'))
  })

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true })
  })

  it('resolves valid relative destination strictly inside baseDir', () => {
    // Arrange
    const baseDir = tempDir

    // Act
    const resolved = resolveSafePath(baseDir, 'Documents\\Facultad')

    // Assert
    assert.equal(resolved, path.join(path.resolve(baseDir), 'Documents', 'Facultad'))
  })

  it('throws PathValidationError on directory traversal or null bytes', () => {
    // Arrange
    const baseDir = tempDir

    // Act & Assert
    assert.throws(() => resolveSafePath(baseDir, '..\\Windows\\System32'), PathValidationError)
    assert.throws(() => resolveSafePath(baseDir, 'Documents\0bad'), PathValidationError)
    assert.throws(() => resolveSafePath(baseDir, 'C:\\Windows'), PathValidationError)
  })

  it('parses valid config, normalizes extensions, and deep-freezes result', () => {
    // Arrange
    const raw = {
      settings: {
        ignoredExtensions: ['.CRDOWNLOAD', '.Part']
      },
      rules: [
        {
          name: 'Estudios',
          destination: 'Documents\\Estudios',
          extensions: ['.PDF', '.Docx'],
          keywords: ['universidad']
        }
      ]
    }

    // Act
    const config = parseRulesConfig(raw, { baseDir: tempDir })

    // Assert
    assert.equal(config.watchDir, path.join(path.resolve(tempDir), 'Downloads'))
    assert.deepEqual(config.settings.ignoredExtensions, ['.crdownload', '.part'])
    assert.deepEqual(config.rules[0].extensions, ['.pdf', '.docx'])
    assert.equal(Object.isFrozen(config), true)
    assert.equal(Object.isFrozen(config.rules), true)
    assert.equal(Object.isFrozen(config.rules[0]), true)
  })

  it('throws ConfigValidationError when destination escapes baseDir via traversal', () => {
    // Arrange
    const raw = {
      rules: [
        {
          name: 'Malicious',
          destination: '../outside',
          extensions: ['.pdf']
        }
      ]
    }

    // Act & Assert
    assert.throws(() => parseRulesConfig(raw, { baseDir: tempDir }), ConfigValidationError)
  })

  it('throws ConfigValidationError when JSON is malformed or file is missing', async () => {
    // Arrange
    const badJsonPath = path.join(tempDir, 'bad.json')
    await fs.writeFile(badJsonPath, '{ invalid json', 'utf8')
    const missingPath = path.join(tempDir, 'missing.json')

    // Act & Assert
    await assert.rejects(() => loadConfig(badJsonPath, { baseDir: tempDir }), ConfigValidationError)
    await assert.rejects(() => loadConfig(missingPath, { baseDir: tempDir }), ConfigValidationError)
  })

  it('loads real rules.json from project root cleanly', async () => {
    // Arrange
    const rulesPath = path.resolve('rules.json')

    // Act
    const config = await loadConfig(rulesPath, { baseDir: tempDir })

    // Assert
    assert.equal(config.rules.length, 12)
    assert.equal(config.rules[0].name, 'Estudios')
    assert.equal(config.rules[1].name, 'Facturas y Comprobantes')
    assert.equal(config.settings.aiFallback.enabled, false)
    assert.equal(config.settings.contentInspection.enabled, true)

    const ruleNames = config.rules.map((rule) => rule.name)
    for (const expected of [
      'Videos',
      'Libros y Ebooks',
      'Fuentes',
      'Código y Datos',
      'Diseño 3D y CAD',
      'Torrents'
    ]) {
      assert.ok(ruleNames.includes(expected), `Expected rule "${expected}" in rules.json`)
    }

    const catchAllSeen = new Map()
    const riskySet = new Set(config.settings.security.riskyExtensions)
    for (const rule of config.rules) {
      for (const ext of rule.extensions) {
        assert.equal(
          riskySet.has(ext),
          false,
          `Risky extension "${ext}" must not appear in rule "${rule.name}"`
        )
      }

      const isCatchAll =
        rule.keywords.length === 0 &&
        rule.regex.length === 0 &&
        rule.contentKeywords.length === 0 &&
        rule.contentRegex.length === 0
      if (isCatchAll) {
        for (const ext of rule.extensions) {
          assert.equal(
            catchAllSeen.has(ext),
            false,
            `Duplicate catch-all extension "${ext}" in "${rule.name}" (already in "${catchAllSeen.get(ext)}")`
          )
          catchAllSeen.set(ext, rule.name)
        }
      }
    }
  })

  it('validates regex patterns, ReDoS nested quantifiers, template placeholders, and aiFallback config', () => {
    // Valid advanced rule + AI config
    const valid = parseRulesConfig(
      {
        settings: {
          contentInspection: { pdfMaxPages: 2, maxTextChars: 4000 },
          aiFallback: {
            enabled: true,
            provider: 'gemini',
            model: 'gemini-2.5-flash',
            apiKeyEnvVar: 'GEMINI_API_KEY',
            destinations: [
              {
                name: 'Facturas',
                destination: 'Downloads\\Facturas\\{YYYY}-{MM}',
                description: 'Comprobantes fiscales'
              }
            ]
          }
        },
        rules: [
          {
            name: 'Facturas',
            destination: 'Downloads\\Facturas\\{YYYY}-{MM}',
            extensions: ['.pdf'],
            regex: ['^factura_\\d+$'],
            excludeKeywords: ['borrador'],
            contentKeywords: ['CUIT'],
            matchMode: 'all'
          }
        ]
      },
      { baseDir: tempDir }
    )
    assert.equal(valid.rules[0].matchMode, 'all')
    assert.equal(valid.settings.aiFallback.provider, 'gemini')

    // Rejects invalid regex syntax
    assert.throws(
      () =>
        parseRulesConfig(
          {
            rules: [
              { name: 'BadRegex', destination: 'Downloads\\X', extensions: ['.pdf'], regex: ['[unclosed'] }
            ]
          },
          { baseDir: tempDir }
        ),
      ConfigValidationError
    )

    // Rejects nested-quantifier ReDoS pattern
    assert.throws(
      () =>
        parseRulesConfig(
          {
            rules: [
              { name: 'ReDoS', destination: 'Downloads\\X', extensions: ['.pdf'], regex: ['(a+)+$'] }
            ]
          },
          { baseDir: tempDir }
        ),
      ConfigValidationError
    )

    // Rejects unsupported template placeholder
    assert.throws(
      () =>
        parseRulesConfig(
          {
            rules: [
              { name: 'BadTpl', destination: 'Downloads\\{unknownVar}', extensions: ['.pdf'] }
            ]
          },
          { baseDir: tempDir }
        ),
      ConfigValidationError
    )

    // Rejects non-http endpoint in aiFallback
    assert.throws(
      () =>
        parseRulesConfig(
          {
            settings: { aiFallback: { endpoint: 'file:///etc/passwd' } },
            rules: [{ name: 'Ok', destination: 'Downloads\\Ok', extensions: ['.pdf'] }]
          },
          { baseDir: tempDir }
        ),
      ConfigValidationError
    )
  })

  it('validates watchDirs, sourceDirs, deduplication, ttlPolicies, notifications, tray, and security', () => {
    // Arrange & Act
    const cfg = parseRulesConfig(
      {
        settings: {
          watchDirs: ['Downloads', 'Desktop', 'Downloads'],
          deduplication: { enabled: true, action: 'move', duplicatesDir: 'Downloads\\_Duplicados' },
          ttlPolicies: {
            enabled: true,
            intervalMinutes: 30,
            policies: [{ name: 'Old', directory: 'Downloads\\Instaladores', maxAgeDays: 15, action: 'recycle' }]
          },
          history: { enabled: true, file: 'logs/historial.json', maxEntries: 100 },
          notifications: { enabled: true, cooldownMs: 1500 },
          tray: { enabled: true },
          security: {
            quarantineEnabled: true,
            quarantineDir: 'Downloads\\_Cuarentena',
            virusTotal: { enabled: true, apiKeyEnvVar: 'VIRUSTOTAL_API_KEY' }
          }
        },
        rules: [
          {
            name: 'Escritorio',
            destination: 'Pictures\\Capturas\\{YYYY}\\{MM}',
            sourceDirs: ['Desktop'],
            extensions: ['.png']
          }
        ]
      },
      { baseDir: tempDir }
    )

    // Assert: deduplicated watchDirs + nested template validated
    assert.equal(cfg.watchDirs.length, 2)
    assert.equal(cfg.watchDirs[0], path.join(path.resolve(tempDir), 'Downloads'))
    assert.equal(cfg.watchDirs[1], path.join(path.resolve(tempDir), 'Desktop'))
    assert.equal(cfg.settings.deduplication.enabled, true)
    assert.equal(cfg.settings.security.quarantineEnabled, true)

    // Traversal in security.quarantineDir or rule.sourceDirs is rejected
    assert.throws(
      () =>
        parseRulesConfig(
          {
            settings: { security: { quarantineDir: '..\\outside' } },
            rules: [{ name: 'Ok', destination: 'Downloads\\Ok', extensions: ['.pdf'] }]
          },
          { baseDir: tempDir }
        ),
      ConfigValidationError
    )
    assert.throws(
      () =>
        parseRulesConfig(
          {
            rules: [
              { name: 'BadSrc', destination: 'Downloads\\Ok', sourceDirs: ['..\\bad'], extensions: ['.pdf'] }
            ]
          },
          { baseDir: tempDir }
        ),
      ConfigValidationError
    )
  })

  it('validates imageConversion schema defaults, valid values, and invalid targetFormat', async () => {
    const valid = parseRulesConfig(
      {
        settings: {
          imageConversion: {
            enabled: true,
            sourceExtensions: ['.WEBP'],
            targetFormat: 'jpg',
            quality: 85,
            deleteOriginal: false
          }
        },
        rules: [{ name: 'Img', destination: 'Downloads\\Imagenes', extensions: ['.webp'] }]
      },
      { baseDir: tempDir }
    )
    assert.equal(valid.settings.imageConversion.enabled, true)
    assert.deepEqual(valid.settings.imageConversion.sourceExtensions, ['.webp'])
    assert.equal(valid.settings.imageConversion.targetFormat, 'jpg')
    assert.equal(valid.settings.imageConversion.deleteOriginal, false)

    assert.throws(
      () =>
        parseRulesConfig(
          {
            settings: { imageConversion: { targetFormat: 'bmp' } },
            rules: [{ name: 'Img', destination: 'Downloads\\Imagenes', extensions: ['.webp'] }]
          },
          { baseDir: tempDir }
        ),
      ConfigValidationError
    )

    const realCfg = await loadConfig(path.resolve('rules.json'), { baseDir: tempDir })
    assert.equal(realCfg.settings.imageConversion.enabled, true)
    assert.equal(realCfg.settings.imageConversion.targetFormat, 'png')
    assert.equal(realCfg.settings.imageConversion.deleteOriginal, true)
  })
})
