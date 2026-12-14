/**
 * Tail-window decoding for the JSONL session backend: locate the trailing
 * physical frames (Zstandard) or rows (plaintext) of one stored artifact and
 * decode only those into current logical events. The caller supplies the last
 * bytes of the artifact, so a window read never materializes the whole log.
 * @module dsh-session-persistence-jsonl/tail-window
 */

import { decodeSeqRanges, KNOWN_SESSION_EVENT_TYPES } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { assertV4RowAdmission } from '@deepseek-ai/dsh-session-format-v3-to-v4'
import {
  decompressZstdFrame,
  decompressZstdPrefix,
  scanZstdFrames,
  type ZstdFrameRange,
} from './zstd.ts'

/** Little-endian Zstandard frame magic bytes; see `scanZstdFrames`. */
const ZSTD_MAGIC = Buffer.from([0x28, 0xB5, 0x2F, 0xFD])

/**
 * Structural frame-start candidates inspected per window before the caller
 * widens it. Internal scheduling policy, not deployment configuration: a real
 * frame boundary precedes the first valid candidate, and a false magic in
 * compressed bytes is a >= 2^-32 event per offset.
 */
const TAIL_FRAME_CANDIDATE_LIMIT = 16

/** Initial trailing byte window tried before doubling; internal scheduling policy. */
export const TAIL_WINDOW_INITIAL_BYTES = 64 * 1024

/** One decoded trailing window in logical log coordinates. */
export interface DecodedTailWindow {
  /** Trailing events in seq order; `events[i].seq === baseSeq + i`. */
  readonly events: SessionEvent[]
  /** Logical seq of the first window event. */
  readonly baseSeq: number
  /** Whether the decoded window starts at the artifact's first byte, so no earlier event exists. */
  readonly wholeLog: boolean
}

/**
 * Decode one JSONL event row that the window reader met as a complete record.
 * Applies the same physical admission a full scan applies, then restores the
 * range-encoded `sourceEventSeqs` the current encoder writes.
 * @param line - one complete JSONL record without its trailing newline.
 * @returns the current logical event carried by that record.
 */
export function decodeTailRow(line: Buffer): SessionEvent {
  let decoded: unknown
  try {
    decoded = JSON.parse(line.toString('utf8'))
  } catch (error) {
    throw new Error('corrupt session log: trailing window contains an unparsable event record', { cause: error })
  }
  assertV4RowAdmission(decoded, KNOWN_SESSION_EVENT_TYPES)
  if (typeof decoded === 'object' && decoded !== null && !Array.isArray(decoded)) {
    const record = decoded as Record<string, unknown>
    const sources = record['sourceEventSeqs']
    if (sources !== undefined) {
      const seq = record['seq']
      return {
        ...record,
        sourceEventSeqs: decodeSeqRanges(sources, typeof seq === 'number' ? seq : Number.MAX_SAFE_INTEGER),
      } as SessionEvent
    }
  }
  return decoded as SessionEvent
}

/**
 * Split plaintext that MUST end on a record boundary into complete JSONL records.
 * @param plaintext - decompressed frame plaintext, or a complete prefix of it.
 * @returns one buffer per complete record, without newlines.
 * @throws {Error} when the plaintext ends inside a record.
 */
export function splitCompleteRecords(plaintext: Buffer): Buffer[] {
  const records: Buffer[] = []
  let start = 0
  for (let newline = plaintext.indexOf(0x0A); newline !== -1; newline = plaintext.indexOf(0x0A, start)) {
    records.push(plaintext.subarray(start, newline))
    start = newline + 1
  }
  if (start !== plaintext.length) {
    throw new Error('corrupt session log: a complete frame contains a torn JSONL record')
  }
  return records
}

/**
 * Split the recoverable prefix of a torn frame into complete JSONL records,
 * dropping the trailing partial record a crash left behind.
 * @param plaintext - plaintext recovered from an incomplete frame.
 * @returns one buffer per complete record, without newlines.
 */
export function splitRecoverableRecords(plaintext: Buffer): Buffer[] {
  const lastNewline = plaintext.lastIndexOf(0x0A)
  if (lastNewline === -1) return []
  return splitCompleteRecords(plaintext.subarray(0, lastNewline + 1))
}

