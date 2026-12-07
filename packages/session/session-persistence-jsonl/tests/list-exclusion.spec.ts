/**
 * `list({ excludeSessionIds })`: an excluded Session must be skipped by its
 * encoded directory name before anything inside that directory is read —
 * content listing, header, stat, the root encoding check, and the historical
 * corpus fingerprint. Omitting the option (or passing an empty set) keeps the
 * listing behavior exactly as it was.
 * @module dsh-session-persistence-jsonl/tests/list-exclusion
 */

import { Context } from '@deepseek-ai/cordis'
import { SESSION_FORMAT_VERSION, SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { generationLogFilename, sessionDir } from '../src/format.ts'
import { meta, oneTurnLog } from '../../session-persistence/tests/contract.ts'

/**
 * Every filesystem read attempted while `enabled` is set. The recorder wraps
 * the promise API the backend imports, so an assertion here observes the real
 * call sites rather than an injected test double of its internals.
 */
const trace = vi.hoisted(() => ({
  enabled: false,
  paths: [] as string[],
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  const record = (path: unknown): void => {
    if (trace.enabled) trace.paths.push(String(path))
  }
  return {
    ...actual,
    readdir: (async (...args: Parameters<typeof actual.readdir>) => {
      record(args[0])
      return actual.readdir(...args)
    }) as typeof actual.readdir,
    stat: (async (...args: Parameters<typeof actual.stat>) => {
      record(args[0])
      return actual.stat(...args)
    }) as typeof actual.stat,
    open: (async (...args: Parameters<typeof actual.open>) => {
      record(args[0])
      return actual.open(...args)
    }) as typeof actual.open,
    readFile: (async (...args: Parameters<typeof actual.readFile>) => {
      record(args[0])
      return actual.readFile(...args)
    }) as typeof actual.readFile,
  }
})

/** Paths the traversal touched inside one directory, including the directory itself. */
function touchedWithin(paths: readonly string[], directory: string): string[] {
  const prefix = directory + sep
  return paths.filter(path => path === directory || path.startsWith(prefix))
}

/** Artifact path for one current-format Session stored with the `none` encoding. */
function artifactPath(root: string, cwd: string, id: SessionId): string {
  return join(sessionDir(root, cwd, id), generationLogFilename(SESSION_FORMAT_VERSION, 'none'))
}

let root: string
let ctx: Context

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'dsh-jsonl-exclude-'))
  ctx = new Context()
  await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
})

afterEach(async () => {
  trace.enabled = false
  trace.paths.length = 0
  await ctx.fiber.dispose()
  await rm(root, { recursive: true, force: true })
})

/** Materialize one one-turn Session through the public write path. */
async function seed(id: string, cwd: string): Promise<void> {
  const handle = await ctx.sessionPersistence.create(meta(id, cwd))
  try {
    await handle.append(oneTurnLog())
  } finally {
    await handle.close()
  }
}

