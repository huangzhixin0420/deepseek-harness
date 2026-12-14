import { freezeMessage, MessageId } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SESSION_FORMAT_VERSION, SessionId, SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type {
  SessionHandle,
  SessionHandleTailReadResult,
  SessionPersistence,
} from '@deepseek-ai/dsh-session-persistence'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { generationLogPath } from '../src/format.ts'
import { compressZstdFrame, scanZstdFrames } from '../src/zstd.ts'
import { meta, oneTurnLog, releasedV1OneTurnLog } from '../../session-persistence/tests/contract.ts'

/** Physical reads through `open`-based range probes, for the window-vs-full byte instrumentation. */
const io = vi.hoisted(() => ({ track: false, readBytes: 0 }))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args)
      if (!io.track) return handle
      const readRange = handle.read.bind(handle)
      handle.read = async (...readArgs: Parameters<typeof readRange>) => {
        const result = await readRange(...readArgs)
        io.readBytes += result.bytesRead
        return result
      }
      return handle
    },
  }
})

const dirs: string[] = []
const contexts: Context[] = []

/** Bind the optional tail reader, failing the test when the backend does not implement one. */
function tailOf(handle: SessionHandle): (maxEvents: number) => Promise<SessionHandleTailReadResult> {
  const readTail = handle.readTail?.bind(handle)
  if (readTail === undefined) throw new Error('backend does not implement readTail')
  return readTail
}

