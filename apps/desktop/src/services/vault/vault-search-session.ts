import { raw } from '@rabjs/react'
import { isArchived, type StrideNote } from '@stride/core/note'
import { memorySearchOpener, type SearchBackend } from '@stride/platform'
import {
  docsForRebuild,
  EmbeddingClient,
  hashIndexTexts,
  indexText,
  QUERY_VECTOR_CACHE,
  rankSearch,
  SearchDiskCache,
  searchIndex,
  SNAPSHOT_FLUSH_MS,
  type CacheNote,
  type NoteIndex,
  type SearchHit,
} from '@stride/core'
import { t } from '../../i18n'
import type { EmbeddingRuntime } from '../settings/settings.service'
import { isMemoryFixture } from '../platform/runtime'
import type { VaultService } from './vault.service'

const EMBED_BATCH = 16
const EMBED_ATTEMPTS = 3
const EMBED_ABORT_POLL_MS = 200
const embedPasses = new WeakMap<VaultService, number>()

function beginEmbedPass(vault: VaultService): number {
  const pass = (embedPasses.get(vault) ?? 0) + 1
  embedPasses.set(vault, pass)
  vault.embeddingBusy = true
  return pass
}

function endEmbedPass(vault: VaultService, pass: number) {
  if (embedPasses.get(vault) === pass) vault.embeddingBusy = false
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export const embeddingClient = new EmbeddingClient((input, init) => globalThis.fetch(input, init))

interface SearchSession {
  backend: SearchBackend
  capture: (() => Promise<Uint8Array>) | null
  restored: boolean
}

interface SearchSlot {
  disk: SearchDiskCache | null
  session: SearchSession | null
  queries: { key: string; vector: number[] }[]
  signature: string
  flushTimer: ReturnType<typeof setTimeout> | null
  pagehideBound: boolean
  fsKey: object | null
}

const searchSlots = new WeakMap<object, SearchSlot>()

export function searchSlot(service: object): SearchSlot {
  const key = raw(service)
  let slot = searchSlots.get(key)
  if (!slot) {
    slot = {
      disk: null,
      session: null,
      queries: [],
      signature: '',
      flushTimer: null,
      pagehideBound: false,
      fsKey: null,
    }
    searchSlots.set(key, slot)
  }
  return slot
}

function nextMacrotask(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0)
  })
}

export async function runSearch(vault: VaultService) {
  vault.error = ''
  try {
    if (!vault.index) throw new Error('Open a vault first')
    const runtime = await vault.currentEmbedding()
    const active = runtime.active && vault.index.dim === runtime.dim
    const result = await searchIndex(
      vault.index,
      vault.searchQuery,
      8,
      active ? embeddingSettings(vault, runtime) : null,
      queryEmbeddingClient(vault),
      vectorGapFor(vault, runtime),
    )
    vault.searchHits = result.hits
    vault.searchMode = result.mode
    publishGap(vault, runtime, 'keep', result.degraded)
  } catch (error) {
    vault.error = errorText(error)
  }
}

export async function queryRanked(vault: VaultService, text: string) {
  const trimmed = text.trim()
  if (!trimmed) return []
  const notes = vault.notes.filter((note) => !isArchived(note)).map((note) => ({
    id: note.id,
    title: note.title,
    text: indexText(note),
  }))
  const allowed = new Set(notes.map((note) => note.id))
  const found = vault.index ? await rankedHits(vault, trimmed, 30) : []
  return rankSearch(trimmed, notes, found.filter((hit) => allowed.has(hit.id)))
}

