import path from 'node:path'
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { PathValidationError } from '../src/errors.js'
import {
  ALLOWED_TEMPLATE_VARS,
  findUnsupportedPlaceholders,
  getTemplatePlaceholders,
  hasMalformedPlaceholders,
  hasTemplatePlaceholders,
  renderDestinationTemplate,
  sanitizePathSegment,
  sanitizeSuggestedFileName
} from '../src/templateResolver.js'

describe('templateResolver', () => {
  it('detects supported, unsupported, and malformed placeholders', () => {
    // Arrange
    const valid = 'Downloads\\Imagenes\\{YYYY}-{MM}'
    const unsupported = 'Downloads\\{YYYY}\\{secret}\\{foo}'
    const malformed = 'Downloads\\{YYYY'

    // Act & Assert
    assert.equal(ALLOWED_TEMPLATE_VARS.includes('YYYY'), true)
    assert.deepEqual(getTemplatePlaceholders(valid), ['YYYY', 'MM'])
    assert.equal(hasTemplatePlaceholders(valid), true)
    assert.equal(hasTemplatePlaceholders('Downloads\\Static'), false)
    assert.deepEqual(findUnsupportedPlaceholders(unsupported), ['secret', 'foo'])
    assert.equal(hasMalformedPlaceholders(valid), false)
    assert.equal(hasMalformedPlaceholders(malformed), true)
  })

  it('sanitizes Windows forbidden characters, traversal dots, and reserved device names', () => {
    // Arrange & Act & Assert
    assert.equal(sanitizePathSegment('AC/DC: Live*2026?'), 'AC_DC_ Live_2026_')
    assert.equal(sanitizePathSegment('..'), 'Desconocido')
    assert.equal(sanitizePathSegment('   ...  '), 'Desconocido')
    assert.equal(sanitizePathSegment('CON'), '_CON')
    assert.equal(sanitizePathSegment('nul.txt'), '_nul.txt')
    assert.equal(sanitizePathSegment(null, 'SinArtista'), 'SinArtista')
    assert.equal(sanitizePathSegment('a'.repeat(80)).length, 60)
  })

  it('sanitizes AI suggested filenames while preserving the original extension strictly', () => {
    // Arrange & Act & Assert
    assert.equal(
      sanitizeSuggestedFileName('..\\..\\evil/Factura Enero 2026.exe', '.pdf'),
      'Factura Enero 2026.exe.pdf'
    )
    assert.equal(
      sanitizeSuggestedFileName('Resumen_Clase.PDF', '.pdf'),
      'Resumen_Clase.pdf'
    )
    assert.equal(sanitizeSuggestedFileName('CON', '.pdf'), '_CON.pdf')
    assert.equal(sanitizeSuggestedFileName('..', '.pdf'), null)
    assert.equal(sanitizeSuggestedFileName('   ', '.pdf'), null)
  })

  it('renders destination templates with metadata and blocks baseDir escape attempts', () => {
    // Arrange
    const baseDir = path.resolve('C:\\Users\\TestUser')
    const metadata = {
      date: new Date(2026, 11, 4, 9, 0, 0),
      artist: '..\\..\\Windows',
      album: 'Signos',
      genre: 'Rock',
      ext: '.mp3'
    }

    // Act
    const imageDir = renderDestinationTemplate('Downloads\\Imagenes\\{YYYY}-{MM}-{DD}', metadata, baseDir)
    const audioDir = renderDestinationTemplate('Downloads\\Audio\\{artist}\\{album}', metadata, baseDir)
    const extDir = renderDestinationTemplate('Downloads\\Otros\\{ext}\\{genre}', metadata, baseDir)

    // Assert
    assert.equal(imageDir, path.join(baseDir, 'Downloads', 'Imagenes', '2026-12-04'))
    assert.equal(audioDir, path.join(baseDir, 'Downloads', 'Audio', '_.._Windows', 'Signos'))
    assert.equal(extDir, path.join(baseDir, 'Downloads', 'Otros', 'mp3', 'Rock'))
    assert.throws(
      () => renderDestinationTemplate('..\\outside\\{YYYY}', metadata, baseDir),
      PathValidationError
    )
  })
})
