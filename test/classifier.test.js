import path from 'node:path'
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  classifyFile,
  classifyFileSmart,
  isIgnoredFile,
  matchesRule,
  normalizeText
} from '../src/classifier.js'
import { loadConfig, parseRulesConfig } from '../src/config.js'
import { AiClassificationError, MetadataExtractionError, PathValidationError } from '../src/errors.js'

const SAMPLE_BASE_DIR = 'C:\\Users\\TestUser'

const SAMPLE_RULES = [
  {
    name: 'Estudios',
    destination: 'Documents\\Estudios',
    extensions: ['.pdf', '.docx', '.pptx'],
    keywords: ['universidad', 'parcial', 'guia', 'curso', 'algoritmos'],
    caseSensitive: false
  },
  {
    name: 'Instaladores y Comprimidos',
    destination: 'Downloads\\Instaladores',
    extensions: ['.exe', '.msi', '.zip', '.rar', '.7z', '.iso']
  },
  {
    name: 'Imágenes',
    destination: 'Pictures\\Descargas',
    extensions: ['.jpg', '.jpeg', '.png', '.webp', '.svg']
  },
  {
    name: 'Audio',
    destination: 'Music\\Descargas',
    extensions: ['.mp3', '.flac', '.wav', '.ogg', '.m4a']
  },
  {
    name: 'Documentos Generales',
    destination: 'Documents\\Descargas',
    extensions: ['.pdf', '.docx', '.xlsx', '.txt', '.md']
  }
]