export function startRebuild(vault: VaultService, epoch: number, docs: { id: string; text: string }[]): Promise<void> {
  const rebuilder = vault.rebuilder
  if (!rebuilder) return Promise.resolve()
  const disk = searchSlot(vault).disk
  const capture = searchSlot(vault).session?.capture ?? null
  rebuilder.begin()
  const shouldContinue = () => epoch === vault.rebuildEpoch
  const noteCount = docs.length
  return prepareIndexed(vault, docs, shouldContinue, 'rebuild').then((prepared) => {
    if (!prepared || !shouldContinue()) {
      rebuilder.cancel()
      return
    }
    vault.indexWork = 'indexing'
    return rebuilder.rebuild(prepared, {
      shouldContinue,
      onProgress: (done, total) => {
        if (!shouldContinue()) return
        vault.indexDone = done
        vault.indexTotal = Math.max(noteCount, total)
        vault.indexPhase = 'rebuilding'
        vault.indexWork = 'indexing'
      },
    }).then(async (result) => {
      if (!shouldContinue() || result.aborted) return
      const runtime = await vault.currentEmbedding()
      if (!shouldContinue()) return
      const openDim = vault.index?.dim ?? 0
      const gap = vectorGapFor(vault, runtime)
      vault.indexPhase = 'ready'
      vault.indexTotal = noteCount
      if (runtime.active && openDim > 0 && gap > 0) {
        vault.indexWork = 'embedding'
        vault.indexDone = Math.max(0, noteCount - gap)
      } else {
        vault.indexWork = 'idle'
        vault.indexDone = noteCount
      }
      publishGap(vault, runtime, 'keep')
      if (!shouldContinue()) return
      await flushOwnedDisk(disk, capture, gap === 0)
      if (!shouldContinue()) return
      disk?.dropPackMap()
    }, () => {
      if (!shouldContinue()) return
      vault.indexPhase = 'error'
      vault.indexWork = 'idle'
    })
  }, () => {
    rebuilder.cancel()
    console.warn('stride search cache: rebuild-prepare')
    if (!shouldContinue()) return
    if (vault.phase === 'ready' && vault.indexPhase === 'rebuilding') vault.indexPhase = 'ready'
  })
}

export function retryIndex(vault: VaultService) {
  if (vault.phase !== 'ready' || !vault.rebuilder || vault.indexPhase !== 'error') return
  vault.rebuildEpoch += 1
  const epoch = vault.rebuildEpoch
  const snapshot = vault.notes.map((note) => ({ id: note.id, text: indexText(note) }))
  vault.indexDone = 0
  vault.indexTotal = snapshot.length
  vault.indexPhase = snapshot.length > 0 ? 'rebuilding' : 'ready'
  vault.indexWork = 'idle'
  vault.rebuildDone = snapshot.length > 0 ? startRebuild(vault, epoch, snapshot) : Promise.resolve()
}

export function retryMisses(vault: VaultService) {
  if (vault.embeddingBusy) return
  if (vault.phase !== 'ready' || !vault.rebuilder || vault.indexPhase !== 'ready' || vault.indexWork !== 'embedding') return
  const epoch = vault.rebuildEpoch
  void embedMisses(vault, epoch)
}

export async function openSearchSession(
  vault: VaultService,
  vaultKey: string,
  dim: number,
  useMemory = isMemoryFixture(),
  disk?: SearchDiskCache | null,
): Promise<SearchSession> {
  if (useMemory) {
    const backend = await memorySearchOpener().open({ vaultKey, dim })
    return { backend, capture: null, restored: false }
  }
  const { vaneWebSearchOpener, VANE_SNAPSHOT_RESTORE } = await import('@stride/search-web')
  const opener = vaneWebSearchOpener()
  let snapshot: Uint8Array | null = null
  const cache = disk !== undefined ? disk : searchSlot(vault).disk
  if (VANE_SNAPSHOT_RESTORE && cache && await cache.snapshotUsable(dim)) snapshot = await cache.readSnapshot()
  const opened = await opener.open({ vaultKey, dim }, snapshot)
  return {
    backend: opened.backend,
    capture: opened.capture,
    restored: opened.restored === true && snapshot !== null,
  }
}

export async function upsertIndexed(vault: VaultService, note: StrideNote) {
  const rebuilder = vault.rebuilder
  if (!rebuilder) return
  // Same epoch: a live upsert still lands in this rebuild and wins over the batch.
  // A newer open or retry has a different epoch or session and must not write.
  const epoch = vault.rebuildEpoch
  const session = vault.session
  const current = () => epoch === vault.rebuildEpoch && session === vault.session
  try {
    const prepared = await prepareIndexed(vault, [{ id: note.id, text: indexText(note) }], current, 'upsert')
    if (!prepared || !current()) return
    await rebuilder.upsert(prepared)
  } catch {
    console.warn('stride search cache: upsert-failed')
  }
}

export async function rankedHits(vault: VaultService, text: string, topK: number): Promise<SearchHit[]> {
  const index = vault.index
  if (!index) return []
  const runtime = await vault.currentEmbedding()
  const active = runtime.active && index.dim === runtime.dim
  const result = await searchIndex(
    index,
    text,
    topK,
    active ? embeddingSettings(vault, runtime) : null,
    queryEmbeddingClient(vault),
    vectorGapFor(vault, runtime),
  )
  vault.searchMode = result.mode
  publishGap(vault, runtime, 'keep', result.degraded)
  return result.hits
}

