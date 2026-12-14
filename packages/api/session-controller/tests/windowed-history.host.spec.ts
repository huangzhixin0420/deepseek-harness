/**
 * Windowed first screen over the real JSONL backend: the trailing-window
 * observation must serve exactly the cut a complete read serves, drive the
 * opening snapshot without preparing a Session, and paginate identically
 * wherever the window covers the requested page.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { brandString } from '@deepseek-ai/dsh-brand'
import { Context } from '@deepseek-ai/cordis'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { SESSION_FORMAT_VERSION, SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionQueryEngine, { type SessionObservation } from '@deepseek-ai/dsh-session-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HistoryController, history, resolveHistoryRequest, validateObservationAddress } from '../src/history/controller.ts'
import { paginate } from '../src/history.ts'
import { WebController } from '../src/web/controller.ts'
import type { SessionFollowFrame, SessionFollowRequest, SessionPageRequest } from '../src/types.ts'

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    /** Test-only counting unit: prompts folded through a seq. */
    windowPrompts: number
  }
}

/** A point-query engine; full-text search is outside these tests. */
class PointQuery extends SessionQueryEngine {
  override searchSessions(): Promise<never> {
    return Promise.reject(new Error('session search is not configured in this test'))
  }

  override searchEvents(): Promise<never> {
    return Promise.reject(new Error('event search is not configured in this test'))
  }
}

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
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

function promptsThrough(events: readonly SessionEvent[], throughSeq: number): number {
  return events.filter(event => event.seq <= throughSeq && event.type === 'user/message').length
}

