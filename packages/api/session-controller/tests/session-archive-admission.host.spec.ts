/**
 * Session Controller archive admission: ordinary list and search reads hand the
 * registry's archived ids to the query layer and never leak a row archived
 * during the read, while `includeArchived: true` restores the legacy corpus.
 */

import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import SessionStore, { SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import type { SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import {
  SessionQueryEngine,
  type SessionRecord,
  type SessionSearchHit,
  type SessionSearchRequest,
} from '@deepseek-ai/dsh-session-query'
import { createSessionTestRemote, installSessionReadTestServices, TEST_IMAGE_LIMITS } from './test-remote.ts'

const sid = (value: string): SessionId => value as SessionId
const defaults = { defaultModelSelection: () => ({ provider: 'p', model: 'm' }), cwd: '/tmp' }

function header(id: string): SessionHeader {
  return { version: SESSION_FORMAT_VERSION, id: sid(id), createdAt: 100, isSeeded: false, cwd: '/project' }
}

function record(id: string): SessionRecord {
  return { header: header(id), live: false, persisted: true }
}

function hit(id: string, index = 0): SessionSearchHit {
  return {
    ...record(id),
    bestMatch: {
      sessionId: sid(id),
      seq: index + 1,
      type: 'user/message',
      time: 200 + index,
      surface: 'current',
      snippet: `match ${id}`,
    },
  } as SessionSearchHit
}

/** Real query core with a programmable full-text search and spyable listing. */
class ArchiveSessionQuery extends SessionQueryEngine {
  constructor(
    ctx: Context,
    readonly searchSessions: SessionQueryEngine['searchSessions'],
  ) {
    super(ctx)
  }

  override searchEvents(): Promise<never> {
    return Promise.reject(new Error('event search is not configured in this test'))
  }
}

async function baseContext(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  ctx.provide('attachments', { imageLimits: TEST_IMAGE_LIMITS } as never)
  return ctx
}

describe('session archive admission', () => {
  it('excludes archived ids from ordinary lists and keeps them for the archive view', async () => {
    const ctx = await baseContext()
    const archived: SessionId[] = [sid('archived')]
    ctx.provide('workspaceRegistry', {
      get archivedSessionIds() { return archived },
    } as never)
    installSessionReadTestServices(ctx)
    const listSessions = vi.spyOn(ctx.sessionQuery, 'listSessions')
      .mockResolvedValue([record('archived'), record('visible')])
    const remote = await createSessionTestRemote(ctx, defaults)
    const signal = new AbortController().signal

    const ordinary = await remote.list({}, signal)
    expect(ordinary).toEqual({
      ok: true,
      value: { items: [expect.objectContaining({ sessionId: 'visible' })] },
    })
    expect(listSessions).toHaveBeenCalledExactlyOnceWith({
      signal,
      excludeSessionIds: new Set([sid('archived')]),
    })

    const archiveView = await remote.list({ includeArchived: true }, signal)
    expect(archiveView).toMatchObject({
      ok: true,
      value: { items: [{ sessionId: 'archived' }, { sessionId: 'visible' }] },
    })
    expect(listSessions).toHaveBeenLastCalledWith(signal)
    await ctx.fiber.dispose()
  })

  it('drops a row archived while the listing is still in flight', async () => {
    const ctx = await baseContext()
    let archived: SessionId[] = []
    ctx.provide('workspaceRegistry', {
      get archivedSessionIds() { return archived },
    } as never)
    installSessionReadTestServices(ctx)
    vi.spyOn(ctx.sessionQuery, 'listSessions').mockImplementation(async () => {
      archived = [sid('late')]
      return [record('late'), record('visible')]
    })
    const remote = await createSessionTestRemote(ctx, defaults)

    const response = await remote.list({}, new AbortController().signal)

    expect(response).toEqual({
      ok: true,
      value: { items: [expect.objectContaining({ sessionId: 'visible' })] },
    })
    await ctx.fiber.dispose()
  })

  it('excludes archived ids from ordinary search and restores them for the archive view', async () => {
    const ctx = await baseContext()
    const archived: SessionId[] = [sid('archived')]
    ctx.provide('workspaceRegistry', {
      get archivedSessionIds() { return archived },
    } as never)
    ctx.sessions.create(sid('archived'), { meta: header('archived') })
    ctx.sessions.create(sid('visible'), { meta: header('visible') })
    const searchSessions = vi.fn((_request: SessionSearchRequest) => Promise.resolve({
      items: [hit('archived'), hit('visible', 1)],
    }))
    const query = new ArchiveSessionQuery(ctx, searchSessions)
    const listSessions = vi.spyOn(query, 'listSessions')
    const remote = await createSessionTestRemote(ctx, defaults)
    const signal = new AbortController().signal

    const ordinary = await remote.search({ query: 'match' }, signal)
    expect(ordinary).toEqual({ ok: true, value: { items: [{ sessionId: 'visible', snippet: 'match visible' }], hasMore: false } })
    expect(searchSessions).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      query: 'match',
      excludeSessionIds: new Set([sid('archived')]),
    }), { signal })
    expect(listSessions).toHaveBeenCalledExactlyOnceWith({ signal, excludeSessionIds: new Set([sid('archived')]) })

    const archiveView = await remote.search({ query: 'match', includeArchived: true }, signal)
    expect(archiveView).toEqual({
      ok: true,
      value: {
        items: [
          { sessionId: 'archived', snippet: 'match archived' },
          { sessionId: 'visible', snippet: 'match visible' },
        ],
        hasMore: false,
      },
    })
    expect(searchSessions).toHaveBeenLastCalledWith(expect.not.objectContaining({
      excludeSessionIds: expect.anything(),
    }), { signal })
    expect(listSessions).toHaveBeenLastCalledWith(signal)
    await ctx.fiber.dispose()
  })
})
