import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContextFormed } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { DatabaseSync } from 'node:sqlite'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import SessionStore, { SessionLogOffset, SessionSeq, SESSION_FORMAT_VERSION, SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import type { SessionEvent, SessionHeader, SessionId as SessionIdType } from '@deepseek-ai/dsh-session'
import SessionPersistence, {
  SessionPersistenceNotFoundError,
  SessionPersistenceRevision,
  SessionReadOnlyError,
} from '@deepseek-ai/dsh-session-persistence'
import type {
  SessionAccess,
  SessionHandle,
  SessionHandleReadOptions,
  SessionHandleReadResult,
  SessionPersistenceListOptions,
  SessionPersistenceSnapshot,
} from '@deepseek-ai/dsh-session-persistence'
import SqliteSessionQueryEngine from '@deepseek-ai/dsh-session-query-sqlite'
import type { SessionQueryErrorCode } from '@deepseek-ai/dsh-session-query'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'test': { kind: 'test' } & ContextFormed
  }
}

const temporaryDirectories: string[] = []

afterEach(async () => {
  for (const directory of temporaryDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true })
  }
})

async function temporaryPath(name = 'archive-admission.db'): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-session-search-archive-'))
  temporaryDirectories.push(directory)
  return join(directory, name)
}

function header(id: string, createdAt = 1): SessionHeader {
  return { version: SESSION_FORMAT_VERSION, id: SessionId(id), createdAt, isSeeded: false }
}

function messageEvents(text: string, time = 1): SessionEvent[] {
  return [{
    type: 'user/message',
    seq: SessionSeq(0),
    time,
    data: createUserMessage({
      content: [{ type: 'text', text }], source: { kind: 'user' },
    }),
    surfaceOp: 'append',
  }]
}

function expectCode(code: SessionQueryErrorCode): Error {
  return expect.objectContaining({ code }) as Error
}

class ArchiveHandle implements SessionHandle {
  readonly inheritedEventCount = SessionLogOffset(0)

  constructor(
    readonly id: SessionIdType,
    readonly header: SessionHeader,
    readonly access: SessionAccess,
  ) {}

  read(_offset = 0, _length?: number, _options?: SessionHandleReadOptions): Promise<SessionHandleReadResult> {
    ArchivePersistence.reads.set(this.id, (ArchivePersistence.reads.get(this.id) ?? 0) + 1)
    const entry = ArchivePersistence.entries.get(this.id)
    if (entry === undefined) return Promise.reject(new SessionPersistenceNotFoundError(this.id))
    return Promise.resolve({ eventState: 'detached', events: structuredClone(entry.events) })
  }

  append(events: readonly SessionEvent[]): Promise<void> {
    if (this.access === 'read') return Promise.reject(new SessionReadOnlyError(this.id, 'append'))
    const entry = ArchivePersistence.entries.get(this.id)
    if (entry === undefined) return Promise.reject(new SessionPersistenceNotFoundError(this.id))
    entry.events.push(...structuredClone(events))
    return Promise.resolve()
  }

  flush(): Promise<void> {
    if (this.access === 'read') return Promise.reject(new SessionReadOnlyError(this.id, 'flush'))
    return Promise.resolve()
  }

  close(): Promise<void> {
    return Promise.resolve()
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close()
  }
}

/**
 * Persistence double for archive admission. A conforming listing skips an
 * excluded Session before any handle is opened; `ignoreExclusion` models a
 * backend that still lists it, which the query backend must survive.
 */
class ArchivePersistence extends SessionPersistence {
  static entries = new Map<SessionIdType, { meta: SessionHeader; events: SessionEvent[] }>()
  static revisions = new Map<SessionIdType, number>()
  static nextRevision = 0
  static listOptions: Array<SessionPersistenceListOptions | undefined> = []
  static reads = new Map<SessionIdType, number>()
  static ignoreExclusion = false

