import { canonicalEmbeddingEndpoint } from './search-cache.ts'
import type { EmbeddingSettings } from './settings.ts'

export interface EmbeddingResponse {
  data?: { index?: number; embedding?: number[] }[]
}

export class EmbeddingClient {
  calls = 0
  constructor(private fetchImpl: typeof fetch = fetch) {}

  async embed(texts: string[], settings: EmbeddingSettings, signal?: AbortSignal): Promise<number[][]> {
    if (!settings.apiKey) throw new Error('No embedding key')
    const endpoint = canonicalEmbeddingEndpoint(settings.endpoint)
    if (!endpoint) throw new Error('No embedding endpoint')
    this.calls += 1
    const url = `${endpoint}/embeddings`
    const headers = {
      'content-type': 'application/json',
      authorization: `Bearer ${settings.apiKey}`,
    }
    const payload: { model: string; input: string[]; dimensions?: number } = {
      model: settings.model,
      input: texts,
    }
    // Qwen and OpenAI text-embedding-3 return their default width unless this is set.
    // qwen3.7-text-embedding stays at 1024 until dimensions is 2560.
    if (settings.dim > 0) payload.dimensions = settings.dim
    let response = await this.fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal,
    })
    if (!response.ok && payload.dimensions !== undefined && response.status === 400) {
      const detail = await errorDetail(response)
      // ada-002 and some local servers reject the field. An invalid width must stay an error.
      if (dimensionsUnsupported(detail)) {
        response = await this.fetchImpl(url, {
          method: 'POST',
          headers,
          body: JSON.stringify({ model: payload.model, input: payload.input }),
          signal,
        })
      } else {
        throw new Error(embeddingFailure(response.status, detail))
      }
    }
    if (!response.ok) {
      throw new Error(embeddingFailure(response.status, await errorDetail(response)))
    }
    const json = (await response.json()) as EmbeddingResponse
    const rows = json.data ?? []
    const ordered = [...rows].sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
    if (ordered.length !== texts.length) {
      throw new Error(`Embedding count mismatch: expected ${texts.length}, got ${ordered.length}`)
    }
    return ordered.map((row, index) => {
      if (!row.embedding || row.embedding.length === 0) {
        throw new Error(`Embedding ${index} was empty`)
      }
      return row.embedding
    })
  }
}

function embeddingFailure(status: number, detail: string): string {
  return detail ? `Embedding request failed (${status}): ${detail}` : `Embedding request failed (${status})`
}

async function errorDetail(response: Response): Promise<string> {
  const text = (await response.text()).replace(/\s+/g, ' ').trim()
  if (!text) return ''
  try {
    const json = JSON.parse(text) as { error?: { message?: string } | string; message?: string }
    const message = typeof json.error === 'string'
      ? json.error
      : json.error?.message || json.message
    if (message) return clip(message)
  } catch {
    // The body is plain text.
  }
  return clip(text)
}

function clip(text: string): string {
  return text.length > 180 ? `${text.slice(0, 177)}…` : text
}

function dimensionsUnsupported(detail: string): boolean {
  return /does not support (specifying )?dimensions/i.test(detail)
    || /unsupported (parameter|argument).{0,40}dimensions/i.test(detail)
    || /unknown (parameter|field).{0,40}dimensions/i.test(detail)
    || /unrecognized.{0,40}dimensions/i.test(detail)
}