describe('JsonlSessionPersistence listing exclusions', () => {
  it('skips an excluded session before reading its directory, header, or stat', async () => {
    await seed('kept-a1', '/work-a')
    await seed('excluded-a2', '/work-a')
    await seed('kept-b1', '/work-b')
    const excludedId = SessionId('excluded-a2')
    const excludedDir = sessionDir(root, '/work-a', excludedId)

    trace.paths.length = 0
    trace.enabled = true
    const listed = await ctx.sessionPersistence.list({ excludeSessionIds: new Set([excludedId]) })
    trace.enabled = false

    expect(listed.map(snapshot => snapshot.header.id).sort()).toEqual(['kept-a1', 'kept-b1'])
    // No directory content listing, header read, or stat inside the excluded Session.
    expect(touchedWithin(trace.paths, excludedDir)).toEqual([])
    expect(trace.paths).not.toContain(artifactPath(root, '/work-a', excludedId))

    // The remaining Sessions were still discovered and read: the skip is targeted,
    // not a silently empty traversal.
    expect(trace.paths).toContain(artifactPath(root, '/work-a', SessionId('kept-a1')))
    expect(trace.paths).toContain(artifactPath(root, '/work-b', SessionId('kept-b1')))
    expect(touchedWithin(trace.paths, sessionDir(root, '/work-a', SessionId('kept-a1'))))
      .not.toEqual([])
  })

  it('keeps the unfiltered listing behavior when the option is omitted or empty', async () => {
    await seed('kept-a1', '/work-a')
    await seed('excluded-a2', '/work-a')
    const excludedId = SessionId('excluded-a2')
    const excludedDir = sessionDir(root, '/work-a', excludedId)

    const unfiltered = await ctx.sessionPersistence.list()
    const expectedIds = ['excluded-a2', 'kept-a1']
    expect(unfiltered.map(snapshot => snapshot.header.id).sort()).toEqual(expectedIds)

    trace.paths.length = 0
    trace.enabled = true
    const omitted = await ctx.sessionPersistence.list()
    const emptySet = await ctx.sessionPersistence.list({ excludeSessionIds: new Set() })
    trace.enabled = false

    expect(omitted).toEqual(unfiltered)
    expect(emptySet).toEqual(unfiltered)
    // Absent the option, the Session is read exactly as it always was.
    expect(touchedWithin(trace.paths, excludedDir)).not.toEqual([])
  })

  it('does not read an excluded session during the root encoding check', async () => {
    await seed('kept', '/work-a')
    const excludedId = SessionId('excluded-opposite')
    const excludedDir = sessionDir(root, '/work-a', excludedId)
    await mkdir(excludedDir, { recursive: true })
    // A directory the unfiltered encoding check refuses: reading it at all
    // would fail the whole listing, so resolving proves the skip.
    await writeFile(join(excludedDir, generationLogFilename(SESSION_FORMAT_VERSION, 'zstd')), 'not a frame')

    trace.paths.length = 0
    trace.enabled = true
    const listed = await ctx.sessionPersistence.list({ excludeSessionIds: new Set([excludedId]) })
    trace.enabled = false

    expect(listed.map(snapshot => snapshot.header.id)).toEqual(['kept'])
    expect(touchedWithin(trace.paths, excludedDir)).toEqual([])

    // A filtered check validates less than the whole root, so it must not cache:
    // the same backend still refuses the unfiltered listing.
    await expect(ctx.sessionPersistence.list()).rejects.toThrow(/uses \.jsonl\.zstd/)
  })

  it('filters an excluded pending session without touching its session directory', async () => {
    const kept = await ctx.sessionPersistence.create(meta('pending-kept', '/work-a'))
    const excluded = await ctx.sessionPersistence.create(meta('pending-excluded', '/work-a'))
    try {
      trace.paths.length = 0
      trace.enabled = true
      const listed = await ctx.sessionPersistence.list({ excludeSessionIds: new Set([excluded.id]) })
      trace.enabled = false

      expect(listed.map(snapshot => snapshot.header.id)).toEqual(['pending-kept'])
      expect(touchedWithin(trace.paths, sessionDir(root, '/work-a', excluded.id))).toEqual([])
    } finally {
      await kept.close()
      await excluded.close()
    }
  })

  it('matches the excluded id by its encoded directory name', async () => {
    await seed('kept', '/work-a')
    // A path-significant Session id lives under exactly one escaped directory
    // segment; the caller excludes the raw id, the traversal skips the segment.
    const unsafeId = SessionId('../escape')
    await seed(unsafeId, '/work-a')
    const unsafeDir = sessionDir(root, '/work-a', unsafeId)
    expect(unsafeDir.endsWith(`${sep}..~002Fescape`)).toBe(true)

    trace.paths.length = 0
    trace.enabled = true
    const listed = await ctx.sessionPersistence.list({ excludeSessionIds: new Set([unsafeId]) })
    trace.enabled = false

    expect(listed.map(snapshot => snapshot.header.id)).toEqual(['kept'])
    expect(touchedWithin(trace.paths, unsafeDir)).toEqual([])
  })
})