  static reset(entries: readonly { meta: SessionHeader; events: SessionEvent[] }[] = []): void {
    this.entries = new Map()
    this.revisions = new Map()
    this.listOptions = []
    this.reads = new Map()
    this.ignoreExclusion = false
    for (const entry of entries) {
      this.entries.set(entry.meta.id, structuredClone(entry))
      this.revisions.set(entry.meta.id, ++this.nextRevision)
    }
  }

  create(header: SessionHeader): Promise<SessionHandle> {
    ArchivePersistence.entries.set(header.id, { meta: structuredClone(header), events: [] })
    ArchivePersistence.revisions.set(header.id, ++ArchivePersistence.nextRevision)
    return Promise.resolve(new ArchiveHandle(header.id, structuredClone(header), 'write'))
  }

  async flush(): Promise<void> {}

  open(id: SessionIdType, access: SessionAccess): Promise<SessionHandle> {
    const entry = ArchivePersistence.entries.get(id)
    if (entry === undefined) return Promise.reject(new SessionPersistenceNotFoundError(id))
    return Promise.resolve(new ArchiveHandle(id, structuredClone(entry.meta), access))
  }

  stat(id: SessionIdType): Promise<SessionPersistenceSnapshot | undefined> {
    const entry = ArchivePersistence.entries.get(id)
    if (entry === undefined) return Promise.resolve(undefined)
    return Promise.resolve({
      header: structuredClone(entry.meta),
      revision: SessionPersistenceRevision(`test:${ArchivePersistence.revisions.get(id)}`),
    })
  }

  list(options?: SessionPersistenceListOptions): Promise<readonly SessionPersistenceSnapshot[]> {
    ArchivePersistence.listOptions.push(options)
    const excluded = options?.excludeSessionIds
    const snapshots: SessionPersistenceSnapshot[] = []
    for (const entry of ArchivePersistence.entries.values()) {
      if (
        !ArchivePersistence.ignoreExclusion
        && excluded?.has(entry.meta.id) === true
      ) continue
      snapshots.push({
        header: structuredClone(entry.meta),
        revision: SessionPersistenceRevision(`test:${ArchivePersistence.revisions.get(entry.meta.id)}`),
      })
    }
    return Promise.resolve(snapshots)
  }
}

async function mountedContext(
  path: string,
  entries: readonly { meta: SessionHeader; events: SessionEvent[] }[],
): Promise<Context> {
  ArchivePersistence.reset(entries)
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SqliteSessionQueryEngine, { path })
  await ctx.plugin(ArchivePersistence)
  return ctx
}

function generationOf(ctx: Context): number {
  return (ctx.sessionQuery as unknown as { _globalGeneration: number })._globalGeneration
}

async function indexedSessionIds(ctx: Context, path: string): Promise<string[]> {
  await (ctx.sessionQuery as SqliteSessionQueryEngine).close()
  const db = new DatabaseSync(path)
  try {
    return (db.prepare('SELECT id FROM persisted_sessions ORDER BY id').all() as Array<{ id: string }>)
      .map(row => row.id)
  } finally {
    db.close()
  }
}

