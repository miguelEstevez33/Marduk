import crypto from 'node:crypto'
import { createReadStream } from 'node:fs'
import fs from 'node:fs/promises'
import { extractErrorInfo } from './errors.js'

const DEFAULT_MAX_HASH_FILE_SIZE_BYTES = 256 * 1024 * 1024

/**
 * Computes the SHA-256 hex digest of a file using streaming reads.
 *
 * @param {string} filePath
 * @returns {Promise<string>}
 */
export function computeFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256')
    const stream = createReadStream(filePath)

    stream.on('data', (chunk) => {
      hash.update(chunk)
    })
    stream.on('end', () => {
      resolve(hash.digest('hex'))
    })
    stream.on('error', (error) => {
      reject(error)
    })
  })
}

/**
 * Compares two files by size first, then by SHA-256 hash when sizes match and are within limit.
 *
 * @param {string} sourcePath
 * @param {string} existingPath
 * @param {{ maxHashFileSizeBytes?: number }} [options]
 * @returns {Promise<Readonly<{ identical: boolean, sha256: string | null }>>}
 */
export async function isIdenticalFile(sourcePath, existingPath, options = {}) {
  const maxBytes = options.maxHashFileSizeBytes ?? DEFAULT_MAX_HASH_FILE_SIZE_BYTES

  const sourceStats = await fs.stat(sourcePath)
  let existingStats
  try {
    existingStats = await fs.stat(existingPath)
  } catch (error) {
    const info = extractErrorInfo(error)
    if (info.code === 'ENOENT') {
      return Object.freeze({ identical: false, sha256: null })
    }
    throw error
  }

  if (sourceStats.size !== existingStats.size || sourceStats.size > maxBytes) {
    return Object.freeze({ identical: false, sha256: null })
  }

  const [sourceHash, existingHash] = await Promise.all([
    computeFileSha256(sourcePath),
    computeFileSha256(existingPath)
  ])

  return Object.freeze({
    identical: sourceHash === existingHash,
    sha256: sourceHash
  })
}