/** One stored session on the shipped JSONL backend plus the windowed read seam. */
async function fixture(turns: number): Promise<{
  ctx: Context
  header: SessionHeader
  events: SessionEvent[]
  baseSeq: SessionLogOffset
  checkpointRowsForHeader: ReturnType<typeof vi.fn>
}> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-windowed-history-'))
  const ctx = new Context()
  cleanups.push(async () => {
    try {
      await ctx.fiber.dispose()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(JsonlSessionPersistence, { root })
  new PointQuery(ctx)
  await ctx.sessionProjections.register({
    key: 'windowPrompts',
    stateVersion: 1,
    stateSchema: z.number(),
    init: () => 0,
    apply: (state, event) => event.type === 'user/message' ? state + 1 : state,
    wire: { viewSchema: z.number(), view: state => state },
  })

  const header: SessionHeader = {
    version: SESSION_FORMAT_VERSION,
    id: brandString<SessionId>('windowed-history'),
    createdAt: 1,
    cwd: '/workspace',
    isSeeded: false,
  }
  const events = conversation(turns)
  const handle = await ctx.sessionPersistence.create(header)
  await handle.append(events)
  await handle.flush()
  await handle.close()

  // The checkpoint the windowed fold seeds from: the counting unit's value at
  // the window base, exactly what a durable checkpoint at that cut holds.
  const baseSeq = SessionLogOffset(events.length - 500)
  const checkpointRowsForHeader = vi.fn(() => ({
    windowPrompts: { ver: 1, seq: SessionSeq(baseSeq), val: promptsThrough(events, baseSeq) },
  }))
  ctx.provide('sessionProjectionCache', {
    checkpointRowsForHeader,
    checkpointRowsFor: () => undefined,
  } as never)
  return { ctx, header, events, baseSeq, checkpointRowsForHeader }
}

describe('windowed first screen', () => {
  it('serves the same cut as the complete read from the JSONL tail', async () => {
    const { ctx, header, events, baseSeq, checkpointRowsForHeader } = await fixture(300)

    using full = await ctx.sessionQuery.observeSession(header.id)
    using windowed = await ctx.sessionQuery.observeSession(header.id, { window: {} })

    expect(full.source).toBe('prepared')
    expect(windowed.source).toBe('window')
    // `SessionObservation.baseSeq` is the window's first seq: `events[0].seq`.
    expect(windowed.events[0]?.seq).toBe(baseSeq)
    expect(windowed.cursor).toBe(full.cursor)
    expect(windowed.events).toEqual(full.events.slice(baseSeq))
    expect(windowed.projections?.values).toEqual(full.projections?.values)
    expect(windowed.projections?.asOfSeq).toBe(full.projections?.asOfSeq)
    expect(windowed.events).toHaveLength(events.length - baseSeq)
    expect(checkpointRowsForHeader).toHaveBeenCalled()
    expect(ctx.sessions.get(header.id)).toBeUndefined()
  })

  it('opens the first screen from the tail without preparing a Session or reading the whole log', async () => {
    const { ctx, header } = await fixture(300)
    const persist = ctx.sessionPersistence
    const opened: { deferEvents?: boolean }[] = []
    const reads: number[] = []
    const open = persist.open.bind(persist)
    vi.spyOn(persist, 'open').mockImplementation(async (id, access, options) => {
      opened.push({ ...options === undefined ? {} : { deferEvents: options.deferEvents } })
      const handle = await open(id, access, options)
      const read = handle.read.bind(handle)
      vi.spyOn(handle, 'read').mockImplementation((offset, length, readOptions) => {
        reads.push(1)
        return read(offset, length, readOptions)
      })
      return handle
    })
    const prepare = vi.spyOn(ctx.sessions, 'prepare')
    const controller = new HistoryController(ctx)
    const promotions: unknown[] = []
    const web = new WebController(ctx, controller, (observation) => {
      promotions.push(observation)
      observation[Symbol.dispose]()
    })
    const request: SessionFollowRequest = { address: { kind: 'session', sessionId: header.id }, activate: true }

    const stream = web.follow(request, new AbortController().signal)[Symbol.asyncIterator]()
    const first = await stream.next()
    if (first.done === true) throw new Error('follow ended before its opening snapshot')
    const opening = first.value as Extract<SessionFollowFrame, { type: 'snapshot' }>
    // Activation starts before the opening; only the Web Client's own
    // `session/activate` request defers it beyond the delivered snapshot.
    expect(promotions).toHaveLength(1)
    expect(prepare).not.toHaveBeenCalled()
    expect(reads).toHaveLength(0)
    await stream.return?.(undefined)

    expect(opening.records.length).toBeGreaterThan(0)
    expect(opening.hasMore).toBe(true)
    expect(opened.every(entry => entry.deferEvents === true)).toBe(true)
    expect(reads).toHaveLength(0)
    expect(prepare).not.toHaveBeenCalled()
    expect(promotions).toHaveLength(1)
  })

  it('paginates exactly like the complete cut wherever the window covers the page', async () => {
    const { ctx, header, baseSeq } = await fixture(300)
    using full = await ctx.sessionQuery.observeSession(header.id)
    using windowed = await ctx.sessionQuery.observeSession(header.id, { window: {} })
    const address = { kind: 'session', sessionId: header.id } as const
    const cases: Omit<SessionPageRequest, 'address'>[] = [
      {},
      { maxMessages: 10 },
      { maxMessages: 5, maxEvents: 40 },
      { maxEvents: 20 },
      { beforeSeq: baseSeq + 200 },
      { beforeSeq: baseSeq + 200, maxMessages: 10 },
    ]
    for (const request of cases) {
      const spec = resolveHistoryRequest({ ...request, address })
      const complete = history(full, spec)
      const windowedPage = history(windowed, spec)
      expect(windowedPage.records).toEqual(complete.records)
      expect(windowedPage.hasMore).toBe(complete.hasMore)
      expect(windowedPage.cursor).toBe(complete.cursor)
    }
  })

  it('caps a page at maxEvents even when a citation group starts earlier', () => {
    // The tail message cites seq 0: the message budget would pull the page down
    // to that group start, and maxEvents must win over it.
    const events: SessionEvent[] = [
      { type: 'turn/start', seq: SessionSeq(0), time: 1, data: { turn: 1 } },
      promptEvent(1, 'earlier'),
      {
        type: 'user/message',
        seq: SessionSeq(2),
        time: 3,
        data: createUserMessage({ content: [{ type: 'text', text: 'later' }], source: { kind: 'user' } }),
        surfaceOp: 'append',
        sourceEventSeqs: [SessionSeq(0)],
      },
      { type: 'turn/end', seq: SessionSeq(3), time: 5, data: { turn: 1, reason: { kind: 'completed' } } },
    ]
    const capped = paginate(events, undefined, 1, SessionSeq(3), undefined, 2)
    expect(capped.events.map(event => event.seq)).toEqual([2, 3])
    expect(capped.hasMore).toBe(true)
    // Without the cap the citation group start bounds the page instead.
    const uncapped = paginate(events, undefined, 1, SessionSeq(3))
    expect(uncapped.events.map(event => event.seq)).toEqual([0, 1, 2, 3])
  })

  it('rejects a non-positive event cap and message budget', () => {
    const address = { kind: 'session', sessionId: brandString<SessionId>('validation-only') } as const
    for (const maxEvents of [0, -1, 1.5]) {
      expect(() => resolveHistoryRequest({ address, maxEvents })).toThrow(
        'maxEvents must be a positive safe integer',
      )
    }
    expect(() => resolveHistoryRequest({ address, maxMessages: 0 })).toThrow(
      'maxMessages must be a positive safe integer',
    )
  })

  it('reports the unread prefix through hasMore when a page reaches below the window', async () => {
    const { ctx, header, baseSeq } = await fixture(300)
    using full = await ctx.sessionQuery.observeSession(header.id)
    using windowed = await ctx.sessionQuery.observeSession(header.id, { window: {} })
    const address = { kind: 'session', sessionId: header.id } as const

    // A cut below the window's first event has nothing to serve but must not lie.
    for (const beforeSeq of [baseSeq, baseSeq - 3]) {
      const belowCut = history(windowed, resolveHistoryRequest({ address, beforeSeq, maxMessages: 50 }))
      expect(belowCut.records).toEqual([])
      expect(belowCut.hasMore).toBe(true)
    }

    // A page that starts inside the window is served, clamped at its first event:
    // it is the suffix of the complete page the window still holds, never a lie.
    const inside = history(windowed, resolveHistoryRequest({ address, beforeSeq: baseSeq + 4, maxMessages: 50 }))
    const complete = history(full, resolveHistoryRequest({ address, beforeSeq: baseSeq + 4, maxMessages: 50 }))
    expect(inside.records).toEqual(complete.records.slice(-inside.records.length))
    expect(inside.records.length).toBe(4)
    expect(inside.hasMore).toBe(true)
    expect(complete.hasMore).toBe(true)
  })

  it('validates and pages a subagent address from the window baseline', async () => {
    const ctx = new Context()
    cleanups.push(async () => { await ctx.fiber.dispose() })
    await ctx.plugin(SessionStore)
    const parentSessionId = brandString<SessionId>('windowed-parent')
    const childSessionId = brandString<SessionId>('windowed-child')
    const header: SessionHeader = {
      version: SESSION_FORMAT_VERSION,
      id: childSessionId,
      createdAt: 1,
      cwd: '/workspace',
      isSeeded: false,
      origin: 'subagent',
      parentSession: parentSessionId,
    }
    const events = conversation(300)
    const baseSeq = SessionLogOffset(events.length - 500)
    const asOfSeq = SessionSeq(events.length - 1)
    // Only the history face is exercised here: the read carries the window's
    // events, cursor, and identity projections, which is what paging consumes.
    const observation = {
      source: 'window' as const,
      header,
      inheritedEventCount: SessionLogOffset(0),
      events: events.slice(baseSeq),
      cursor: asOfSeq,
      projections: {
        asOfSeq,
        values: { subagent: { seq: asOfSeq, mode: 'continuable' as const, label: 'windowed child' } },
      },
      retain: () => observation,
      [Symbol.dispose]: () => {},
    } as unknown as SessionObservation
    ctx.provide('sessionQuery', {
      observeSession: () => Promise.resolve(observation),
    } as never)
    const address = { kind: 'subagent' as const, parentSessionId, childSessionId, mode: 'unknown' as const }
    expect(() => { validateObservationAddress(address, observation) }).not.toThrow()
    const controller = new HistoryController(ctx)
    const page = await controller.events({ address, maxMessages: 10 }, new AbortController().signal)
    expect(page.records.length).toBeGreaterThan(0)
    expect(page.hasMore).toBe(true)
    expect(page.records.every(record => record.type === 'event')).toBe(true)
  })

  it('falls back to the complete read when the checkpoint cannot seed the fold', async () => {
    const { ctx, header, checkpointRowsForHeader } = await fixture(300)
    checkpointRowsForHeader.mockReturnValue({})
    const prepare = vi.spyOn(ctx.sessions, 'prepare')
    const controller = new HistoryController(ctx)
    const web = new WebController(ctx, controller, (observation) => { observation[Symbol.dispose]() })
    const stream = web.follow(
      { address: { kind: 'session', sessionId: header.id } },
      new AbortController().signal,
    )[Symbol.asyncIterator]()

    const first = await stream.next()
    if (first.done === true) throw new Error('follow ended before its opening snapshot')
    const opening = first.value as Extract<SessionFollowFrame, { type: 'snapshot' }>
    await stream.return?.()

    // A window that no checkpoint row can seed is served by the complete read,
    // which keeps every projection exact instead of publishing a partial set.
    expect(prepare).not.toHaveBeenCalled()
    expect(opening.records.length).toBeGreaterThan(0)
    expect(opening.projections).toEqual({ asOfSeq: SessionSeq(899), values: { windowPrompts: 300 } })
  })
})