/**
 * Validate that the window is a dense seq run and report its coordinates.
 * @param events - decoded window events in log order.
 * @param wholeLog - whether the window starts at the artifact's first byte.
 * @returns the window's first logical seq.
 * @throws {Error} when the window is not dense or does not start the log.
 */
export function windowBaseSeq(events: readonly SessionEvent[], wholeLog: boolean): number {
  const first = events[0]
  if (first === undefined) return 0
  const baseSeq = first.seq
  for (const [index, event] of events.entries()) {
    if (event.seq !== baseSeq + index) {
      throw new Error(`corrupt session log: trailing window is not dense at seq ${event.seq} (expected ${baseSeq + index})`)
    }
  }
  if (wholeLog && baseSeq !== 0) {
    throw new Error(`corrupt session log: the log's first event is not seq 0 (got ${baseSeq})`)
  }
  return baseSeq
}

/**
 * Trim decoded events to the requested trailing window.
 * @param events - decoded events in log order.
 * @param maxEvents - maximum window length.
 * @returns the last `min(events.length, maxEvents)` events.
 */
export function trimTailWindow(events: readonly SessionEvent[], maxEvents: number): SessionEvent[] {
  return events.length > maxEvents ? events.slice(events.length - maxEvents) : [...events]
}

/** One structurally scanned tail chain inside a supplied trailing buffer. */
interface TailFrameChain {
  /** Complete frames in buffer order, at their buffer offsets. */
  readonly frames: readonly ZstdFrameRange[]
  /** Buffer offset of an incomplete final frame, when EOF interrupts one. */
  readonly tornStart: number | undefined
  /** Buffer offset of the chain's first frame. */
  readonly startOffset: number
}

/** Scan one candidate frame start, rejecting a structural scan that does not run to the buffer end. */
function scanTailChain(buffer: Buffer, startOffset: number): TailFrameChain | undefined {
  let scan: ReturnType<typeof scanZstdFrames>
  try {
    scan = scanZstdFrames(buffer.subarray(startOffset))
  } catch {
    return undefined
  }
  if (scan.frames.length === 0 && scan.tornStart === undefined) return undefined
  return {
    frames: scan.frames.map(frame => ({ start: startOffset + frame.start, end: startOffset + frame.end })),
    tornStart: scan.tornStart === undefined ? undefined : startOffset + scan.tornStart,
    startOffset,
  }
}

/** Decode one complete event frame into its records. */
async function decodeEventFrame(frame: ZstdFrameRange, buffer: Buffer): Promise<SessionEvent[]> {
  const plaintext = await decompressZstdFrame(buffer.subarray(frame.start, frame.end))
  return splitCompleteRecords(plaintext).map(decodeTailRow)
}

/** Decode the recoverable records of an incomplete final frame. */
async function decodeTornFrame(buffer: Buffer, tornStart: number): Promise<SessionEvent[]> {
  let plaintext: Buffer
  try {
    plaintext = await decompressZstdPrefix(buffer.subarray(tornStart))
  } catch {
    // An incomplete final frame may end before the decoder emits any plaintext.
    return []
  }
  return splitRecoverableRecords(plaintext).map(decodeTailRow)
}

/**
 * Decode the trailing window of a Zstandard artifact from one trailing buffer.
 *
 * Each candidate frame boundary inside the buffer is scanned structurally, then
 * its frames are decompressed from the tail backwards until the window covers
 * `maxEvents`, so frames before the window stay compressed and unparsed. A
 * candidate is accepted only if the whole chain to EOF decompresses, passes its
 * frame checksums, yields complete JSONL records, and carries a dense seq run —
 * a false magic inside compressed bytes cannot satisfy all of them.
 * @param buffer - the artifact's last bytes; the buffer end must be file EOF.
 * @param maxEvents - maximum window length.
 * @param signal - optional cancellation between frames.
 * @returns the decoded window, or `undefined` when this buffer cannot yield one
 *   and the caller must widen it (or fall back to a full read).
 */
export async function decodeZstdTailWindow(
  buffer: Buffer,
  maxEvents: number,
  signal?: AbortSignal,
): Promise<DecodedTailWindow | undefined> {
  let candidates = 0
  let startOffset = buffer.indexOf(ZSTD_MAGIC)
  while (startOffset !== -1) {
    candidates += 1
    if (candidates > TAIL_FRAME_CANDIDATE_LIMIT) return undefined
    signal?.throwIfAborted()
    const chain = scanTailChain(buffer, startOffset)
    if (chain !== undefined) {
      const decoded = await decodeTailChain(buffer, chain, maxEvents, signal)
      if (decoded !== undefined) return decoded
    }
    startOffset = buffer.indexOf(ZSTD_MAGIC, startOffset + 1)
  }
  return undefined
}

