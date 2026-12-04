/**
 * A cold complete read repairs the projection checkpoint a leaner composition
 * left without unit rows: once the full fold has stored its cut, the next Host
 * lifetime serves the identical cut from the trailing window instead of
 * decoding the whole log again.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { Context } from '@deepseek-ai/cordis'
import SessionStore, {
  SESSION_FORMAT_VERSION,
  SessionId,
  SessionLogOffset,
  SessionSeq,
} from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionProjectionCache, {
  checkpointRecord,
  projectionCacheDomainSpec,
} from '@deepseek-ai/dsh-session-projection-cache'
import SessionQueryEngine from '@deepseek-ai/dsh-session-query'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import { afterEach, describe, expect, it, vi } from 'vitest'

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    /** Test-only counting unit: prompts folded through a seq. */
    windowPrompts: number
  }
}

/** A point-query engine; full-text search is outside this test. */
class PointQuery extends SessionQueryEngine {
  override searchSessions(): Promise<never> {
    return Promise.reject(new Error('session search is not configured in this test'))
  }

  override searchEvents(): Promise<never> {
    return Promise.reject(new Error('event search is not configured in this test'))
  }
}

const contexts: Context[] = []
const roots: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  try {
    await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  } finally {
    await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
  }
})

function promptEvent(seq: number, text: string): SessionEvent {
  return {
    type: 'user/message',
    seq: SessionSeq(seq),
    time: seq + 1,
    data: createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }),
    surfaceOp: 'append',
  }
}

function conversation(turns: number): SessionEvent[] {
  const events: SessionEvent[] = []
  for (let turn = 1; turn <= turns; turn++) {
    events.push({ type: 'turn/start', seq: SessionSeq(events.length), time: events.length + 1, data: { turn } })
    events.push(promptEvent(events.length, `prompt ${turn}`))
    events.push({
      type: 'turn/end',
      seq: SessionSeq(events.length),
      time: events.length + 1,
      data: { turn, reason: { kind: 'completed' } },
    })
  }
  return events
}

/** The checkpoint record this test seeds: this lifecycle, no unit rows at all. */
const staleRecordPath = (cacheRoot: string, id: SessionId): string =>
  join(cacheRoot, projectionCacheDomainSpec.name, 'sessions', `${id}.json`)

/**
 * One Host lifetime over the stored log and the cache records.
 *
 * A fresh context is a fresh `SessionQueryEngine`, so its prepared-observation
 * memo starts empty — the same state a restarted Host reaches.
 */
async function hostLifetime(
  persistenceRoot: string,
  cacheRoot: string,
  counter?: { deferredOpens: number; fullReads: number; tailReads: number },
): Promise<Context> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(JsonlSessionPersistence, { root: persistenceRoot })
  await ctx.plugin(Storage)
  await ctx.plugin(StorageJson, { root: cacheRoot })
  await ctx.plugin(StorageDomain, { backend: 'json' })
  await ctx.plugin(SessionProjectionCache, { writeEveryEvents: 100, writeIntervalMs: 60_000 })
  await ctx.sessionProjections.register({
    key: 'windowPrompts',
    stateVersion: 1,
    stateSchema: z.number(),
    init: () => 0,
    apply: (state, event) => event.type === 'user/message' ? state + 1 : state,
    wire: { viewSchema: z.number(), view: state => state },
  })
  if (counter !== undefined) {
    const persist = ctx.sessionPersistence
    const open = persist.open.bind(persist)
    vi.spyOn(persist, 'open').mockImplementation(async (id, access, options) => {
      if (options?.deferEvents === true) counter.deferredOpens += 1
      const handle = await open(id, access, options)
      const read = handle.read.bind(handle)
      vi.spyOn(handle, 'read').mockImplementation((offset, length, readOptions) => {
        counter.fullReads += 1
        return read(offset, length, readOptions)
      })
      if (handle.readTail !== undefined) {
        const readTail = handle.readTail.bind(handle)
        vi.spyOn(handle, 'readTail').mockImplementation((maxEvents, tailOptions) => {
          counter.tailReads += 1
          return readTail(maxEvents, tailOptions)
        })
      }
      return handle
    })
  }
  new PointQuery(ctx)
  return ctx
}

describe('cold complete read backfills a broken checkpoint', () => {
  it('serves the next window read from the stored tail after one full prepare', async () => {
    const persistenceRoot = await mkdtemp(join(tmpdir(), 'dsh-backfill-log-'))
    const cacheRoot = await mkdtemp(join(tmpdir(), 'dsh-backfill-cache-'))
    roots.push(persistenceRoot, cacheRoot)
    const header: SessionHeader = {
      version: SESSION_FORMAT_VERSION,
      id: SessionId('backfill-subagent'),
      createdAt: 7,
      cwd: '/workspace',
      isSeeded: false,
      origin: 'subagent',
      delegationDepth: 1,
    }
    const events = conversation(300)
    const setup = await hostLifetime(persistenceRoot, cacheRoot)
    const handle = await setup.sessionPersistence.create(header)
    await handle.append(events)
    await handle.flush()
    await handle.close()
    // A record this lifecycle wrote with a composition that registered fewer
    // units: identity matches, yet the live unit has no row to restore from.
    const recordPath = staleRecordPath(cacheRoot, header.id)
    await mkdir(dirname(recordPath), { recursive: true })
    await writeFile(recordPath, JSON.stringify({
      version: projectionCacheDomainSpec.version,
      record: {
        identity: {
          formatVersion: SESSION_FORMAT_VERSION,
          createdAt: header.createdAt,
          cwd: header.cwd,
          isSeeded: false,
          inheritedEventCount: SessionLogOffset(0),
        },
        rows: {},
      },
    }))

    // First Host lifetime: the missing row forces the complete-log path.
    const before = { deferredOpens: 0, fullReads: 0, tailReads: 0 }
    const first = await hostLifetime(persistenceRoot, cacheRoot, before)
    using full = await first.sessionQuery.observeSession(header.id, { window: {} })
    expect(full.source).toBe('prepared')
    expect(before.fullReads).toBe(1)
    expect(full.cursor).toBe(SessionSeq(events.length - 1))
    expect(full.projections).toEqual({ asOfSeq: SessionSeq(events.length - 1), values: { windowPrompts: 300 } })

    // The full prepare offered its fold to the cache; the record now carries
    // the row a tail restore needs.
    await vi.waitFor(async () => {
      const document = JSON.parse(await readFile(recordPath, 'utf8')) as { record: unknown }
      const stored = checkpointRecord.parse(document.record)
      expect(stored.rows.windowPrompts?.seq).toBe(SessionSeq(events.length - 1))
    }, { timeout: 5_000 })
    await first.fiber.dispose()

    // Second Host lifetime: no prepared memo, so the same open re-reads.
    const after = { deferredOpens: 0, fullReads: 0, tailReads: 0 }
    const second = await hostLifetime(persistenceRoot, cacheRoot, after)
    using windowed = await second.sessionQuery.observeSession(header.id, { window: {} })

    expect(windowed.source).toBe('window')
    expect(after.deferredOpens).toBe(1)
    expect(after.tailReads).toBe(1)
    expect(after.fullReads).toBe(0)
    expect(windowed.baseSeq).toBe(SessionLogOffset(events.length - 500))
    expect(windowed.cursor).toBe(full.cursor)
    expect(windowed.events).toEqual(full.events.slice(events.length - 500))
    expect(windowed.projections).toEqual(full.projections)
    expect(second.sessions.get(header.id)).toBeUndefined()
  })
})