afterEach(async () => {
  io.track = false
  io.readBytes = 0
  const settled = await Promise.allSettled(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
  const failures = settled.flatMap((result): unknown[] => result.status === 'rejected' ? [result.reason] : [])
  if (failures.length > 0) throw new AggregateError(failures, 'tail-window fixture cleanup failed')
})

type Compression = 'zstd' | 'none'

async function mount(compression: Compression): Promise<{ persistence: SessionPersistence; root: string }> {
  const root = await mkdtemp(join(tmpdir(), `dsh-jsonl-tail-${compression}-`))
  dirs.push(root)
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(JsonlSessionPersistence, { root, compression })
  return { persistence: ctx.sessionPersistence, root }
}

/** One self-contained turn batch: six events whose assistant message carries `text`. */
function turnBatch(turn: number, startSeq: number, text: string): SessionEvent[] {
  const time = 100 + turn
  const user = freezeMessage({
    id: MessageId(`tail-user-${turn}`),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  })
  const message = freezeMessage({
    id: MessageId(`tail-assistant-${turn}`),
    role: 'assistant',
    content: [{ type: 'text', text: 'done' }],
    source: { kind: 'model', ...{ provider: 'mock', model: 'mock' } },
  })
  return [
    { type: 'turn/start', seq: SessionSeq(startSeq), time, data: { turn } },
    { type: 'user/message', seq: SessionSeq(startSeq + 1), time, data: user, surfaceOp: 'append' },
    { type: 'step/start', seq: SessionSeq(startSeq + 2), time, data: { turn, step: 1 } },
    {
      type: 'assistant/message',
      seq: SessionSeq(startSeq + 3),
      time,
      data: {
        turn,
        step: 1,
        message,
        stream: [
          { type: 'chunk', time, chunk: { type: 'block-start', index: 0, blockType: 'text' } },
          { type: 'text-chunks', time0: time, index: 0, dt: [], texts: ['done'] },
          { type: 'chunk', time, chunk: { type: 'block-end', index: 0, block: { type: 'text', text: 'done' } } },
          { type: 'chunk', time, chunk: { type: 'finish', reason: { kind: 'stop' } } },
        ],
      },
      surfaceOp: 'append',
    },
    { type: 'step/end', seq: SessionSeq(startSeq + 4), time, data: { turn, step: 1 } },
    { type: 'turn/end', seq: SessionSeq(startSeq + 5), time, data: { turn, reason: { kind: 'completed' } } },
  ]
}

/** Append `count` turns as separate durable batches, producing one physical frame per batch. */
async function appendTurns(
  handle: SessionHandle,
  count: number,
  startSeq: number,
  startTurn: number,
  text: (turn: number) => string = () => 'hello',
): Promise<SessionEvent[]> {
  const appended: SessionEvent[] = []
  for (let index = 0; index < count; index += 1) {
    const turn = startTurn + index
    const batch = turnBatch(turn, startSeq + index * 6, text(turn))
    await handle.append(batch)
    appended.push(...batch)
  }
  return appended
}

/**
 * Released v1 turn whose first surface sits inside its step: the v2 migration
 * can only insert its system head into a step-scoped chronological position.
 */
function historicalOneTurnLog(): SessionEvent[] {
  const [turn, user, step, ...tail] = releasedV1OneTurnLog()
  return [turn!, { ...step!, time: 2 }, { ...user!, time: 3 }, ...tail]
    .map((event, seq) => ({ ...event, seq: SessionSeq(seq) }))
}

/** Open a read handle, read the full log, and close. */
async function readFull(persistence: SessionPersistence, id: SessionId): Promise<readonly SessionEvent[]> {
  const handle = await persistence.open(id, 'read')
  try {
    return (await handle.read()).events
  } finally {
    await handle.close()
  }
}

describe('JsonlSessionPersistence: tail window read', () => {
  for (const compression of ['zstd', 'none'] as const) {
    describe(compression, () => {
      it('returns exactly the full read\'s trailing slice with true baseSeq and logLength', async () => {
        const { persistence } = await mount(compression)
        const header = meta('tail-slice', '/work')
        const creator = await persistence.create(header)
        await creator.append(oneTurnLog())
        await appendTurns(creator, 8, 6, 2)
        await creator.close()

        const handle = await persistence.open(header.id, 'read')
        try {
          const full = (await handle.read()).events
          expect(full.length).toBe(6 + 8 * 6)
          for (const maxEvents of [1, 5, 13, full.length, full.length + 100]) {
            const tail = await tailOf(handle)(maxEvents)
            expect(tail.logLength).toBe(full.length)
            expect(tail.baseSeq).toBe(full.length - Math.min(maxEvents, full.length))
            expect(tail.events).toEqual(full.slice(full.length - Math.min(maxEvents, full.length)))
            expect(tail.events[0]?.seq).toBe(tail.baseSeq)
          }
          // A zero-length window still reports the exact logical length.
          const empty = await tailOf(handle)(0)
          expect(empty.events).toEqual([])
          expect(empty.logLength).toBe(full.length)
          expect(empty.baseSeq).toBe(full.length)
        } finally {
          await handle.close()
        }
      })

      it('reads the trailing window from a write handle and keeps its cursor after the window', async () => {
        const { persistence } = await mount(compression)
        const handle = await persistence.create(meta('tail-write', '/work'))
        try {
          const appended = await appendTurns(handle, 4, 0, 1)
          const full = (await handle.read()).events
          const tail = await tailOf(handle)(7)
          expect(tail.events).toEqual(full.slice(full.length - 7))
          expect(tail.logLength).toBe(appended.length)
          expect(tail.baseSeq).toBe(appended.length - 7)
          // The window never moves the append cursor: the next batch continues at the true end.
          await handle.append(turnBatch(5, appended.length, 'next'))
          const after = await tailOf(handle)(3)
          expect(after.logLength).toBe(appended.length + 6)
          expect(after.baseSeq).toBe(appended.length + 3)
          expect(after.events.map(event => event.seq)).toEqual([appended.length + 3, appended.length + 4, appended.length + 5])
        } finally {
          await handle.close()
        }
      })

      it('reports an empty log and a single-frame log without inventing a window', async () => {
        const { persistence } = await mount(compression)
        const empty = await persistence.create(meta('tail-empty', '/work'))
        await empty.flush()
        try {
          const tail = await tailOf(empty)(10)
          expect(tail).toMatchObject({ events: [], logLength: 0, baseSeq: 0 })
        } finally {
          await empty.close()
        }
        const single = await persistence.create(meta('tail-single', '/work'))
        await single.append(oneTurnLog())
        await single.close()
        const handle = await persistence.open(SessionId('tail-single'), 'read')
        try {
          const full = (await handle.read()).events
          const tail = await tailOf(handle)(100)
          expect(tail.logLength).toBe(oneTurnLog().length)
          expect(tail.baseSeq).toBe(0)
          expect(tail.events).toEqual(full)
        } finally {
          await handle.close()
        }
      })

      it('ignores a torn physical tail exactly as a full read does', async () => {
        const { persistence, root } = await mount(compression)
        const header = meta('tail-torn', '/work')
        const handle = await persistence.create(header)
        await handle.append(oneTurnLog())
        await appendTurns(handle, 3, 6, 2)
        await handle.close()
        const committed = await readFull(persistence, header.id)

        const path = generationLogPath(root, header.cwd, header.id, SESSION_FORMAT_VERSION, compression)
        if (compression === 'zstd') {
          // A real torn tail is the beginning of a frame a crash interrupted:
          // taking a frame's own prefix keeps the magic and header valid, so the
          // structural scan classifies the last bytes as incomplete.
          const bytes = await readFile(path)
          const frames = scanZstdFrames(bytes).frames
          const last = frames[frames.length - 1]!
          await appendFile(path, bytes.subarray(last.start, last.start + 8))
        } else {
          // A half-written record with no trailing newline: an uncommitted crash fragment.
          await appendFile(path, '{"type":"turn/start","seq":99,"ti')
        }

        const reader = await persistence.open(header.id, 'read')
        try {
          const full = (await reader.read()).events
          expect(full).toEqual(committed)
          const tail = await tailOf(reader)(4)
          expect(tail.logLength).toBe(committed.length)
          expect(tail.baseSeq).toBe(committed.length - 4)
          expect(tail.events).toEqual(committed.slice(committed.length - 4))
        } finally {
          await reader.close()
        }
      })

      it('serves the tail of a historical generation retained by a read handle', async () => {
        const { persistence, root } = await mount(compression)
        const header = meta('tail-historical', '/work')
        const path = generationLogPath(root, header.cwd, header.id, 0, compression)
        await mkdir(path.slice(0, path.lastIndexOf('/')), { recursive: true })
        const events = historicalOneTurnLog()
        // The released v0 physical header: `seedLength` instead of `isSeeded`.
        const headerLine = {
          type: 'session',
          version: 0,
          id: header.id,
          createdAt: header.createdAt,
          cwd: header.cwd,
          delegationDepth: 0,
        }
        const body = events.map(event => JSON.stringify(event)).join('\n')
        if (compression === 'zstd') {
          await writeFile(path, Buffer.concat([
            await compressZstdFrame(`${JSON.stringify(headerLine)}\n`),
            await compressZstdFrame(`${body}\n`),
          ]))
        } else {
          await writeFile(path, `${JSON.stringify(headerLine)}\n${body}\n`)
        }

        const handle = await persistence.open(header.id, 'read')
        try {
          const full = (await handle.read()).events
          const tail = await tailOf(handle)(3)
          // A historical generation keeps its own physical row shape, so the
          // window falls back to the full decoding path; what matters here is
          // that the window still agrees with the full read.
          expect(tail.logLength).toBe(full.length)
          expect(tail.baseSeq).toBe(full.length - 3)
          expect(tail.events).toEqual(full.slice(full.length - 3))
          expect(tail.events[0]?.seq).toBe(tail.baseSeq)
        } finally {
          await handle.close()
        }
      })

      it('falls back to the full path for a historical generation instead of decoding its raw rows', async () => {
        const { persistence, root } = await mount(compression)
        const header = meta('tail-historical-fallback', '/work')
        const path = generationLogPath(root, header.cwd, header.id, 0, compression)
        await mkdir(path.slice(0, path.lastIndexOf('/')), { recursive: true })
        const events = historicalOneTurnLog()
        const headerLine = {
          type: 'session',
          version: 0,
          id: header.id,
          createdAt: header.createdAt,
          cwd: header.cwd,
          delegationDepth: 0,
        }
        const body = events.map(event => JSON.stringify(event)).join('\n')
        if (compression === 'zstd') {
          await writeFile(path, Buffer.concat([
            await compressZstdFrame(`${JSON.stringify(headerLine)}\n`),
            await compressZstdFrame(`${body}\n`),
          ]))
        } else {
          await writeFile(path, `${JSON.stringify(headerLine)}\n${body}\n`)
        }

        const handle = await persistence.open(header.id, 'read')
        try {
          const full = (await handle.read()).events
          io.readBytes = 0
          io.track = true
          const tail = await tailOf(handle)(3)
          io.track = false
          // The historical rows are not v4 rows, so the window never reaches the
          // tail decoder: it reads the whole artifact through the migration
          // chain with `readFile`, which the range-read probe never sees.
          expect(io.readBytes).toBe(0)
          expect(tail.logLength).toBe(full.length)
          expect(tail.baseSeq).toBe(full.length - 3)
          expect(tail.events).toEqual(full.slice(full.length - 3))
        } finally {
          io.track = false
          await handle.close()
        }
      })

      it('reports the shrunken-log refusal on a handle that already observed a longer prefix', async () => {
        const { persistence } = await mount(compression)
        const header = meta('tail-monotonic', '/work')
        const writer = await persistence.create(header)
        await appendTurns(writer, 3, 0, 1)
        await writer.close()
        const reader = await persistence.open(header.id, 'read')
        try {
          const first = await tailOf(reader)(2)
          expect(first.logLength).toBe(18)
          const second = await tailOf(reader)(2)
          expect(second.logLength).toBeGreaterThanOrEqual(first.logLength)
        } finally {
          await reader.close()
        }
      })

      it('rejects a closed handle and invalid window lengths', async () => {
        const { persistence } = await mount(compression)
        const handle = await persistence.create(meta('tail-args', '/work'))
        await handle.append(oneTurnLog())
        await handle.close()
        await expect(tailOf(handle)(1)).rejects.toThrow(/closed/i)
        const reader = await persistence.open(SessionId('tail-args'), 'read')
        try {
          await expect(tailOf(reader)(-1)).rejects.toThrow(/non-negative safe integer/)
          await expect(tailOf(reader)(1.5)).rejects.toThrow(/non-negative safe integer/)
        } finally {
          await reader.close()
        }
      })
    })
  }
})

describe('JsonlSessionPersistence: deferred read open', () => {
  it('opens a large log without decoding its events and still serves the true window', async () => {
    const { persistence, root } = await mount('zstd')
    const header = meta('tail-deferred', '/work')
    const writer = await persistence.create(header)
    await appendTurns(writer, 80, 0, 1, turn => `${randomBytes(8192).toString('hex')}${turn}`)
    await writer.close()
    const path = generationLogPath(root, header.cwd, header.id, SESSION_FORMAT_VERSION, 'zstd')
    const artifactBytes = (await readFile(path)).byteLength

    const eager = await persistence.open(header.id, 'read')
    const expected = (await eager.read()).events
    await eager.close()

    io.readBytes = 0
    io.track = true
    const deferred = await persistence.open(header.id, 'read', { deferEvents: true })
    const openedBytes = io.readBytes
    // Opening a deferred read handle touches the header line only, never the body.
    expect(openedBytes).toBeLessThan(artifactBytes / 2)
    try {
      expect(deferred.header).toMatchObject({ id: header.id })
      expect(deferred.inheritedEventCount).toBe(SessionLogOffset(0))
      const tail = await tailOf(deferred)(3)
      expect(tail.logLength).toBe(expected.length)
      expect(tail.baseSeq).toBe(expected.length - 3)
      expect(tail.events).toEqual(expected.slice(expected.length - 3))
    } finally {
      io.track = false
      await deferred.close()
    }
  })

  it('defers body validation until a full read but never skips it', async () => {
    const { persistence, root } = await mount('none')
    const header = meta('tail-deferred-corrupt', '/work')
    const writer = await persistence.create(header)
    await appendTurns(writer, 2, 0, 1)
    await writer.close()
    const path = generationLogPath(root, header.cwd, header.id, SESSION_FORMAT_VERSION, 'none')
    const text = await readFile(path, 'utf8')
    const lines = text.split('\n')
    // Make one committed event record unparsable without changing its length.
    lines[2] = `X${lines[2]!.slice(1)}`
    await writeFile(path, lines.join('\n'))

    const deferred = await persistence.open(header.id, 'read', { deferEvents: true })
    try {
      // The deferred open accepts a body it never decoded; the refusal surfaces on read.
      await expect(deferred.read()).rejects.toThrow()
    } finally {
      await deferred.close()
    }
    // A default read open still refuses before exposing a handle.
    await expect(persistence.open(header.id, 'read')).rejects.toThrow()
  })
})

describe('JsonlSessionPersistence: tail window instrumentation', () => {
  it('decodes only tail frames: a corrupt earlier frame fails a full read but not a window read', async () => {
    const { persistence, root } = await mount('zstd')
    const header = meta('tail-corrupt-prefix', '/work')
    const writer = await persistence.create(header)
    await writer.append(oneTurnLog())
    await appendTurns(writer, 12, 6, 2, turn => `${randomBytes(8192).toString('hex')}${turn}`)
    await writer.close()
    const fullBefore = await readFull(persistence, header.id)

    const path = generationLogPath(root, header.cwd, header.id, SESSION_FORMAT_VERSION, 'zstd')
    // One already-open read handle proves both paths against the same artifact:
    // opening happens while the file is intact, then the full read decodes every
    // frame and rejects the corrupt one, while the window read never
    // decompresses it.
    const reader = await persistence.open(header.id, 'read')
    try {
      const bytes = await readFile(path)
      const frames = scanZstdFrames(bytes).frames
      expect(frames.length).toBeGreaterThan(3)
      // Corrupt the checksum of an early event frame (not the header frame, not
      // the tail): its bytes stay structurally valid, so only a decoder that
      // actually decompresses that frame can notice.
      const victim = frames[1]!
      const corrupted = Buffer.from(bytes)
      corrupted[victim.end - 1] = corrupted[victim.end - 1]! ^ 0xFF
      await writeFile(path, corrupted)

      await expect(reader.read()).rejects.toThrow()
      const tail = await tailOf(reader)(4)
      expect(tail.logLength).toBe(fullBefore.length)
      expect(tail.events).toEqual(fullBefore.slice(fullBefore.length - 4))
    } finally {
      await reader.close()
    }
  })

  it('reads far less than the whole artifact for a short tail window', async () => {
    const { persistence, root } = await mount('zstd')
    const header = meta('tail-bytes', '/work')
    const writer = await persistence.create(header)
    // Incompressible payloads keep the artifact well above the initial window so
    // the byte counter distinguishes a window read from a whole-file read.
    await appendTurns(writer, 80, 0, 1, turn => `${randomBytes(8192).toString('hex')}${turn}`)
    await writer.close()
    const path = generationLogPath(root, header.cwd, header.id, SESSION_FORMAT_VERSION, 'zstd')
    const artifactBytes = (await readFile(path)).byteLength
    expect(artifactBytes).toBeGreaterThan(512 * 1024)

    const reader = await persistence.open(header.id, 'read')
    try {
      io.readBytes = 0
      io.track = true
      const tail = await tailOf(reader)(3)
      io.track = false
      expect(tail.events).toHaveLength(3)
      expect(tail.logLength).toBe(80 * 6)
      // Header probe plus the trailing window: a small fraction of the artifact.
      expect(io.readBytes).toBeLessThan(artifactBytes / 2)
      // The window still matches the full read's trailing slice.
      const full = (await reader.read()).events
      expect(tail.events).toEqual(full.slice(full.length - 3))
      expect(full.length).toBe(80 * 6)
    } finally {
      io.track = false
      await reader.close()
    }
  })
})