export async function prepareIndexed(
  vault: VaultService,
  docs: { id: string; text: string }[],
  shouldContinue: () => boolean,
  mode: 'rebuild' | 'upsert',
): Promise<{ id: string; text: string; vector?: number[] }[] | null> {
  // Capture the index this call started with. A later open swaps these after the next await.
  const rebuilder = vault.rebuilder
  const slot = searchSlot(vault)
  const disk = slot.disk
  const openDim = vault.index?.dim ?? 0
  const restoredFlag = slot.session?.restored === true
  const runtime = await vault.currentEmbedding()
  if (!shouldContinue()) return null
  const hashes = await hashIndexTexts(docs.map((doc) => doc.text))
  if (!shouldContinue()) return null
  const notes: CacheNote[] = docs.map((doc, index) => ({
    id: doc.id,
    text: doc.text,
    contentHash: hashes[index] ?? '',
  }))
  const stillOurs = () => searchSlot(vault).disk === disk
  if (!runtime.active || openDim !== runtime.dim || openDim === 0) {
    if (disk && disk.dim === openDim && stillOurs()) {
      if (mode === 'rebuild') retainNotes(vault, disk, notes)
      for (const note of notes) disk.setNote(note.id, note.contentHash)
      if (shouldContinue() && stillOurs()) scheduleFlush(vault, false)
    }
    if (!shouldContinue()) return null
    publishGap(vault, runtime, mode === 'rebuild' ? 'sync' : 'keep')
    return notes.map((note) => ({ id: note.id, text: note.text }))
  }
  try {
    if (disk) {
      if (mode === 'rebuild') retainNotes(vault, disk, notes)
      for (const note of notes) disk.setNote(note.id, note.contentHash)
      await disk.loadPackIfNeeded(notes.map((note) => note.contentHash))
    }
  } catch {
    console.warn('stride search cache: read-failed')
    if (stillOurs()) searchSlot(vault).disk = null
  }
  if (!shouldContinue()) return null
  const current = stillOurs() ? disk : null
  const restored = restoredFlag && current !== null && await current.snapshotUsable(openDim).catch(() => false)
  if (!shouldContinue()) return null
  const plan = current ? current.plan(notes, mode === 'rebuild' && restored) : null
  if (current && mode === 'upsert') current.recompute(current.liveNotes())
  if (current && mode === 'rebuild' && restored && plan && plan.remove.length > 0) {
    if (!shouldContinue()) return null
    await rebuilder?.remove(plan.remove)
    if (!shouldContinue()) return null
  }
  const embedNotes = plan ? plan.embed : notes
  if (mode === 'rebuild') {
    if (!shouldContinue()) return null
    vault.indexTotal = notes.length
    vault.indexDone = notes.length - embedNotes.length
    publishGap(vault, runtime, 'sync')
  }
  const vectors = new Map<string, number[]>()
  if (current) {
    for (const note of notes) {
      if (!embedNotes.some((item) => item.id === note.id)) {
        const vector = current.vector(note.contentHash)
        if (vector) vectors.set(note.id, vector)
      }
    }
  }
  const embedded = await embedGroups(vault, embedNotes, runtime, shouldContinue, current)
  if (!embedded || !shouldContinue()) return null
  for (const [id, vector] of embedded) vectors.set(id, vector)
  if (current && stillOurs()) {
    current.recompute(current.liveNotes())
    if (!shouldContinue()) return null
    if (current.vectorGap === 0) vault.indexWork = 'idle'
    publishGap(vault, runtime, vault.indexPhase === 'rebuilding' && mode === 'upsert' ? 'keep' : 'sync')
    if (mode === 'rebuild') vault.indexDone = Math.max(vault.indexDone, notes.length - current.vectorGap)
  } else if (!current && embedded.size < embedNotes.length && runtime.intended) {
    if (!shouldContinue()) return null
    vault.searchDegraded = true
  }
  if (!shouldContinue()) return null
  const base: { id: string; text: string; vector?: number[] }[] = current
    ? docsForRebuild(Boolean(restored), plan ?? {
      restoreSnapshot: false,
      snapshotGeneration: null,
      remove: [],
      unchanged: [],
      cached: [],
      embed: notes,
    }, notes, (hash) => current.vector(hash), current.baselineNotes())
    : notes.map((note) => ({ id: note.id, text: note.text }))
  const byId = new Map(base.map((doc) => [doc.id, doc]))
  for (const note of notes) {
    const vector = vectors.get(note.id)
    if (!vector) continue
    const existing = byId.get(note.id)
    if (existing) existing.vector = vector
    else byId.set(note.id, { id: note.id, text: note.text, vector })
  }
  if (mode === 'upsert' && shouldContinue() && stillOurs()) scheduleFlush(vault, false)
  if (!shouldContinue()) return null
  return [...byId.values()]
}

