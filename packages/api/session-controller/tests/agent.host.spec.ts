import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { agentPresetProjectionDefinition } from '@deepseek-ai/dsh-agent-preset-registry'
import SessionStore, { SESSION_FORMAT_VERSION, SessionId, SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionHeader } from '@deepseek-ai/dsh-session'
import { SessionAlreadyOwnedError, SessionPersistenceRevision } from '@deepseek-ai/dsh-session-persistence'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { SessionObservation } from '@deepseek-ai/dsh-session-query'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ApiSessionAgentController,
  ApiSessionCwdConflict,
} from '../src/agent.ts'
import { installSessionReadTestServices, testSessionPersistence } from './test-remote.ts'

const roots: Context[] = []

/** Session cwd roots created per test, removed after their context settles. */
const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(ctx => ctx.fiber.dispose()))
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function harness(): Promise<{ ctx: Context; agents: ApiSessionAgentController }> {
  const ctx = new Context()
  roots.push(ctx)
  await ctx.plugin(TypertRegistry)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  installSessionReadTestServices(ctx)
  await ctx.sessionProjections.register(agentPresetProjectionDefinition)
  ctx.provide('agentDefaultModel', {
    currentSelection: () => ({ provider: 'fixture', model: 'fixture-model' }),
    saveSelection: () => Promise.resolve(),
  } as never)
  const agents = new ApiSessionAgentController(ctx)
  agents.initialize()
  return { ctx, agents }
}

function header(id: string, cwd: string | null = '/workspace'): SessionHeader {
  return {
    version: SESSION_FORMAT_VERSION,
    id: SessionId(id),
    createdAt: 1,
    isSeeded: false,
    ...(cwd === null ? {} : { cwd }),
  }
}

function providePersistence(ctx: Context, persistence: Record<string, unknown>): () => void {
  return ctx.provide('sessionPersistence', testSessionPersistence(ctx, persistence) as never)
}

function agent(ctx: Context, meta: SessionHeader): Agent {
  const session = ctx.sessions.create(meta.id, { meta })
  return { id: meta.id, session, status: 'idle', ctx } as Agent
}

function unpublishedAgent(ctx: Context, meta: SessionHeader): Agent {
  return {
    id: meta.id,
    session: { id: meta.id, header: meta, events: [] },
    status: 'idle',
    ctx,
  } as unknown as Agent
}

describe('ApiSession identity failures', () => {
  it('describes cwd conflicts with and without a recorded cwd', () => {
    expect(new ApiSessionCwdConflict(SessionId('missing-cwd'), '/wanted', undefined).message)
      .toContain('records no cwd')
    expect(new ApiSessionCwdConflict(SessionId('wrong-cwd'), '/wanted', '/existing').message)
      .toContain('belongs to "/existing"')
  })
})

