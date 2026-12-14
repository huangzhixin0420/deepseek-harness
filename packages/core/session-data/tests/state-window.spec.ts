/**
 * Window restore in the State Map of `ctx.sessionData`: a stored-log suffix
 * read anchored one event below the lowest usable row watermark, seeded from
 * checkpoint rows so a cold read never folds the prefix it did not decode.
 */
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { buildSessionHeader, SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import { SESSION_STATE_LOG_GAP, SESSION_STATE_WINDOW_UNRESTORABLE } from '@deepseek-ai/dsh-session-data'
import type {
  SessionStateRegistration,
  SessionStateSnapshot,
  SessionStoredStateRows,
} from '@deepseek-ai/dsh-session-data'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { z } from 'zod'

const id = (raw: string): SessionId => brandString<SessionId>(raw)

/** Header of the log a window restore folds; the Session it names is never opened. */
const HEADER: SessionHeader = buildSessionHeader(id('window-restore'))

/** Counts every event from `start`, persisted at `stateVersion` 1. */
function counting(key: string, start = 0): SessionStateRegistration<string, number> {
  return { key, init: () => start, apply: state => state + 1, stateVersion: 1, stateSchema: z.number().int() }
}

/** Host-only state without a persisted form, as the Session Store's kernel keys are. */
const unpersisted = (key: string): SessionStateRegistration<string, number> => ({
  key, init: () => 0, apply: state => state,
})

/** Provider exposing the State Map's window faces exactly as a persisted provider reaches them. */
class WindowProvider extends MemorySessionDataService {
  /** @see SessionStateRegistry.restoreFloor */
  floor(rows: SessionStoredStateRows): SessionLogOffset | undefined {
    return this.states.restoreFloor(rows)
  }

  /** @see SessionStateRegistry.restoreFromWindow */
  restore(
    rows: SessionStoredStateRows,
    events: readonly SessionEvent[],
    baseSeq: SessionLogOffset,
  ): { states: SessionStateSnapshot; rows: SessionStoredStateRows } {
    return this.states.restoreFromWindow(rows, events, baseSeq, HEADER, SessionLogOffset(0))
  }
}

async function windowContext(): Promise<{ ctx: Context; provider: WindowProvider }> {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(WindowProvider)
  const service = ctx.get('sessionData')
  if (!(service instanceof WindowProvider)) throw new Error('window provider is not mounted')
  return { ctx, provider: service }
}

const turnStart = (seq: number): SessionEvent =>
  ({ type: 'turn/start', seq: SessionSeq(seq), time: seq, data: { turn: seq + 1 } })

/** The `HarnessError` code `run` throws, or `undefined` when it throws nothing of that kind. */
function codeOf(run: () => unknown): string | undefined {
  try {
    run()
  } catch (error: unknown) {
    return error instanceof HarnessError ? error.code : undefined
  }
  return undefined
}

describe('restoreFloor', () => {
  it('anchors one below the lowest usable watermark and skips generations without a persisted form', async () => {
    const { ctx, provider } = await windowContext()
    // No live generation at all: no read is worth making.
    expect(provider.floor({})).toBeUndefined()
    const kernel = await ctx.sessionData.register(unpersisted('test/kernel'))
    // A generation without a persisted form is never written to a row, so it imposes no read.
    expect(provider.floor({})).toBeUndefined()
    const count = await ctx.sessionData.register(counting('test/count'))
    const other = await ctx.sessionData.register(counting('test/other'))
    expect(provider.floor({})).toBe(0)
    // The lowest usable watermark is other's 5, so the anchored tail starts AT 5
    // (one below the first needed seq 6): the read then proves seq 5 still exists.
    expect(provider.floor({
      'test/count': { ver: 1, seq: SessionSeq(10), val: 11 },
      'test/other': { ver: 1, seq: SessionSeq(5), val: 6 },
    })).toBe(5)
    // A version-mismatched row forces that key back to a full refold, pulling the floor to 0.
    expect(provider.floor({
      'test/count': { ver: 2, seq: SessionSeq(10), val: 11 },
      'test/other': { ver: 1, seq: SessionSeq(5), val: 6 },
    })).toBe(0)
    // A fresh (-1) row still needs the whole tail from 0.
    expect(provider.floor({
      'test/count': { ver: 1, seq: -1, val: 0 },
      'test/other': { ver: 1, seq: -1, val: 0 },
    })).toBe(0)
    // Released generations do not count: with none persisted there is no read to make.
    await Promise.all([count.dispose(), other.dispose(), kernel.dispose()])
    expect(provider.floor({ 'test/count': { ver: 1, seq: SessionSeq(10), val: 11 } })).toBeUndefined()
  })
})

describe('restoreFromWindow', () => {
  it('serves a current checkpoint from the anchor read without reapplying the anchor event', async () => {
    const { ctx, provider } = await windowContext()
    await ctx.sessionData.register(counting('test/count'))
    await ctx.sessionData.register(counting('test/other'))
    const rows = {
      'test/count': { ver: 1, seq: SessionSeq(4), val: 3 },
      'test/other': { ver: 1, seq: SessionSeq(4), val: 7 },
    }
    // Both rows sit at the log end, so the floor is the last event itself: the anchored
    // tail read returns that one event to prove the stored log still reaches seq 4.
    expect(provider.floor(rows)).toBe(4)
    expect(provider.restore(rows, [turnStart(4)], SessionLogOffset(4))).toEqual({
      states: {
        asOfSeq: 4,
        states: { 'test/count': 3, 'test/other': 7 },
        meta: {
          'test/count': { seq: 4, stateVersion: 1, registered: true, error: false },
          'test/other': { seq: 4, stateVersion: 1, registered: true, error: false },
        },
      },
      rows: {
        'test/count': { ver: 1, seq: 4, val: 3 },
        'test/other': { ver: 1, seq: 4, val: 7 },
      },
    })
  })

  it('folds only past each usable row and rejects a log truncated below a row watermark', async () => {
    const { ctx, provider } = await windowContext()
    const folds = vi.fn((state: number, _event: SessionEvent) => state + 1)
    await ctx.sessionData.register({ ...counting('test/folded'), apply: folds })
    await ctx.sessionData.register(counting('test/current'))
    const rows = {
      'test/folded': { ver: 1, seq: SessionSeq(2), val: 3 },
      'test/current': { ver: 1, seq: SessionSeq(4), val: 7 },
    }
    // folded's watermark 2 is the lowest, so the anchored tail starts at 2.
    expect(provider.floor(rows)).toBe(2)
    const restored = provider.restore(rows, [turnStart(2), turnStart(3), turnStart(4)], SessionLogOffset(2))
    // The anchor event at seq 2 is not re-applied: folded folds exactly seqs 3 and 4.
    expect(folds.mock.calls.map(([, event]) => event.seq)).toEqual([3, 4])
    expect(restored.states.states).toEqual({ 'test/folded': 5, 'test/current': 7 })
    expect(restored.rows['test/folded']).toEqual({ ver: 1, seq: 4, val: 5 })
    expect(restored.rows['test/current']).toEqual({ ver: 1, seq: 4, val: 7 })
    // Crash-repair truncation: the log now ends at seq 1, so the anchored read from 4 is
    // empty and current's row (watermark 4) would be served stale — the restore refuses.
    expect(codeOf(() => provider.restore(rows, [], SessionLogOffset(4)))).toBe(SESSION_STATE_WINDOW_UNRESTORABLE)
  })

  it('rejects every unusable row in a non-empty window and refolds it only from seq 0', async () => {
    const { ctx, provider } = await windowContext()
    await ctx.sessionData.register(counting('test/count'))
    const base = SessionLogOffset(2)
    const tail = [turnStart(2), turnStart(3)]
    // Missing row.
    expect(codeOf(() => provider.restore({}, tail, base))).toBe(SESSION_STATE_WINDOW_UNRESTORABLE)
    // Version-mismatched row.
    expect(codeOf(() => provider.restore({ 'test/count': { ver: 9, seq: SessionSeq(2), val: 3 } }, tail, base)))
      .toBe(SESSION_STATE_WINDOW_UNRESTORABLE)
    // Row older than the window.
    expect(codeOf(() => provider.restore({ 'test/count': { ver: 1, seq: SessionSeq(0), val: 1 } }, tail, base)))
      .toBe(SESSION_STATE_WINDOW_UNRESTORABLE)
    // Row claiming events past the supplied end.
    expect(codeOf(() => provider.restore({ 'test/count': { ver: 1, seq: SessionSeq(9), val: 10 } }, tail, base)))
      .toBe(SESSION_STATE_WINDOW_UNRESTORABLE)
    // Row whose state fails the registered schema.
    expect(codeOf(() => provider.restore({ 'test/count': { ver: 1, seq: SessionSeq(2), val: 'drifted' } }, tail, base)))
      .toBe(SESSION_STATE_WINDOW_UNRESTORABLE)
    // The same refused rows over the full log (baseSeq 0) refold from init instead.
    const full = [turnStart(0), turnStart(1), turnStart(2), turnStart(3)]
    expect(provider.restore({ 'test/count': { ver: 9, seq: SessionSeq(2), val: 3 } }, full, SessionLogOffset(0))
      .states.states).toEqual({ 'test/count': 4 })
  })

  it('refolds from init over a full log, omits unpersisted generations, and rejects a gapped window', async () => {
    const { ctx, provider } = await windowContext()
    await ctx.sessionData.register(counting('test/count'))
    await ctx.sessionData.register(unpersisted('test/kernel'))
    // Nothing stored and no prefix: the cut is init-derived for every persisted generation,
    // and a generation without a persisted form is restored nowhere and written back nowhere.
    expect(provider.restore({}, [], SessionLogOffset(0))).toEqual({
      states: {
        asOfSeq: -1,
        states: { 'test/count': 0 },
        meta: { 'test/count': { seq: -1, stateVersion: 1, registered: true, error: false } },
      },
      rows: { 'test/count': { ver: 1, seq: -1, val: 0 } },
    })
    // A window whose seqs skip the next expected one cannot annotate the fold.
    expect(codeOf(() => provider.restore({}, [turnStart(0), turnStart(2)], SessionLogOffset(0)))).toBe(SESSION_STATE_LOG_GAP)
    // A released generation contributes nothing to the cut or its refreshed rows.
    const released = await ctx.sessionData.register(counting('test/released'))
    await released.dispose()
    expect(provider.restore({}, [turnStart(0)], SessionLogOffset(0)).states.states).toEqual({ 'test/count': 1 })
  })
})