export async function embedMisses(vault: VaultService, epoch: number) {
  const disk = searchSlot(vault).disk
  const rebuilder = vault.rebuilder
  const capture = searchSlot(vault).session?.capture ?? null
  const runtime = await vault.currentEmbedding()
  if (!disk || !rebuilder || epoch !== vault.rebuildEpoch) return
  const docs = vault.notes.map((note) => ({ id: note.id, text: indexText(note) }))
  const hashes = await hashIndexTexts(docs.map((doc) => doc.text))
  if (epoch !== vault.rebuildEpoch) return
  const notes: CacheNote[] = docs.map((doc, index) => ({
    id: doc.id,
    text: doc.text,
    contentHash: hashes[index] ?? '',
  }))
  for (const note of notes) disk.setNote(note.id, note.contentHash)
  await disk.loadPackIfNeeded(notes.map((note) => note.contentHash))
  if (epoch !== vault.rebuildEpoch) return
  const plan = disk.plan(notes, false)
  const embedded = await embedGroups(vault, plan.embed, runtime, () => epoch === vault.rebuildEpoch, disk)
  if (!embedded || epoch !== vault.rebuildEpoch) return
  const rows = []
  for (const note of plan.embed) {
    const vector = embedded.get(note.id)
    if (!vector) continue
    rows.push({ id: note.id, text: note.text, vector })
  }
  if (rows.length > 0) await rebuilder.upsert(rows)
  if (epoch !== vault.rebuildEpoch) return
  disk.recompute(disk.liveNotes())
  const gap = vectorGapFor(vault, runtime)
  vault.indexTotal = notes.length
  vault.indexDone = Math.max(0, notes.length - gap)
  publishGap(vault, runtime, 'sync')
  await flushOwnedDisk(disk, capture, gap === 0)
  if (epoch !== vault.rebuildEpoch) return
  disk.dropPackMap()
}

export function retainNotes(vault: VaultService, disk: SearchDiskCache, notes: readonly CacheNote[]) {
  const ids = new Set(notes.map((note) => note.id))
  for (const row of disk.liveNotes()) {
    if (!ids.has(row.id)) disk.removeNote(row.id)
  }
}

export async function embedGroups(
  vault: VaultService,
  embedNotes: readonly CacheNote[],
  runtime: EmbeddingRuntime,
  shouldContinue: () => boolean,
  disk: SearchDiskCache | null,
): Promise<Map<string, number[]> | null> {
  const pass = beginEmbedPass(vault)
  try {
    return await embedGroupRows(vault, embedNotes, runtime, shouldContinue, disk)
  } finally {
    endEmbedPass(vault, pass)
  }
}

async function embedGroupRows(
  vault: VaultService,
  embedNotes: readonly CacheNote[],
  runtime: EmbeddingRuntime,
  shouldContinue: () => boolean,
  disk: SearchDiskCache | null,
): Promise<Map<string, number[]> | null> {
  const found = new Map<string, number[]>()
  const groups = new Map<string, { text: string; ids: string[] }>()
  for (const note of embedNotes) {
    const group = groups.get(note.contentHash)
    if (group) group.ids.push(note.id)
    else groups.set(note.contentHash, { text: note.text, ids: [note.id] })
  }
  vault.embeddingError = ''
  const rows = [...groups.entries()]
  for (let offset = 0; offset < rows.length; offset += EMBED_BATCH) {
    if (offset > 0) await nextMacrotask()
    if (!shouldContinue()) return null
    const slice = rows.slice(offset, offset + EMBED_BATCH)
    const vectors = await embedInput(
      vault,
      slice.map(([, group]) => group.text),
      runtime,
      shouldContinue,
    )
    if (!shouldContinue()) return null
    if (!vectors || vectors.length !== slice.length) continue
    let covered = 0
    for (let index = 0; index < slice.length; index += 1) {
      const hash = slice[index]?.[0]
      const group = slice[index]?.[1]
      const vector = vectors[index]
      if (!hash || !group || !vector) continue
      if (vector.length !== runtime.dim) {
        vault.embeddingError = t('settings.embedding.dimDetail', {
          expected: String(runtime.dim),
          actual: String(vector.length),
        })
        continue
      }
      if (vector.some((value) => !Number.isFinite(value))) continue
      disk?.remember(hash, vector, true)
      covered += group.ids.length
      for (const id of group.ids) found.set(id, vector)
    }
    if (covered > 0 && vault.indexWork === 'embedding') vault.indexDone += covered
    if (disk && covered > 0) {
      try {
        await disk.flush({ live: disk.liveNotes(), commit: false })
      } catch {
        console.warn('stride search cache: flush-failed')
      }
    }
  }
  if (embedNotes.every((note) => found.has(note.id))) vault.embeddingError = ''
  return found
}