describe('SQLite search archive admission', () => {
  it('keeps an already-indexed archived row out of ordinary results without listing or reading it', async () => {
    const path = await temporaryPath()
    const keptA = header('kept-a', 30)
    const archived = header('archived', 20)
    const keptB = header('kept-b', 10)
    const ctx = await mountedContext(path, [
      { meta: keptA, events: messageEvents('needle alpha') },
      { meta: archived, events: messageEvents('needle archived') },
      { meta: keptB, events: messageEvents('needle beta') },
    ])

    // A legacy unfiltered search indexes every Session, archived included.
    const legacy = await ctx.sessionQuery.searchSessions({ query: 'needle' })
    expect(legacy.items.map(item => item.header.id).sort()).toEqual([keptA.id, archived.id, keptB.id].sort())
    expect(ArchivePersistence.listOptions.at(-1)?.excludeSessionIds).toBeUndefined()
    expect(ArchivePersistence.reads.get(archived.id)).toBe(1)

    // The same row must not pollute an ordinary search: the exclusion arrives
    // with the persistence listing and the stale row is reconciled away.
    const generation = generationOf(ctx)
    const ordinary = await ctx.sessionQuery.searchSessions({
      query: 'needle',
      excludeSessionIds: [archived.id],
    })
    expect(ordinary.items.map(item => item.header.id).sort()).toEqual([keptA.id, keptB.id].sort())
    expect(ArchivePersistence.listOptions.at(-1)?.excludeSessionIds?.has(archived.id)).toBe(true)
    expect(ArchivePersistence.reads.get(archived.id)).toBe(1)
    expect(generationOf(ctx)).toBeGreaterThan(generation)
    expect(await indexedSessionIds(ctx, path)).toEqual([keptA.id, keptB.id].sort())
  })

  it('drops the archived row from the index so a later close leaves nothing to pollute', async () => {
    const path = await temporaryPath()
    const kept = header('kept', 20)
    const archived = header('archived', 10)
    const ctx = await mountedContext(path, [
      { meta: kept, events: messageEvents('needle kept') },
      { meta: archived, events: messageEvents('needle archived') },
    ])
    await ctx.sessionQuery.searchSessions({ query: 'needle' })

    await ctx.sessionQuery.searchSessions({ query: 'needle', excludeSessionIds: [archived.id] })
    expect(await indexedSessionIds(ctx, path)).toEqual([kept.id])
  })

  it('rejects invalid archive admission before any listing or index work', async () => {
    const path = await temporaryPath()
    const kept = header('kept', 20)
    const ctx = await mountedContext(path, [{ meta: kept, events: messageEvents('needle') }])

    await expect(ctx.sessionQuery.searchSessions({ query: 'needle', excludeSessionIds: 'x' as never }))
      .rejects.toThrow(expectCode('SESSION_QUERY_INVALID_FILTER'))
    await expect(ctx.sessionQuery.searchSessions({ query: 'needle', includeArchived: 'yes' as never }))
      .rejects.toThrow(expectCode('SESSION_QUERY_INVALID_FILTER'))
    await expect(ctx.sessionQuery.searchEvents({
      sessionId: kept.id,
      query: 'needle',
      excludeSessionIds: [1] as never,
    })).rejects.toThrow(expectCode('SESSION_QUERY_INVALID_FILTER'))
    expect(ArchivePersistence.listOptions).toEqual([])
  })

  it('rebuilds archived rows for an explicit archive request and advances the generation past old cursors', async () => {
    const path = await temporaryPath()
    const keptA = header('kept-a', 30)
    const archived = header('archived', 20)
    const keptB = header('kept-b', 10)
    const ctx = await mountedContext(path, [
      { meta: keptA, events: messageEvents('needle alpha') },
      { meta: archived, events: messageEvents('needle archived') },
      { meta: keptB, events: messageEvents('needle beta') },
    ])

    const ordinary = await ctx.sessionQuery.searchSessions({
      query: 'needle',
      limit: 1,
      excludeSessionIds: [archived.id],
    })
    expect(ordinary.items).toHaveLength(1)
    expect(ordinary.nextCursor).toEqual(expect.any(String))
    const archivedGeneration = generationOf(ctx)

    // Reopening the same index for the archive UI: the explicit inclusion
    // rebuilds the archived rows and advances the global generation.
    const explicit = await ctx.sessionQuery.searchSessions({
      query: 'needle',
      includeArchived: true,
      excludeSessionIds: [archived.id],
    })
    expect(explicit.items.map(item => item.header.id).sort())
      .toEqual([keptA.id, archived.id, keptB.id].sort())
    expect(ArchivePersistence.listOptions.at(-1)?.excludeSessionIds).toBeUndefined()
    expect(generationOf(ctx)).toBeGreaterThan(archivedGeneration)

    await expect(ctx.sessionQuery.searchSessions({
      query: 'needle',
      limit: 1,
      excludeSessionIds: [archived.id],
      cursor: ordinary.nextCursor!,
    })).rejects.toThrow(expectCode('SESSION_QUERY_STALE_CURSOR'))
  })

  it('rebuilds a restored session on the next ordinary query', async () => {
    const path = await temporaryPath()
    const kept = header('kept', 20)
    const restored = header('restored', 10)
    const ctx = await mountedContext(path, [
      { meta: kept, events: messageEvents('needle kept') },
      { meta: restored, events: messageEvents('needle restored') },
    ])

    await ctx.sessionQuery.searchSessions({ query: 'needle' })
    const filtered = await ctx.sessionQuery.searchSessions({
      query: 'needle',
      excludeSessionIds: [restored.id],
    })
    expect(filtered.items.map(item => item.header.id)).toEqual([kept.id])
    const archivedGeneration = generationOf(ctx)

    // Unarchiving is just dropping the id from the caller's set: the next
    // ordinary query lists it again, rebuilds its rows, and advances the
    // generation so cursors issued over the archived corpus go stale.
    const unfiltered = await ctx.sessionQuery.searchSessions({ query: 'needle' })
    expect(unfiltered.items.map(item => item.header.id).sort()).toEqual([kept.id, restored.id].sort())
    expect(generationOf(ctx)).toBeGreaterThan(archivedGeneration)
    expect(ArchivePersistence.reads.get(restored.id)).toBe(2)
  })

  it('refuses a within-session search of an archived session until archives are explicitly included', async () => {
    const path = await temporaryPath()
    const archived = header('archived', 20)
    const ctx = await mountedContext(path, [
      { meta: archived, events: messageEvents('needle archived') },
    ])

    await expect(ctx.sessionQuery.searchEvents({
      sessionId: archived.id,
      query: 'needle',
      excludeSessionIds: [archived.id],
    })).rejects.toThrow(expectCode('SESSION_QUERY_SESSION_NOT_FOUND'))

    await expect(ctx.sessionQuery.searchEvents({
      sessionId: archived.id,
      query: 'needle',
      includeArchived: true,
      excludeSessionIds: [archived.id],
    })).resolves.toMatchObject({
      items: [{ sessionId: archived.id, snippet: 'needle archived' }],
    })

    // The archive request rebuilt the row; an ordinary request drops it again.
    await expect(ctx.sessionQuery.searchEvents({
      sessionId: archived.id,
      query: 'needle',
      excludeSessionIds: [archived.id],
    })).rejects.toThrow(expectCode('SESSION_QUERY_SESSION_NOT_FOUND'))
  })

  it('hides an archived live session until archives are explicitly included', async () => {
    const path = await temporaryPath()
    const live = header('live', 20)
    const ctx = await mountedContext(path, [])
    ctx.sessions.create(live.id, {
      seed: messageEvents('needle live'),
      meta: { createdAt: live.createdAt },
    })

    await expect(ctx.sessionQuery.searchSessions({ query: 'needle', excludeSessionIds: [live.id] }))
      .resolves.toEqual({ items: [] })
    await expect(ctx.sessionQuery.searchSessions({ query: 'needle', includeArchived: true }))
      .resolves.toMatchObject({ items: [{ header: { id: live.id }, live: true }] })
  })

  it('hides an archived session even when the backend ignores the exclusion', async () => {
    const path = await temporaryPath()
    const kept = header('kept', 20)
    const archived = header('archived', 10)
    const ctx = await mountedContext(path, [
      { meta: kept, events: messageEvents('needle kept') },
      { meta: archived, events: messageEvents('needle archived') },
    ])
    ArchivePersistence.ignoreExclusion = true

    const page = await ctx.sessionQuery.searchSessions({
      query: 'needle',
      excludeSessionIds: [archived.id],
    })
    expect(page.items.map(item => item.header.id)).toEqual([kept.id])
    // The defensive filter drops the archived snapshot before any cold read.
    expect(ArchivePersistence.reads.get(archived.id)).toBeUndefined()
    expect(await indexedSessionIds(ctx, path)).toEqual([kept.id])
  })
})