/** Decode one candidate chain from its tail backwards until the window covers the budget. */
async function decodeTailChain(
  buffer: Buffer,
  chain: TailFrameChain,
  maxEvents: number,
  signal?: AbortSignal,
): Promise<DecodedTailWindow | undefined> {
  // A chain starting at byte 0 begins with the artifact's header frame, which
  // carries no event records.
  const firstEventFrame = chain.startOffset === 0 ? 1 : 0
  if (chain.startOffset === 0 && chain.frames.length === 0) return undefined
  const wholeLog = chain.startOffset === 0
  let events: SessionEvent[] = []
  try {
    if (chain.tornStart !== undefined) {
      signal?.throwIfAborted()
      events = await decodeTornFrame(buffer, chain.tornStart)
    }
    if (events.length < maxEvents) {
      for (let index = chain.frames.length - 1; index >= firstEventFrame; index -= 1) {
        signal?.throwIfAborted()
        const frameEvents = await decodeEventFrame(chain.frames[index] as ZstdFrameRange, buffer)
        events = frameEvents.concat(events)
        if (events.length >= maxEvents) break
      }
    }
    if (events.length === 0 && !wholeLog) return undefined
    // Density and the whole-log origin are properties of the decoded tail, not
    // of the trimmed window: trimming moves the window's first seq forward.
    const firstSeq = windowBaseSeq(events, wholeLog)
    const window = trimTailWindow(events, maxEvents)
    return { events: window, baseSeq: firstSeq + (events.length - window.length), wholeLog }
  } catch (error: unknown) {
    /* v8 ignore next -- cancellation is not a data failure and must surface */
    if (signal?.aborted) throw signal.reason
    void error
    return undefined
  }
}

/** Drop the leading partial record of a window that starts mid-file. */
function dropLeadingPartialRecord(buffer: Buffer): Buffer | undefined {
  const firstNewline = buffer.indexOf(0x0A)
  if (firstNewline === -1) return undefined
  return buffer.subarray(firstNewline + 1)
}

/**
 * Decode the trailing window of a plaintext artifact from one trailing buffer.
 *
 * Plaintext records cannot contain a raw newline (`JSON.stringify` escapes it),
 * so the window starts at the first complete record after the buffered byte
 * `startOffset` and the leading partial record is discarded. A trailing record
 * without its newline is the same torn tail a full scan discards.
 * @param buffer - the artifact's last bytes; the buffer end must be file EOF.
 * @param startOffset - absolute file offset of `buffer`'s first byte.
 * @param maxEvents - maximum window length.
 * @returns the decoded window, or `undefined` when this buffer cannot yield one
 *   and the caller must widen it (or fall back to a full read).
 */
export function decodePlainTailWindow(
  buffer: Buffer,
  startOffset: number,
  maxEvents: number,
): DecodedTailWindow | undefined {
  const body = startOffset === 0
    // The first record is the artifact header, which carries no event.
    ? (() => {
      const firstNewline = buffer.indexOf(0x0A)
      return firstNewline === -1 ? undefined : buffer.subarray(firstNewline + 1)
    })()
    : dropLeadingPartialRecord(buffer)
  if (body === undefined) return undefined
  const lastNewline = body.lastIndexOf(0x0A)
  const completeBytes = lastNewline === -1 ? Buffer.alloc(0) : body.subarray(0, lastNewline + 1)
  let events: SessionEvent[]
  try {
    events = splitCompleteRecords(completeBytes).map(decodeTailRow)
  } catch {
    return undefined
  }
  if (events.length === 0 && startOffset !== 0) return undefined
  try {
    // Density and the whole-log origin are properties of the decoded tail, not
    // of the trimmed window: trimming moves the window's first seq forward.
    const firstSeq = windowBaseSeq(events, startOffset === 0)
    const window = trimTailWindow(events, maxEvents)
    return { events: window, baseSeq: firstSeq + (events.length - window.length), wholeLog: startOffset === 0 }
  } catch {
    return undefined
  }
}