async function embedInput(
  vault: VaultService,
  texts: string[],
  runtime: EmbeddingRuntime,
  shouldContinue: () => boolean,
): Promise<number[][] | null> {
  let lastError: unknown = null
  for (let attempt = 0; attempt < EMBED_ATTEMPTS; attempt += 1) {
    if (attempt > 0) await nextMacrotask()
    if (!shouldContinue()) return null
    // A later open only flips shouldContinue. Abort the in-flight embed so that open is not stuck on fetch.
    const controller = new AbortController()
    const watch = setInterval(() => {
      if (!shouldContinue()) controller.abort()
    }, EMBED_ABORT_POLL_MS)
    try {
      if (!shouldContinue()) controller.abort()
      return await embeddingClient.embed(texts, embeddingSettings(vault, runtime), controller.signal)
    } catch (error) {
      if (!shouldContinue()) return null
      lastError = error
      if (batchLimit(error) && texts.length > 1) {
        const mid = Math.ceil(texts.length / 2)
        const left = await embedInput(vault, texts.slice(0, mid), runtime, shouldContinue)
        if (!left || !shouldContinue()) return left
        const right = await embedInput(vault, texts.slice(mid), runtime, shouldContinue)
        if (!right) return null
        return [...left, ...right]
      }
      if (!retryableEmbedError(error)) break
    } finally {
      clearInterval(watch)
    }
  }
  vault.embeddingError = errorText(lastError)
  return null
}

function retryableEmbedError(error: unknown): boolean {
  return /Embedding request failed \((?:429|500|502|503|504)\)/.test(errorText(error))
    || error instanceof TypeError
}

function batchLimit(error: unknown): boolean {
  return /input length|batch size|too many inputs|range of input|maximum of \d+/i.test(errorText(error))
}

export function embeddingSettings(vault: VaultService, runtime: EmbeddingRuntime) {
  return {
    endpoint: runtime.endpoint,
    model: runtime.model,
    apiKey: runtime.apiKey,
    dim: runtime.dim,
  }
}

export function vectorGapFor(vault: VaultService, runtime: EmbeddingRuntime): number {
  const openDim = vault.index?.dim ?? 0
  const disk = searchSlot(vault).disk
  if (!disk || openDim === 0 || !runtime.active) return 0
  return disk.vectorGap
}

export function publishGap(vault: VaultService, runtime: EmbeddingRuntime, work: 'sync' | 'keep', queryDegraded = false) {
  const openDim = vault.index?.dim ?? 0
  const gap = vectorGapFor(vault, runtime)
  if (work === 'sync') {
    vault.indexWork = runtime.active && openDim > 0 && gap > 0 ? 'embedding' : 'idle'
  }
  vault.searchDegraded = runtime.intended && (
    !runtime.active
    || openDim !== runtime.dim
    || gap > 0
    || queryDegraded
  )
}