describe('ApiSession Agent lookup and recovery', () => {
  it('resumes a cold Session from a window read when a checkpoint proves the preset', async () => {
    const { ctx, agents } = await harness()
    const meta = header('window-resume')
    const events: SessionEvent[] = []
    for (let turn = 0; turn < 450; turn++) {
      events.push({ type: 'turn/start', seq: SessionSeq(events.length), time: events.length + 1, data: { turn } })
      events.push({ type: 'turn/end', seq: SessionSeq(events.length), time: events.length + 1, data: { turn, reason: { kind: 'completed' } } })
    }
    const counters = { read: 0, readTail: 0 }
    const baseSeq = events.length - 500
    // Every registered unit needs a row at the window base: fold the prefix once.
    const checkpointRows = ctx.sessionProjections
      .restore({}, events.slice(0, baseSeq), SessionLogOffset(0), meta, SessionLogOffset(0))
      .checkpoint
    ctx.provide('sessionPersistence', {
      stat: () => Promise.resolve({ header: meta, revision: SessionPersistenceRevision('r1') }),
      open: (_id: string, access: string) => Promise.resolve({
        id: meta.id,
        header: meta,
        inheritedEventCount: SessionLogOffset(0),
        access,
        read: () => {
          counters.read += 1
          return Promise.resolve({ eventState: 'detached', events })
        },
        readTail: (maxEvents: number) => {
          counters.readTail += 1
          const start = Math.max(0, events.length - maxEvents)
          return Promise.resolve({
            eventState: 'detached',
            events: events.slice(start),
            logLength: SessionLogOffset(events.length),
            baseSeq: SessionLogOffset(start),
          })
        },
        append: () => Promise.reject(new Error('read-only test handle')),
        flush: () => Promise.reject(new Error('read-only test handle')),
        close: () => Promise.resolve(),
        [Symbol.asyncDispose]: () => Promise.resolve(),
      }),
    } as never)
    const checkpoint = { ...checkpointRows, agentPreset: { ver: 1, seq: SessionLogOffset(baseSeq), val: 'reviewer' } }
    ctx.provide('sessionProjectionCache', {
      checkpointForRestore: () => ({ rows: checkpoint, floor: SessionLogOffset(baseSeq) }),
      hydratePrepared: (session: never, log: readonly SessionEvent[]) =>
        ctx.sessionProjections.hydrate(session, {}, log, SessionLogOffset(0)),
      backfillPrepared: () => undefined,
    } as never)
    const resolvedPresets: (string | undefined)[] = []
    ctx.provide('agentPresets', {
      resolve: (presetId: string | undefined) => {
        resolvedPresets.push(presetId)
        return Promise.resolve({ id: presetId ?? 'standard' })
      },
      mount: () => Promise.resolve(),
    } as never)
    const resumed = unpublishedAgent(ctx, meta)
    const resume = vi.spyOn(ctx.agents, 'resume').mockResolvedValue({
      agent: resumed,
      dispose: () => Promise.resolve(),
    })
    const result = await agents.resolveAgent(meta.id)
    if ('error' in result) throw new Error(`resume failed: ${String(result.error.message)}`)

    // The resume preflight reads the tail once; the complete log is never
    // decoded for it, and the preset comes from the checkpoint-seeded window.
    expect(counters.readTail).toBe(1)
    expect(counters.read).toBe(0)
    expect(resolvedPresets).toEqual(['reviewer'])
    expect(resume).toHaveBeenCalledOnce()
  })

  it('falls back to the complete read when the window cannot prove the preset', async () => {
    const { ctx, agents } = await harness()
    const meta = header('window-resume-unproven')
    const events: SessionEvent[] = []
    for (let turn = 0; turn < 450; turn++) {
      events.push({ type: 'turn/start', seq: SessionSeq(events.length), time: events.length + 1, data: { turn } })
      events.push({ type: 'turn/end', seq: SessionSeq(events.length), time: events.length + 1, data: { turn, reason: { kind: 'completed' } } })
    }
    events.splice(10, 0, { type: 'agent-preset/selected', seq: SessionSeq(10), time: 11, data: { agentPreset: 'prefix-only' } })
    for (let index = 11; index < events.length; index++) {
      events[index] = { ...events[index]!, seq: SessionSeq(index) }
    }
    const counters = { read: 0, readTail: 0 }
    ctx.provide('sessionPersistence', {
      stat: () => Promise.resolve({ header: meta, revision: SessionPersistenceRevision('r1') }),
      open: (_id: string, access: string) => Promise.resolve({
        id: meta.id,
        header: meta,
        inheritedEventCount: SessionLogOffset(0),
        access,
        read: () => {
          counters.read += 1
          return Promise.resolve({ eventState: 'detached', events })
        },
        readTail: (maxEvents: number) => {
          counters.readTail += 1
          const start = Math.max(0, events.length - maxEvents)
          return Promise.resolve({
            eventState: 'detached',
            events: events.slice(start),
            logLength: SessionLogOffset(events.length),
            baseSeq: SessionLogOffset(start),
          })
        },
        append: () => Promise.reject(new Error('read-only test handle')),
        flush: () => Promise.reject(new Error('read-only test handle')),
        close: () => Promise.resolve(),
        [Symbol.asyncDispose]: () => Promise.resolve(),
      }),
    } as never)
    ctx.provide('sessionProjectionCache', {
      checkpointForRestore: () => ({ rows: {}, floor: SessionLogOffset(0) }),
      hydratePrepared: (session: never, log: readonly SessionEvent[]) =>
        ctx.sessionProjections.hydrate(session, {}, log, SessionLogOffset(0)),
      backfillPrepared: () => undefined,
    } as never)
    const resolvedPresets: (string | undefined)[] = []
    ctx.provide('agentPresets', {
      resolve: (presetId: string | undefined) => {
        resolvedPresets.push(presetId)
        return Promise.resolve({ id: presetId ?? 'standard' })
      },
      mount: () => Promise.resolve(),
    } as never)
    const resumed = unpublishedAgent(ctx, meta)
    vi.spyOn(ctx.agents, 'resume').mockResolvedValue({ agent: resumed, dispose: () => Promise.resolve() })
    vi.useFakeTimers()

    const result = await agents.resolveAgent(meta.id)
    if ('error' in result) throw new Error(`resume failed: ${String(result.error.message)}`)

    // The only recorded preset sits outside the window: the read must decode
    // the complete log rather than resume under the header's default.
    expect(counters.readTail).toBe(1)
    expect(counters.read).toBe(1)
    expect(resolvedPresets).toEqual(['prefix-only'])
    vi.useRealTimers()
  })

  it('resumes directly from a retained observation and rejects an invalid observed header', async () => {
    const { ctx, agents } = await harness()
    const meta = header('observed-resume')
    const resumed = unpublishedAgent(ctx, meta)
    const resume = vi.spyOn(ctx.agents, 'resume').mockResolvedValue({
      agent: resumed,
      dispose: () => Promise.resolve(),
    })
    const observed = {
      source: 'prepared',
      baseSeq: SessionLogOffset(0),
      header: meta,
      events: [],
      cursor: -1,
      projections: { asOfSeq: -1, values: {} },
      retain: vi.fn(),
      [Symbol.dispose]: vi.fn(),
    } as unknown as SessionObservation

    await expect(agents.resolveObservedAgent(observed)).resolves.toEqual({ agent: resumed })
    expect(resume).toHaveBeenCalledWith(expect.objectContaining({ resumeSessionId: meta.id }))

    const invalid = {
      ...observed,
      header: header('observed-without-cwd', null),
    } as SessionObservation
    await expect(agents.resolveObservedAgent(invalid)).resolves.toMatchObject({
      error: { code: 'session/not-found' },
    })
  })

  it('projects live Agent contexts and maps missing cold identities through Typert lookup failures', async () => {
    const { ctx } = await harness()
    const live = agent(ctx, header('live'))
    await ctx.agents.register(live)
    providePersistence(ctx, {
      list: () => Promise.resolve([]),
      inspect: vi.fn(),
    })
    const host = ctx.typert.contexts.getHost('agent')
    if (host === undefined) throw new Error('Agent Context resolver was not registered')

    await expect(host.resolve(live.id)).resolves.toBe(live.ctx)
    await expect(host.resolve(SessionId('missing'))).rejects.toMatchObject({ code: 'session/not-found' })
  })

  it('returns raced ordinary Agents and ownership failures after resume throws', async () => {
    const ordinary = await harness()
    const ordinaryMeta = header('ordinary-race')
    providePersistence(ordinary.ctx, {
      list: () => Promise.resolve([ordinaryMeta]),
      inspect: () => Promise.resolve({ meta: ordinaryMeta, events: [] }),
    })
    const winner = agent(ordinary.ctx, ordinaryMeta)
    vi.spyOn(ordinary.ctx.agents, 'resume').mockImplementation(async () => {
      await ordinary.ctx.agents.register(winner)
      throw new Error('raced publication')
    })
    await expect(ordinary.agents.resolveAgent(ordinaryMeta.id)).resolves.toEqual({ agent: winner })

    const child = await harness()
    const childMeta = header('child-race')
    providePersistence(child.ctx, {
      list: () => Promise.resolve([childMeta]),
      inspect: () => Promise.resolve({ meta: childMeta, events: [] }),
    })
    vi.spyOn(child.ctx.agents, 'resume').mockImplementation(async () => {
      child.ctx.sessions.create(childMeta.id, {
        meta: { ...childMeta, parentSession: SessionId('parent'), origin: 'subagent' },
      })
      throw new Error('raced child publication')
    })
    await expect(child.agents.resolveAgent(childMeta.id)).resolves.toMatchObject({
      error: { code: 'session/agent-busy' },
    })
  })

  it('reports not-found and ordinary resume failures without fabricating an Agent', async () => {
    const missing = await harness()
    providePersistence(missing.ctx, {
      list: () => Promise.resolve([]),
      inspect: vi.fn(),
    })
    await expect(missing.agents.resolveAgent(SessionId('missing'))).resolves.toMatchObject({
      error: { code: 'session/not-found' },
    })

    const failed = await harness()
    const meta = header('failed')
    providePersistence(failed.ctx, {
      list: () => Promise.resolve([meta]),
      inspect: () => Promise.resolve({ meta, events: [] }),
    })
    vi.spyOn(failed.ctx.agents, 'resume').mockRejectedValue(new Error('factory unavailable'))
    await expect(failed.agents.resolveAgent(meta.id)).resolves.toMatchObject({
      error: { code: 'gateway/internal', message: expect.stringContaining('factory unavailable') as string },
    })
  })

  it('identifies a held Session writer without classifying other resume failures as contention', async () => {
    const { ctx, agents } = await harness()
    const meta = header('owned-session')
    providePersistence(ctx, {
      list: () => Promise.resolve([meta]),
      inspect: () => Promise.resolve({ meta, events: [] }),
    })
    const resume = vi.spyOn(ctx.agents, 'resume').mockRejectedValue(new SessionAlreadyOwnedError(meta.id))
    await expect(agents.resolveAgent(meta.id)).resolves.toMatchObject({
      error: { code: 'session/writer-held', details: { sessionId: meta.id } },
    })
    resume.mockRejectedValue(Object.assign(new Error('another module copy'), { name: 'SessionAlreadyOwnedError' }))
    await expect(agents.resolveAgent(meta.id)).resolves.toMatchObject({
      error: { code: 'session/writer-held', details: { sessionId: meta.id } },
    })
    resume.mockRejectedValue(new Error('unrelated failure'))
    await expect(agents.resolveAgent(meta.id)).resolves.toMatchObject({
      error: { code: 'gateway/internal' },
    })
  })

  it('retains resume diagnostics without a persistence service', async () => {
    const { ctx, agents } = await harness()
    const meta = header('memory-only-resume')
    ctx.sessions.create(meta.id, { meta })
    vi.spyOn(ctx.agents, 'resume').mockRejectedValue(new Error('factory unavailable'))
    await expect(agents.resolveAgent(meta.id)).resolves.toMatchObject({
      error: { code: 'gateway/internal', message: expect.stringContaining('factory unavailable') as string },
    })
  })

  it('requires projected observations before activation', async () => {
    const { agents } = await harness()
    const meta = header('unprojected-observation')
    const observed = {
      source: 'prepared',
      baseSeq: SessionLogOffset(0),
      header: meta,
      events: [],
      cursor: -1,
      retain: vi.fn(),
      [Symbol.dispose]: vi.fn(),
    } as unknown as SessionObservation

    expect(() => agents.presetForObservation(observed)).toThrow(
      'Agent activation requires a projected Session observation',
    )
  })
})

describe('ApiSession creation', () => {
  it('rejects a resume that subagent routing adopts before publication', async () => {
    const child = await harness()
    const childMeta = header('resume-child-race')
    providePersistence(child.ctx, {
      list: () => Promise.resolve([childMeta]),
      inspect: () => Promise.resolve({ meta: childMeta, events: [] }),
    })
    child.ctx.provide('agentPresets', {
      resolve: () => {
        child.ctx.sessions.create(childMeta.id, {
          meta: { ...childMeta, parentSession: SessionId('parent'), origin: 'subagent' },
        })
        return Promise.resolve({ id: 'standard' })
      },
      mount: () => Promise.resolve(),
    } as never)
    await expect(child.agents.resolveAgent(childMeta.id)).resolves.toMatchObject({
      error: { code: 'session/agent-busy' },
    })
  })

  it('surfaces directory creation failure', async () => {
    const { agents } = await harness()
    const parent = mkdtempSync(join(tmpdir(), 'dsh-session-controller-file-'))
    tempDirs.push(parent)
    const file = join(parent, 'file')
    writeFileSync(file, 'not a directory')
    await expect(agents.createSession({ cwd: join(file, 'child'), reusable: () => true }))
      .rejects.toThrow('failed to ensure project directory')
  })
})
