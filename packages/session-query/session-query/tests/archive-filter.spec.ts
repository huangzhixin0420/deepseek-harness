import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContextFormed } from '@deepseek-ai/dsh-llm'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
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
import {
  resolveExcludedSessionIds,
  SessionQueryError,
  type SessionQueryErrorCode,
} from '@deepseek-ai/dsh-session-query'
import { TestSessionQueryEngine } from './test-service.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'test': { kind: 'test' } & ContextFormed
  }
}

function header(id: string, createdAt = 1): SessionHeader {
  return { version: SESSION_FORMAT_VERSION, id: SessionId(id), createdAt, isSeeded: false }
}

function eventLog(text = 'archived needle'): SessionEvent[] {
  return [{
    type: 'user/message',
    seq: SessionSeq(0),
    time: 10,
    data: createUserMessage({
      content: [{ type: 'text', text }], source: { kind: 'user' },
    }),
    surfaceOp: 'append',
  }]
}

class ArchiveHandle implements SessionHandle {
  readonly inheritedEventCount = SessionLogOffset(0)

  constructor(
    readonly id: SessionIdType,
    readonly header: SessionHeader,
    readonly access: SessionAccess,
  ) {}

  read(_offset = 0, _length?: number, _options?: SessionHandleReadOptions): Promise<SessionHandleReadResult> {
    ArchivePersistence.readCalls.push(this.id)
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
 * Persistence double that models a backend honoring `excludeSessionIds`: an
 * excluded Session is skipped before its artifacts are touched. A test can
 * switch to `ignoreExclusion` to model a backend that lists everything.
 */
class ArchivePersistence extends SessionPersistence {
  static entries = new Map<SessionIdType, { meta: SessionHeader; events: SessionEvent[] }>()
  static listOptions: Array<SessionPersistenceListOptions | undefined> = []
  /** Ids whose artifacts this backend read while listing, after applying its own exclusion. */
  static touchedIds: SessionIdType[] = []
  static openCalls: SessionIdType[] = []
  static readCalls: SessionIdType[] = []
  static ignoreExclusion = false

  static reset(entries: readonly { meta: SessionHeader; events: SessionEvent[] }[] = []): void {
    this.entries = new Map(entries.map(entry => [entry.meta.id, structuredClone(entry)]))
    this.listOptions = []
    this.touchedIds = []
    this.openCalls = []
    this.readCalls = []
    this.ignoreExclusion = false
  }

  create(header: SessionHeader): Promise<SessionHandle> {
    ArchivePersistence.entries.set(header.id, { meta: structuredClone(header), events: [] })
    return Promise.resolve(new ArchiveHandle(header.id, structuredClone(header), 'write'))
  }

  async flush(): Promise<void> {}

  open(id: SessionIdType, access: SessionAccess): Promise<SessionHandle> {
    ArchivePersistence.openCalls.push(id)
    const entry = ArchivePersistence.entries.get(id)
    if (entry === undefined) return Promise.reject(new SessionPersistenceNotFoundError(id))
    return Promise.resolve(new ArchiveHandle(id, structuredClone(entry.meta), access))
  }

  stat(id: SessionIdType): Promise<SessionPersistenceSnapshot | undefined> {
    const entry = ArchivePersistence.entries.get(id)
    if (entry === undefined) return Promise.resolve(undefined)
    return Promise.resolve({
      header: structuredClone(entry.meta),
      revision: SessionPersistenceRevision(`events:${entry.events.length}`),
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
      // Only a Session this backend did not exclude reaches artifact reads.
      ArchivePersistence.touchedIds.push(entry.meta.id)
      snapshots.push({
        header: structuredClone(entry.meta),
        revision: SessionPersistenceRevision(`events:${entry.events.length}`),
      })
    }
    return Promise.resolve(snapshots)
  }
}

async function mountedContext(
  entries: readonly { meta: SessionHeader; events: SessionEvent[] }[],
): Promise<Context> {
  ArchivePersistence.reset(entries)
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(TestSessionQueryEngine, {})
  await ctx.plugin(ArchivePersistence)
  return ctx
}

function expectCode(code: SessionQueryErrorCode): Error {
  return expect.objectContaining({ code }) as Error
}

describe('session listing archive admission', () => {
  it('forwards the exclusion to persistence before any archived artifact is read', async () => {
    const kept = header('kept', 20)
    const archived = header('archived', 10)
    const ctx = await mountedContext([
      { meta: kept, events: eventLog() },
      { meta: archived, events: eventLog() },
    ])

    const records = await ctx.sessionQuery.listSessions({ excludeSessionIds: [archived.id] })

    expect(records.map(record => record.header.id)).toEqual([kept.id])
    const listing = ArchivePersistence.listOptions.at(-1)
    expect(listing?.excludeSessionIds?.has(archived.id)).toBe(true)
    expect(listing?.excludeSessionIds?.size).toBe(1)
    // The backend skipped the archived Session's storage: the exclusion
    // arrived with the listing call, not after a list-then-filter pass.
    expect(ArchivePersistence.touchedIds).toEqual([kept.id])
    expect(ArchivePersistence.openCalls).toEqual([])
    expect(ArchivePersistence.readCalls).toEqual([])
  })

  it('keeps the positional cancellation form and unfiltered default backward compatible', async () => {
    const first = header('first', 20)
    const second = header('second', 10)
    const ctx = await mountedContext([
      { meta: first, events: eventLog() },
      { meta: second, events: eventLog() },
    ])
    const controller = new AbortController()

    await expect(ctx.sessionQuery.listSessions()).resolves.toMatchObject([
      { header: { id: first.id } },
      { header: { id: second.id } },
    ])
    expect(ArchivePersistence.listOptions.at(-1)?.excludeSessionIds).toBeUndefined()

    controller.abort(new Error('stop listing'))
    await expect(ctx.sessionQuery.listSessions(controller.signal)).rejects.toThrow('stop listing')
    // A positional signal is read as cancellation: an aborted read never lists.
    expect(ArchivePersistence.listOptions).toHaveLength(1)
    expect(ArchivePersistence.listOptions[0]?.signal).toBeUndefined()
  })

  it('lists with a set exclusion, an options signal, and explicit archive admission', async () => {
    const kept = header('kept', 20)
    const archived = header('archived', 10)
    const ctx = await mountedContext([
      { meta: kept, events: eventLog() },
      { meta: archived, events: eventLog() },
    ])
    const controller = new AbortController()

    await expect(ctx.sessionQuery.listSessions({
      signal: controller.signal,
      excludeSessionIds: new Set([archived.id]),
    })).resolves.toMatchObject([{ header: { id: kept.id } }])
    expect(ArchivePersistence.listOptions.at(-1)?.signal).toBe(controller.signal)
    expect(ArchivePersistence.listOptions.at(-1)?.excludeSessionIds?.has(archived.id)).toBe(true)

    // An archive browser keeps the legacy complete corpus while still naming
    // the archive set it renders.
    await expect(ctx.sessionQuery.listSessions({
      includeArchived: true,
      excludeSessionIds: [archived.id],
    })).resolves.toMatchObject([
      { header: { id: kept.id } },
      { header: { id: archived.id } },
    ])
    expect(ArchivePersistence.listOptions.at(-1)?.excludeSessionIds).toBeUndefined()
  })

  it('hides an excluded live session as well as its persisted record', async () => {
    const live = header('live', 20)
    const liveArchived = header('live-archived', 15)
    const cold = header('cold', 10)
    const ctx = await mountedContext([
      { meta: cold, events: eventLog() },
      { meta: liveArchived, events: eventLog() },
    ])
    ctx.sessions.create(live.id, { meta: { createdAt: live.createdAt } })
    ctx.sessions.create(liveArchived.id, { meta: { createdAt: liveArchived.createdAt } })

    const records = await ctx.sessionQuery.listSessions({ excludeSessionIds: [liveArchived.id] })
    expect(records.map(record => record.header.id)).toEqual([live.id, cold.id])
  })

  it('drops an excluded session even when the backend lists it anyway', async () => {
    const kept = header('kept', 20)
    const archived = header('archived', 10)
    const ctx = await mountedContext([
      { meta: kept, events: eventLog() },
      { meta: archived, events: eventLog() },
    ])
    ArchivePersistence.ignoreExclusion = true

    await expect(ctx.sessionQuery.listSessions({ excludeSessionIds: [archived.id] }))
      .resolves.toMatchObject([{ header: { id: kept.id } }])
    expect(ArchivePersistence.listOptions.at(-1)?.excludeSessionIds?.has(archived.id)).toBe(true)
  })

  it('filters through the same admission and signal on the predicate listing', async () => {
    const kept = header('kept', 20)
    const archived = header('archived', 10)
    const ctx = await mountedContext([
      { meta: kept, events: eventLog() },
      { meta: archived, events: eventLog() },
    ])
    const controller = new AbortController()

    await expect(ctx.sessionQuery.filterSessions(
      [{ kind: 'id', values: [archived.id, kept.id] }],
      { signal: controller.signal, excludeSessionIds: [archived.id] },
    )).resolves.toMatchObject([{ header: { id: kept.id } }])
    expect(ArchivePersistence.listOptions.at(-1)?.signal).toBe(controller.signal)
    expect(ArchivePersistence.listOptions.at(-1)?.excludeSessionIds?.has(archived.id)).toBe(true)

    // The legacy positional signal form keeps working unchanged.
    await expect(ctx.sessionQuery.filterSessions([], controller.signal))
      .resolves.toMatchObject([
        { header: { id: kept.id } },
        { header: { id: archived.id } },
      ])
    expect(ArchivePersistence.listOptions.at(-1)?.signal).toBe(controller.signal)
  })

  it('rejects invalid admission before persistence is called', async () => {
    const ctx = await mountedContext([{ meta: header('only'), events: eventLog() }])
    const cases: Array<() => Promise<unknown>> = [
      () => ctx.sessionQuery.listSessions(null as never),
      () => ctx.sessionQuery.listSessions(42 as never),
      () => ctx.sessionQuery.listSessions({ signal: 'soon' as never }),
      () => ctx.sessionQuery.listSessions({ includeArchived: 'yes' as never }),
      () => ctx.sessionQuery.listSessions({ excludeSessionIds: 'archived' as never }),
      () => ctx.sessionQuery.listSessions({ excludeSessionIds: {} as never }),
      () => ctx.sessionQuery.listSessions({ excludeSessionIds: [1] as never }),
      () => ctx.sessionQuery.filterSessions([], { excludeSessionIds: '' as never }),
    ]
    for (const run of cases) {
      await expect(run()).rejects.toThrow(expectCode('SESSION_QUERY_INVALID_FILTER'))
    }
    expect(ArchivePersistence.listOptions).toEqual([])

    // The empty exclusion is equivalent to omitting it, and reaches a backend
    // as an unfiltered listing.
    await ctx.sessionQuery.listSessions({ excludeSessionIds: [] })
    expect(ArchivePersistence.listOptions.at(-1)?.excludeSessionIds).toBeUndefined()
  })

  it('resolves admission without a listing for direct callers', () => {
    expect([...resolveExcludedSessionIds(undefined)]).toEqual([])
    expect([...resolveExcludedSessionIds({})]).toEqual([])
    expect([...resolveExcludedSessionIds({ excludeSessionIds: [SessionId('a'), SessionId('a')] })])
      .toEqual([SessionId('a')])
    expect([...resolveExcludedSessionIds({
      includeArchived: true,
      excludeSessionIds: [SessionId('a')],
    })]).toEqual([])
    expect(() => resolveExcludedSessionIds(null as never)).toThrow(expectCode('SESSION_QUERY_INVALID_FILTER'))
    expect(() => resolveExcludedSessionIds('x' as never)).toThrow(expectCode('SESSION_QUERY_INVALID_FILTER'))
    expect(() => resolveExcludedSessionIds({ includeArchived: 1 as never }))
      .toThrow(SessionQueryError)
    expect(() => resolveExcludedSessionIds({ excludeSessionIds: null as never }))
      .toThrow(expectCode('SESSION_QUERY_INVALID_FILTER'))
  })
})