export function queryEmbeddingClient(vault: VaultService): EmbeddingClient {
  const slot = searchSlot(vault)
  return new EmbeddingClient(async (input, init) => {
    let text = ''
    try {
      const body = JSON.parse(String(init?.body)) as { input?: string[] }
      text = body.input?.length === 1 ? body.input[0] ?? '' : ''
    } catch {
      text = ''
    }
    const key = `${slot.signature}\n${text}`
    if (text) {
      const hit = slot.queries.find((item) => item.key === key)
      if (hit) {
        return new Response(JSON.stringify({
          data: [{ index: 0, embedding: hit.vector }],
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
    }
    const response = await globalThis.fetch(input, init)
    if (text && response.ok) {
      try {
        const json = await response.clone().json() as { data?: { embedding?: number[] }[] }
        const vector = json.data?.[0]?.embedding
        if (vector && vector.length > 0) {
          slot.queries.unshift({ key, vector })
          while (slot.queries.length > QUERY_VECTOR_CACHE) slot.queries.pop()
        }
      } catch {
        // A bad body is not a cache hit.
      }
    }
    return response
  })
}

export function bindPagehide(vault: VaultService) {
  const slot = searchSlot(vault)
  if (slot.pagehideBound || typeof window === 'undefined') return
  slot.pagehideBound = true
  window.addEventListener('pagehide', () => {
    void flushDiskNow(vault)
  })
}

export function scheduleFlush(vault: VaultService, immediate: boolean) {
  const slot = searchSlot(vault)
  const disk = slot.disk
  if (!disk) return
  if (disk.vectorGap > 0 || (immediate && vault.indexPhase === 'ready')) {
    void flushDisk(vault, immediate && vault.indexPhase === 'ready' && disk.vectorGap === 0)
    return
  }
  if (slot.flushTimer) clearTimeout(slot.flushTimer)
  slot.flushTimer = setTimeout(() => {
    slot.flushTimer = null
    void flushDisk(vault, vault.indexPhase === 'ready' && (searchSlot(vault).disk?.vectorGap ?? 1) === 0)
  }, SNAPSHOT_FLUSH_MS)
}

export interface RetiredSearch {
  disk: SearchDiskCache | null
  capture: (() => Promise<Uint8Array>) | null
  commit: boolean
  index: NoteIndex | null
}

/** Flush and close one vault's search resources. The caller captured them before publishing the next vault. */
export function retireSearch(rebuild: Promise<void>, retired: RetiredSearch): void {
  void rebuild.catch(() => undefined).then(async () => {
    await flushOwnedDisk(retired.disk, retired.capture, retired.commit)
    await retired.index?.close().catch(() => undefined)
  })
}

export async function flushOwnedDisk(
  disk: SearchDiskCache | null,
  capture: (() => Promise<Uint8Array>) | null,
  commit: boolean,
): Promise<void> {
  if (!disk) return
  const before = disk.liveNotes()
  let snapshot: Uint8Array | null = null
  if (commit && disk.vectorGap === 0 && capture) {
    try {
      snapshot = await capture()
    } catch {
      console.warn('stride search cache: snapshot-capture')
      snapshot = null
    }
  }
  const live = disk.liveNotes()
  const moved = !sameLiveNotes(before, live)
  try {
    await disk.flush({
      live,
      commit: commit && disk.vectorGap === 0 && !moved,
      snapshot: moved ? null : snapshot,
    })
  } catch {
    console.warn('stride search cache: flush-failed')
  }
}

export async function flushDiskNow(vault: VaultService): Promise<void> {
  const slot = searchSlot(vault)
  if (slot.flushTimer) {
    clearTimeout(slot.flushTimer)
    slot.flushTimer = null
  }
  const disk = slot.disk
  if (!disk) return
  await flushDisk(vault, vault.indexPhase === 'ready' && disk.vectorGap === 0)
}

function sameLiveNotes(
  left: readonly { id: string; contentHash: string }[],
  right: readonly { id: string; contentHash: string }[],
): boolean {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    const before = left[index]
    const after = right[index]
    if (!before || !after || before.id !== after.id || before.contentHash !== after.contentHash) return false
  }
  return true
}

export async function flushDisk(vault: VaultService, commit: boolean): Promise<void> {
  const slot = searchSlot(vault)
  const disk = slot.disk
  if (!disk) return
  if (slot.flushTimer) {
    clearTimeout(slot.flushTimer)
    slot.flushTimer = null
  }
  const before = disk.liveNotes()
  let snapshot: Uint8Array | null = null
  if (commit && disk.vectorGap === 0 && slot.session?.capture) {
    try {
      snapshot = await slot.session.capture()
    } catch {
      console.warn('stride search cache: snapshot-capture')
      snapshot = null
    }
  }
  const live = disk.liveNotes()
  // capture() bytes are already sealed. A live generation that moved during
  // that await must not be committed against those bytes.
  const moved = !sameLiveNotes(before, live)
  try {
    await disk.flush({
      live,
      commit: commit && disk.vectorGap === 0 && !moved,
      snapshot: moved ? null : snapshot,
    })
  } catch {
    console.warn('stride search cache: flush-failed')
  }
}

export async function removeIndexed(vault: VaultService, ids: string[]) {
  if (!vault.rebuilder || ids.length === 0) return
  const disk = searchSlot(vault).disk
  if (disk) {
    for (const id of ids) disk.removeNote(id)
    disk.recompute(disk.liveNotes())
    scheduleFlush(vault, false)
  }
  await vault.rebuilder.remove(ids)
}