describe('classifier', () => {
  it('normalizes accents and case when caseSensitive is false', () => {
    // Arrange & Act
    const normalized = normalizeText('Guía_Algoritmos_Universidad', false)
    const preserved = normalizeText('Guía_Algoritmos_Universidad', true)

    // Assert
    assert.equal(normalized, 'guia_algoritmos_universidad')
    assert.equal(preserved, 'Guía_Algoritmos_Universidad')
  })

  it('ignores temporary download extensions and system files', () => {
    // Arrange
    const ignoredExts = ['.crdownload', '.part', '.tmp', '.opdownload']
    const ignoredFiles = ['desktop.ini', 'thumbs.db']

    // Act & Assert
    assert.equal(isIgnoredFile('C:\\Downloads\\setup.exe.crdownload', ignoredExts, ignoredFiles), true)
    assert.equal(isIgnoredFile('C:\\Downloads\\archivo.part', ignoredExts, ignoredFiles), true)
    assert.equal(isIgnoredFile('C:\\Downloads\\desktop.ini', ignoredExts, ignoredFiles), true)
    assert.equal(isIgnoredFile('C:\\Downloads\\setup.exe', ignoredExts, ignoredFiles), false)
  })

  it('prioritizes Estudios keyword+extension rule over general documents', () => {
    // Arrange
    const filePath = 'C:\\Users\\TestUser\\Downloads\\Guía_Curso_Algoritmos_2026.PDF'

    // Act
    const result = classifyFile(filePath, SAMPLE_RULES, SAMPLE_BASE_DIR)

    // Assert
    assert.ok(result)
    assert.equal(result.ruleName, 'Estudios')
    assert.equal(result.destinationDir, path.resolve(SAMPLE_BASE_DIR, 'Documents', 'Estudios'))
  })

  it('falls back to Documentos Generales when extension matches without Estudios keywords', () => {
    // Arrange
    const filePath = 'C:\\Users\\TestUser\\Downloads\\factura_luz.pdf'

    // Act
    const result = classifyFile(filePath, SAMPLE_RULES, SAMPLE_BASE_DIR)

    // Assert
    assert.ok(result)
    assert.equal(result.ruleName, 'Documentos Generales')
    assert.equal(result.destinationDir, path.resolve(SAMPLE_BASE_DIR, 'Documents', 'Descargas'))
  })

  it('classifies installers, images, and audio to their respective directories', () => {
    // Arrange & Act
    const installer = classifyFile('C:\\Downloads\\node-v24.msi', SAMPLE_RULES, SAMPLE_BASE_DIR)
    const image = classifyFile('C:\\Downloads\\foto.webp', SAMPLE_RULES, SAMPLE_BASE_DIR)
    const audio = classifyFile('C:\\Downloads\\cancion.flac', SAMPLE_RULES, SAMPLE_BASE_DIR)

    // Assert
    assert.equal(installer?.destinationDir, path.resolve(SAMPLE_BASE_DIR, 'Downloads', 'Instaladores'))
    assert.equal(image?.destinationDir, path.resolve(SAMPLE_BASE_DIR, 'Pictures', 'Descargas'))
    assert.equal(audio?.destinationDir, path.resolve(SAMPLE_BASE_DIR, 'Music', 'Descargas'))
  })

  it('returns null when no rule matches or file has no extension', () => {
    // Arrange & Act
    const unknownExt = classifyFile('C:\\Downloads\\video.mkv', SAMPLE_RULES, SAMPLE_BASE_DIR)
    const noExt = classifyFile('C:\\Downloads\\README', SAMPLE_RULES, SAMPLE_BASE_DIR)

    // Assert
    assert.equal(unknownExt, null)
    assert.equal(noExt, null)
  })

  it('throws PathValidationError on invalid filePath', () => {
    assert.throws(() => classifyFile('', SAMPLE_RULES, SAMPLE_BASE_DIR), PathValidationError)
    assert.throws(() => classifyFile('bad\0.pdf', SAMPLE_RULES, SAMPLE_BASE_DIR), PathValidationError)
  })

  it('matches case-sensitive keywords strictly when configured', () => {
    // Arrange
    const strictRule = {
      extensions: ['.pdf'],
      keywords: ['UNI'],
      caseSensitive: true
    }

    // Act & Assert
    assert.equal(matchesRule('apunte_UNI.pdf', '.pdf', strictRule), true)
    assert.equal(matchesRule('apunte_uni.pdf', '.pdf', strictRule), false)
  })

  it('supports regex, excludeKeywords, excludeContentKeywords, contentKeywords, contentRegex, and matchMode all', () => {
    // Arrange
    const facturaRule = {
      extensions: ['.pdf'],
      regex: ['^factura[_-]?\\d{4}'],
      excludeKeywords: ['borrador'],
      contentKeywords: ['CUIT'],
      contentRegex: ['total\\s+a\\s+pagar:\\s*\\$?\\d+'],
      excludeContentKeywords: ['anulada'],
      matchMode: 'all',
      caseSensitive: false
    }

    // Act & Assert
    assert.equal(
      matchesRule('Factura_2026.pdf', '.pdf', facturaRule, {
        contentText: 'CUIT 30-11223344-5 Total a pagar: $2500'
      }),
      true
    )
    assert.equal(
      matchesRule('Factura_2026_borrador.pdf', '.pdf', facturaRule, {
        contentText: 'CUIT 30-11223344-5 Total a pagar: $2500'
      }),
      false
    )
    assert.equal(
      matchesRule('Factura_2026.pdf', '.pdf', facturaRule, {
        contentText: 'CUIT 30-11223344-5 ANULADA Total a pagar: $2500'
      }),
      false
    )
    assert.equal(
      matchesRule('Factura_2026.pdf', '.pdf', facturaRule, {
        contentText: 'Solo CUIT sin total'
      }),
      false
    )
  })

  it('classifyFileSmart skips content extraction when filename already matches in any mode', async () => {
    // Arrange
    const config = parseRulesConfig(
      {
        rules: [
          {
            name: 'Estudios',
            destination: 'Documents\\Estudios',
            extensions: ['.pdf'],
            keywords: ['universidad'],
            contentKeywords: ['Universidad Nacional']
          }
        ]
      },
      { baseDir: SAMPLE_BASE_DIR }
    )
    let extractCalls = 0

    // Act
    const result = await classifyFileSmart(
      'C:\\Users\\TestUser\\Downloads\\parcial_universidad.pdf',
      config,
      {
        extractTextContentFn: async () => {
          extractCalls += 1
          return ''
        }
      }
    )

    // Assert
    assert.ok(result)
    assert.equal(result.ruleName, 'Estudios')
    assert.equal(result.matchedBy, 'filename')
    assert.equal(extractCalls, 0)
  })

  it('classifyFileSmart inspects content lazily, renders templates, and falls back to AI cleanly', async () => {
    // Arrange
    const config = parseRulesConfig(
      {
        settings: {
          aiFallback: {
            enabled: true,
            provider: 'ollama',
            model: 'llama3.2:3b',
            allowRename: true,
            destinations: [
              {
                name: 'Salud',
                destination: 'Documents\\Salud\\{YYYY}',
                description: 'Estudios medicos y recetas'
              }
            ]
          }
        },
        rules: [
          {
            name: 'Facturas',
            destination: 'Downloads\\Facturas\\{YYYY}-{MM}',
            extensions: ['.pdf'],
            contentKeywords: ['CUIT']
          }
        ]
      },
      { baseDir: SAMPLE_BASE_DIR }
    )

    // Act 1: matches via PDF content
    const contentMatch = await classifyFileSmart(
      'C:\\Users\\TestUser\\Downloads\\documento (1).pdf',
      config,
      {
        extractTextContentFn: async () => 'Factura electronica CUIT 20-12345678-9',
        extractTemplateMetadataFn: async () => ({
          date: new Date(2026, 11, 4, 10, 0, 0),
          artist: null,
          album: null,
          genre: null,
          ext: 'pdf'
        })
      }
    )

    // Act 2: falls back to AI when static rules do not match
    const aiMatch = await classifyFileSmart(
      'C:\\Users\\TestUser\\Downloads\\scan_99.pdf',
      config,
      {
        extractTextContentFn: async () => 'Laboratorio analisis clinicos',
        extractTemplateMetadataFn: async () => ({
          date: new Date(2026, 11, 4, 10, 0, 0),
          artist: null,
          album: null,
          genre: null,
          ext: 'pdf'
        }),
        classifyWithAiFn: async () => ({
          candidateName: 'Salud',
          destinationTemplate: 'Documents\\Salud\\{YYYY}',
          suggestedFileName: 'Analisis_Laboratorio.pdf',
          reason: 'Estudio medico'
        })
      }
    )

    // Assert
    assert.equal(contentMatch?.ruleName, 'Facturas')
    assert.equal(contentMatch?.matchedBy, 'content')
    assert.equal(
      contentMatch?.destinationDir,
      path.resolve(SAMPLE_BASE_DIR, 'Downloads', 'Facturas', '2026-12')
    )
    assert.equal(aiMatch?.ruleName, 'IA: Salud')
    assert.equal(aiMatch?.matchedBy, 'ai')
    assert.equal(aiMatch?.suggestedFileName, 'Analisis_Laboratorio.pdf')
    assert.equal(aiMatch?.destinationDir, path.resolve(SAMPLE_BASE_DIR, 'Documents', 'Salud', '2026'))
  })

  it('classifyFileSmart absorbs metadata and AI errors and returns null safely', async () => {
    // Arrange
    const config = parseRulesConfig(
      {
        settings: {
          aiFallback: { enabled: true }
        },
        rules: [
          {
            name: 'Facturas',
            destination: 'Downloads\\Facturas',
            extensions: ['.pdf'],
            contentKeywords: ['CUIT']
          }
        ]
      },
      { baseDir: SAMPLE_BASE_DIR }
    )
    const warnings = []

    // Act
    const result = await classifyFileSmart(
      'C:\\Users\\TestUser\\Downloads\\desconocido.pdf',
      config,
      {
        logger: {
          warn: async (msg) => {
            warnings.push(msg)
          }
        },
        extractTextContentFn: async () => {
          throw new MetadataExtractionError('PDF too big')
        },
        classifyWithAiFn: async () => {
          throw new AiClassificationError('Ollama offline')
        }
      }
    )

    // Assert
    assert.equal(result, null)
    assert.equal(warnings.length, 2)
  })

  it('classifies videos and all expanded format categories using real rules.json', async () => {
    // Arrange
    const realConfig = await loadConfig(path.resolve('rules.json'), { baseDir: SAMPLE_BASE_DIR })
    const downloadsDir = path.join(SAMPLE_BASE_DIR, 'Downloads')

    const expectedRoutes = [
      ['clip.mp4', 'Videos', path.join(downloadsDir, 'Videos')],
      ['pelicula.mkv', 'Videos', path.join(downloadsDir, 'Videos')],
      ['grabacion.webm', 'Videos', path.join(downloadsDir, 'Videos')],
      ['iphone.mov', 'Videos', path.join(downloadsDir, 'Videos')],
      ['subtitulo.srt', 'Videos', path.join(downloadsDir, 'Videos')],
      ['animacion.gif', 'Imágenes', path.join(downloadsDir, 'Imagenes')],
      ['foto.heic', 'Imágenes', path.join(downloadsDir, 'Imagenes')],
      ['banner.avif', 'Imágenes', path.join(downloadsDir, 'Imagenes')],
      ['diseno.psd', 'Imágenes', path.join(downloadsDir, 'Imagenes')],
      ['nota_voz.opus', 'Audio', null],
      ['pista.aac', 'Audio', null],
      ['master.aiff', 'Audio', null],
      ['app.msix', 'Instaladores y Comprimidos', path.join(downloadsDir, 'Instaladores')],
      ['backup.tar', 'Instaladores y Comprimidos', path.join(downloadsDir, 'Instaladores')],
      ['archivo.gz', 'Instaladores y Comprimidos', path.join(downloadsDir, 'Instaladores')],
      ['juego.apk', 'Instaladores y Comprimidos', path.join(downloadsDir, 'Instaladores')],
      ['presentacion.pptx', 'Documentos Generales', path.join(downloadsDir, 'Documentos')],
      ['texto.odt', 'Documentos Generales', path.join(downloadsDir, 'Documentos')],
      ['datos.csv', 'Documentos Generales', path.join(downloadsDir, 'Documentos')],
      ['novela.epub', 'Libros y Ebooks', path.join(downloadsDir, 'Libros')],
      ['fuente.ttf', 'Fuentes', path.join(downloadsDir, 'Fuentes')],
      ['web.woff2', 'Fuentes', path.join(downloadsDir, 'Fuentes')],
      ['config.json', 'Código y Datos', path.join(downloadsDir, 'Codigo')],
      ['script.py', 'Código y Datos', path.join(downloadsDir, 'Codigo')],
      ['modulo.ts', 'Código y Datos', path.join(downloadsDir, 'Codigo')],
      ['pieza.stl', 'Diseño 3D y CAD', path.join(downloadsDir, 'Diseno3D')],
      ['escena.blend', 'Diseño 3D y CAD', path.join(downloadsDir, 'Diseno3D')],
      ['ubuntu.torrent', 'Torrents', path.join(downloadsDir, 'Torrents')]
    ]

    // Act & Assert
    for (const [fileName, expectedRule, expectedDir] of expectedRoutes) {
      const classified = await classifyFileSmart(path.join(downloadsDir, fileName), realConfig)
      assert.ok(classified, `Expected "${fileName}" to match a rule`)
      assert.equal(classified.ruleName, expectedRule)
      if (expectedDir) {
        assert.equal(classified.destinationDir, expectedDir)
      }
    }

    assert.equal(
      isIgnoredFile(
        path.join(downloadsDir, 'desktop.ini'),
        realConfig.settings.ignoredExtensions,
        realConfig.settings.ignoredFiles
      ),
      true
    )
    assert.equal(
      isIgnoredFile(
        path.join(downloadsDir, 'video.mp4.ytdl'),
        realConfig.settings.ignoredExtensions,
        realConfig.settings.ignoredFiles
      ),
      true
    )
    assert.equal(
      isIgnoredFile(
        path.join(downloadsDir, 'descarga.aria2'),
        realConfig.settings.ignoredExtensions,
        realConfig.settings.ignoredFiles
      ),
      true
    )
  })
})
