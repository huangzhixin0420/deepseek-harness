/**
 * Explicit activation prepares a cold Session's Agent once: an opening that
 * requests it hands over the cut it already read, a prompt arriving later joins
 * that preparation instead of a cold resume, a read-only opening starts no
 * Agent, and failures are contained and released so the next prompt retries.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createInboxStub, unsupportedModel } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SESSION_FORMAT_VERSION, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionQueryEngine from '@deepseek-ai/dsh-session-query'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { afterEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import type { ApiSessionAgentController } from '../src/agent.ts'
import SessionController from '../src/index.ts'
import type { SessionAddress, SessionPromptRequest } from '../src/types.ts'
import { createSessionTestController } from './test-remote.ts'

const roots: Context[] = []
const dirs: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(ctx => ctx.fiber.dispose()))
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

/** Production point reads; full-text search is outside this fixture. */
class PointQuery extends SessionQueryEngine {
  override searchSessions(): Promise<never> {
    return Promise.reject(new Error('warm selection fixture does not search sessions'))
  }

  override searchEvents(): Promise<never> {
    return Promise.reject(new Error('warm selection fixture does not search events'))
  }
}

function conversation(turns: number): SessionEvent[] {
  const events: SessionEvent[] = []
  for (let turn = 1; turn <= turns; turn++) {
    events.push({ type: 'turn/start', seq: SessionSeq(events.length), time: events.length + 1, data: { turn } })
    events.push({
      type: 'user/message',
      seq: SessionSeq(events.length),
      time: events.length + 1,
      data: createUserMessage({ content: [{ type: 'text', text: `prompt ${turn}` }], source: { kind: 'user' } }),
      surfaceOp: 'append',
    })
    events.push({
      type: 'turn/end',
      seq: SessionSeq(events.length),
      time: events.length + 1,
      data: { turn, reason: { kind: 'completed' } },
    })
  }
  return events
}

const defaults = {
  defaultModelSelection: () => ({ provider: 'fixture', model: 'fixture-model' }),
  cwd: '/tmp',
}

interface ColdFixture {
  ctx: Context
  controller: SessionController
  sessionId: SessionId
  /** Session reads the controller performs; an activating opening's own read is the only one. */
  observe: MockInstance
  /** Agent resumes the controller performs. */
  resume: MockInstance
  agents: ApiSessionAgentController
}

/** One stored cold Session on the shipped JSONL backend. */
async function coldFixture(turns = 3): Promise<ColdFixture> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-warm-selection-'))
  dirs.push(root)
  const ctx = new Context()
  roots.push(ctx)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(JsonlSessionPersistence, { root })
  new PointQuery(ctx)
  const header: SessionHeader = {
    version: SESSION_FORMAT_VERSION,
    id: SessionId('warm-selection'),
    createdAt: 1,
    cwd: '/workspace',
    isSeeded: false,
  }
  const handle = await ctx.sessionPersistence.create(header)
  await handle.append(conversation(turns))
  await handle.flush()
  await handle.close()
  ctx.provide('typertGateway', { getPendingRemoteEvents: () => [] } as never)
  const controller = await createSessionTestController(ctx, defaults)
  const agents = (controller as unknown as { agents: ApiSessionAgentController }).agents
  return {
    ctx,
    controller,
    sessionId: header.id,
    observe: vi.spyOn(ctx.sessionQuery, 'observeSession'),
    resume: vi.spyOn(ctx.agents, 'resume'),
    agents,
  }
}

const address = (sessionId: SessionId): SessionAddress => ({ kind: 'session', sessionId })

/** Publish one live stub Agent for a Session, as a finished resume would. */
async function publishAgent(ctx: Context, sessionId: SessionId): Promise<Agent> {
  const session = ctx.sessions.create(sessionId, { meta: { cwd: '/workspace' } })
  const inbox = createInboxStub()
  const agent = {
    id: sessionId,
    session,
    status: 'idle',
    ctx,
    inbox,
    model: unsupportedModel(),
    followup: (message: Parameters<Agent['followup']>[0]) => { inbox.append('next-turn', message) },
    steer: vi.fn(),
    cancel: vi.fn(),
    runMaintenance: () => Promise.reject(new Error('stub Agent has no maintenance')),
  } as unknown as Agent
  await ctx.agents.register(agent)
  return agent
}

function promptRequest(sessionId: SessionId, requestId: string): SessionPromptRequest {
  return {
    sessionId,
    requestId: requestId as SessionPromptRequest['requestId'],
    mode: 'queue',
    content: [{ type: 'text', text: `hello ${requestId}` }],
  }
}

