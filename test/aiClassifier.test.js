import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { classifyWithAi, resolveAiCandidates } from '../src/aiClassifier.js'
import { AiClassificationError } from '../src/errors.js'

const SAMPLE_RULES = [
  {
    name: 'Estudios',
    destination: 'Documents\\Estudios',
    extensions: ['.pdf'],
    keywords: ['universidad']
  },
  {
    name: 'Facturas',
    destination: 'Downloads\\Facturas\\{YYYY}-{MM}',
    extensions: ['.pdf']
  }
]

describe('aiClassifier', () => {
  it('returns null immediately when AI fallback is disabled', async () => {
    // Arrange & Act
    const result = await classifyWithAi({
      fileName: 'archivo.pdf',
      extension: '.pdf',
      aiConfig: { enabled: false, provider: 'ollama', model: 'llama3.2:3b', apiKeyEnvVar: 'GEMINI_API_KEY', timeoutMs: 2000, allowRename: false },
      rules: SAMPLE_RULES
    })

    // Assert
    assert.equal(result, null)
  })

  it('classifies via Ollama and sanitizes suggested filename when allowRename is true', async () => {
    // Arrange
    let capturedUrl = ''
    const mockFetch = async (url) => {
      capturedUrl = url
      return {
        ok: true,
        json: async () => ({
          message: {
            content: JSON.stringify({
              destinationName: 'Estudios',
              suggestedName: '../Apunte Algoritmos.exe',
              reason: 'Contiene temas de algoritmos'
            })
          }
        })
      }
    }

    // Act
    const result = await classifyWithAi(
      {
        fileName: 'doc123.pdf',
        extension: '.pdf',
        contentSnippet: 'Arboles binarios y grafos',
        aiConfig: {
          enabled: true,
          provider: 'ollama',
          model: 'llama3.2:3b',
          endpoint: 'http://127.0.0.1:11434/',
          apiKeyEnvVar: 'GEMINI_API_KEY',
          timeoutMs: 3000,
          allowRename: true,
          destinations: []
        },
        rules: SAMPLE_RULES
      },
      { fetchFn: mockFetch }
    )

    // Assert
    assert.equal(capturedUrl, 'http://127.0.0.1:11434/api/chat')
    assert.ok(result)
    assert.equal(result.candidateName, 'Estudios')
    assert.equal(result.destinationTemplate, 'Documents\\Estudios')
    assert.equal(result.suggestedFileName, 'Apunte Algoritmos.exe.pdf')
  })

  it('calls Gemini API with x-goog-api-key header and ignores rename when allowRename is false', async () => {
    // Arrange
    let capturedHeaders = null
    let capturedUrl = ''
    const mockFetch = async (url, init) => {
      capturedUrl = url
      capturedHeaders = init.headers
      return {
        ok: true,
        json: async () => ({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      destinationName: 'Comprobantes',
                      suggestedName: 'Deberia_Ignorarse',
                      reason: 'Es un comprobante'
                    })
                  }
                ]
              }
            }
          ]
        })
      }
    }

    // Act
    const result = await classifyWithAi(
      {
        fileName: 'scan.pdf',
        extension: '.pdf',
        contentSnippet: 'Pago realizado',
        aiConfig: {
          enabled: true,
          provider: 'gemini',
          model: 'gemini-2.5-flash',
          apiKeyEnvVar: 'MY_GEMINI_KEY',
          timeoutMs: 3000,
          allowRename: false,
          destinations: [
            {
              name: 'Comprobantes',
              destination: 'Downloads\\Comprobantes\\{YYYY}',
              description: 'Recibos y comprobantes'
            }
          ]
        },
        rules: SAMPLE_RULES
      },
      { fetchFn: mockFetch, env: { MY_GEMINI_KEY: 'test-secret-key' } }
    )

    // Assert
    assert.match(capturedUrl, /generativelanguage\.googleapis\.com\/v1beta\/models\/gemini-2\.5-flash:generateContent$/)
    assert.equal(capturedHeaders['x-goog-api-key'], 'test-secret-key')
    assert.ok(result)
    assert.equal(result.candidateName, 'Comprobantes')
    assert.equal(result.suggestedFileName, null)
  })

  it('throws AiClassificationError when Gemini API key env var is missing', async () => {
    await assert.rejects(
      () =>
        classifyWithAi(
          {
            fileName: 'scan.pdf',
            extension: '.pdf',
            aiConfig: {
              enabled: true,
              provider: 'gemini',
              model: 'gemini-2.5-flash',
              apiKeyEnvVar: 'MISSING_KEY',
              timeoutMs: 3000,
              allowRename: false,
              destinations: []
            },
            rules: SAMPLE_RULES
          },
          { fetchFn: async () => ({ ok: true }), env: {} }
        ),
      AiClassificationError
    )
  })

  it('rejects hallucinated destinations outside the allowlist by returning null', async () => {
    // Arrange
    const mockFetch = async () => ({
      ok: true,
      json: async () => ({
        message: {
          content: JSON.stringify({
            destinationName: 'C:\\Windows\\System32',
            suggestedName: null,
            reason: 'Hallucinated'
          })
        }
      })
    })

    // Act
    const result = await classifyWithAi(
      {
        fileName: 'archivo.pdf',
        extension: '.pdf',
        aiConfig: {
          enabled: true,
          provider: 'ollama',
          model: 'llama3.2:3b',
          apiKeyEnvVar: 'GEMINI_API_KEY',
          timeoutMs: 3000,
          allowRename: false,
          destinations: []
        },
        rules: SAMPLE_RULES
      },
      { fetchFn: mockFetch }
    )

    // Assert
    assert.equal(result, null)
    assert.equal(resolveAiCandidates({ destinations: [] }, SAMPLE_RULES).length, 2)
  })

  it('throws AiClassificationError on HTTP errors or malformed JSON responses', async () => {
    const httpErrorFetch = async () => ({ ok: false, status: 503 })
    const badJsonFetch = async () => ({
      ok: true,
      json: async () => ({ message: { content: '{not json' } })
    })

    const baseParams = {
      fileName: 'a.pdf',
      extension: '.pdf',
      aiConfig: {
        enabled: true,
        provider: 'ollama',
        model: 'llama3.2:3b',
        apiKeyEnvVar: 'GEMINI_API_KEY',
        timeoutMs: 3000,
        allowRename: false,
        destinations: []
      },
      rules: SAMPLE_RULES
    }

    await assert.rejects(() => classifyWithAi(baseParams, { fetchFn: httpErrorFetch }), AiClassificationError)
    await assert.rejects(() => classifyWithAi(baseParams, { fetchFn: badJsonFetch }), AiClassificationError)
  })
})