/** Resume stub whose settlement the test controls, publishing the Agent once released. */
function deferredResume(
  ctx: Context,
  sessionId: SessionId,
  resume: MockInstance,
): { release: () => void } {
  const gate = Promise.withResolvers<undefined>()
  resume.mockImplementation(async () => {
    await gate.promise
    const agent = await publishAgent(ctx, sessionId)
    return { agent, dispose: () => Promise.resolve() }
  })
  return { release: () => { gate.resolve(undefined) } }
}

const SIGNAL = (): AbortSignal => new AbortController().signal

describe('Explicit Session activation', () => {
  it('starts no Agent for a read-only opening but reuses that cut when activation is requested', async () => {
    const { ctx, controller, sessionId, observe, resume } = await coldFixture()
    resume.mockImplementation(async () => {
      const agent = await publishAgent(ctx, sessionId)
      return { agent, dispose: () => Promise.resolve() }
    })
    const readOnly = new AbortController()
    const passive = controller.follow({ address: address(sessionId) }, readOnly.signal)[Symbol.asyncIterator]()
    await expect(passive.next()).resolves.toMatchObject({ value: { type: 'snapshot' } })
    // A read-only opening starts nothing, so nothing can join it.
    expect(resume).not.toHaveBeenCalled()
    expect(observe).toHaveBeenCalledOnce()
    readOnly.abort()
    await expect(passive.next()).resolves.toMatchObject({ done: true })

    const activating = new AbortController()
    const warmed = controller.follow(
      { address: address(sessionId), activate: true },
      activating.signal,
    )[Symbol.asyncIterator]()
    await expect(warmed.next()).resolves.toMatchObject({ value: { type: 'snapshot' } })
    await vi.waitFor(() => { expect(resume).toHaveBeenCalledOnce() })
    // The requesting opening's own read is the only read preparation needs.
    expect(observe).toHaveBeenCalledTimes(2)
    activating.abort()
    await expect(warmed.next()).resolves.toMatchObject({ done: true })
  })

  it('joins the preparation of an activating opening instead of resuming twice', async () => {
    const { ctx, controller, sessionId, resume } = await coldFixture()
    const preparation = deferredResume(ctx, sessionId, resume)
    const abort = new AbortController()
    const iterator = controller.follow(
      { address: address(sessionId), activate: true },
      abort.signal,
    )[Symbol.asyncIterator]()
    await expect(iterator.next()).resolves.toMatchObject({ value: { type: 'snapshot' } })
    await vi.waitFor(() => { expect(resume).toHaveBeenCalledOnce() })

    const admitted = controller.prompt(promptRequest(sessionId, 'joined-prompt'), SIGNAL())
    preparation.release()
    await expect(admitted).resolves.toEqual({ accepted: true })
    expect(resume).toHaveBeenCalledOnce()

    abort.abort()
    await expect(iterator.next()).resolves.toMatchObject({ done: true })
  })

  it('shares one preparation across concurrent cold prompts', async () => {
    const { ctx, controller, sessionId, resume } = await coldFixture()
    const preparation = deferredResume(ctx, sessionId, resume)
    const first = controller.prompt(promptRequest(sessionId, 'cold-a'), SIGNAL())
    const second = controller.prompt(promptRequest(sessionId, 'cold-b'), SIGNAL())
    await vi.waitFor(() => { expect(resume).toHaveBeenCalledOnce() })
    preparation.release()
    await expect(Promise.all([first, second])).resolves.toEqual([
      { accepted: true },
      { accepted: true },
    ])
    expect(resume).toHaveBeenCalledOnce()
  })

  it('serves a hot prompt without reading the Session or resuming', async () => {
    const { ctx, controller, sessionId, observe, resume } = await coldFixture()
    const preparation = deferredResume(ctx, sessionId, resume)
    const cold = controller.prompt(promptRequest(sessionId, 'cold'), SIGNAL())
    await vi.waitFor(() => { expect(resume).toHaveBeenCalledOnce() })
    preparation.release()
    await expect(cold).resolves.toEqual({ accepted: true })
    const reads = observe.mock.calls.length

    await expect(controller.prompt(promptRequest(sessionId, 'hot'), SIGNAL())).resolves.toEqual({ accepted: true })
    expect(observe.mock.calls).toHaveLength(reads)
    expect(resume).toHaveBeenCalledOnce()
  })

  it('never prepares an opening whose Session is already live', async () => {
    const { ctx, controller, sessionId, resume } = await coldFixture()
    await publishAgent(ctx, sessionId)
    const abort = new AbortController()
    const iterator = controller.follow(
      { address: address(sessionId), activate: true },
      abort.signal,
    )[Symbol.asyncIterator]()
    await expect(iterator.next()).resolves.toMatchObject({ value: { type: 'snapshot' } })
    expect(resume).not.toHaveBeenCalled()
    abort.abort()
    await expect(iterator.next()).resolves.toMatchObject({ done: true })
  })

  it('reports the live-or-preparing receipt without a second read', async () => {
    const { ctx, controller, sessionId, observe, resume } = await coldFixture()
    const preparation = deferredResume(ctx, sessionId, resume)
    const abort = new AbortController()
    const iterator = controller.follow(
      { address: address(sessionId), activate: true },
      abort.signal,
    )[Symbol.asyncIterator]()
    await expect(iterator.next()).resolves.toMatchObject({ value: { type: 'snapshot' } })
    await vi.waitFor(() => { expect(resume).toHaveBeenCalledOnce() })
    const reads = observe.mock.calls.length

    await expect(controller.activate({ address: address(sessionId) }, SIGNAL()))
      .resolves.toEqual({ accepted: true })
    expect(observe.mock.calls).toHaveLength(reads)

    preparation.release()
    abort.abort()
    await expect(iterator.next()).resolves.toMatchObject({ done: true })
  })

  it('checks cancellation before answering the live-or-preparing receipt', async () => {
    const { ctx, controller, sessionId, observe, resume } = await coldFixture()
    const preparation = deferredResume(ctx, sessionId, resume)
    const abort = new AbortController()
    const iterator = controller.follow(
      { address: address(sessionId), activate: true },
      abort.signal,
    )[Symbol.asyncIterator]()
    await expect(iterator.next()).resolves.toMatchObject({ value: { type: 'snapshot' } })
    await vi.waitFor(() => { expect(resume).toHaveBeenCalledOnce() })
    const reads = observe.mock.calls.length
    const cancelled = new AbortController()
    cancelled.abort()

    await expect(controller.activate({ address: address(sessionId) }, cancelled.signal))
      .rejects.toMatchObject({ name: 'AbortError' })
    expect(observe.mock.calls).toHaveLength(reads)

    preparation.release()
    abort.abort()
    await expect(iterator.next()).resolves.toMatchObject({ done: true })
  })

  it('contains a failed activation, releases it, and retries on the next prompt', async () => {
    const { ctx, controller, sessionId, resume, agents } = await coldFixture()
    const failure = new RemoteError('gateway/internal', 'resume unavailable', {})
    resume.mockImplementationOnce(() => Promise.reject(failure))
    const reported = vi.fn()
    ctx.on('api-session/error', reported)
    const abort = new AbortController()
    const iterator = controller.follow(
      { address: address(sessionId), activate: true },
      abort.signal,
    )[Symbol.asyncIterator]()
    await expect(iterator.next()).resolves.toMatchObject({ value: { type: 'snapshot' } })
    await vi.waitFor(() => {
      expect(reported).toHaveBeenCalledWith(sessionId, expect.stringContaining('resume unavailable'))
    })
    expect(agents.isAgentLiveOrPreparing(sessionId)).toBe(false)
    abort.abort()
    await expect(iterator.next()).resolves.toMatchObject({ done: true })

    resume.mockImplementationOnce(async () => {
      const agent = await publishAgent(ctx, sessionId)
      return { agent, dispose: () => Promise.resolve() }
    })
    await expect(controller.prompt(promptRequest(sessionId, 'retry'), SIGNAL())).resolves.toEqual({ accepted: true })
    expect(resume).toHaveBeenCalledTimes(2)
  })

  it('waits for an in-flight preparation during teardown', async () => {
    const { ctx, controller, sessionId, resume } = await coldFixture()
    const preparation = deferredResume(ctx, sessionId, resume)
    const abort = new AbortController()
    const iterator = controller.follow(
      { address: address(sessionId), activate: true },
      abort.signal,
    )[Symbol.asyncIterator]()
    await expect(iterator.next()).resolves.toMatchObject({ value: { type: 'snapshot' } })
    await vi.waitFor(() => { expect(resume).toHaveBeenCalledOnce() })
    abort.abort()
    await expect(iterator.next()).resolves.toMatchObject({ done: true })
    const disposing = ctx.fiber.dispose()
    let settled = false
    void disposing.then(() => { settled = true })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(settled).toBe(false)
    preparation.release()
    await disposing
    roots.splice(roots.indexOf(ctx), 1)
  })
})
