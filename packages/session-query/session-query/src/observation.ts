/** Shared live/prepared observations for Session page and lifecycle consumers. */

import type { Context } from '@deepseek-ai/cordis'
import { SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent, SessionHeader, SessionId , SessionLogOffset as SessionLogOffsetType , SessionSeqCursor } from '@deepseek-ai/dsh-session'
import { SESSION_DATA_CORRUPT } from '@deepseek-ai/dsh-session-data'
import type {
  ReadonlySessionData,
  SessionStateEntry,
  SessionStateKeySelection,
  SessionStateSnapshot,
  SessionStoredStateRows,
} from '@deepseek-ai/dsh-session-data'
import type SessionPersistence from '@deepseek-ai/dsh-session-persistence'
import type {
  SessionHandle,
  SessionHandleTailReadResult,
  SessionPersistenceRevision,
  SessionPersistenceSnapshot,
} from '@deepseek-ai/dsh-session-persistence'
import type { ProjectionSnapshot } from '@deepseek-ai/dsh-session-projection'
import { SESSION_QUERY_DEFAULT_PREPARED_SESSION_CACHE_SIZE, SessionQueryError } from './config.ts'

/** Default trailing-event budget a windowed cold observation reads instead of decoding the complete log. */
const SESSION_QUERY_DEFAULT_WINDOW_EVENTS = 500

/** One exact immutable Session cut retained for the caller's read lifetime. */
export interface SessionObservation extends Disposable {
  /**
   * Whether the cut came from an attached Session, a retained preparation, or
   * a trailing window of the stored log.
   */
  readonly source: 'live' | 'prepared' | 'window'
  /** Immutable Session identity metadata. */
  readonly header: SessionHeader
  /** Exact fork-inherited event count paired with {@link header}. */
  readonly inheritedEventCount: SessionLogOffsetType
  /**
   * Cold observations only: how many of {@link events} are stored, before the
   * interrupted-turn repairs the read appended in memory. A live or windowed
   * observation omits it; a window's events are all stored but start mid-log,
   * so the count could not describe a durable log prefix.
   */
  readonly persistedEventCount?: SessionLogOffsetType
  /**
   * Immutable contiguous events at {@link cursor}. A live observation
   * materializes this array on first read, so a consumer that reads only the
   * header, cursor, or projections never copies the log. A windowed
   * observation's events start at `events[0].seq` above 0, so index into it by
   * `seq - events[0].seq`, never by `seq`.
   * @deprecated Existing logic may remain unmigrated for now, but new calls are prohibited.
   * Compute Session-derived data through its owning Projection state or read event payloads explicitly with `readEvents()`.
   * See the [Agent Note](../../../../.agents/notes/implemented/architecture/2026-09-09-deprecate-synchronous-session-event-reads.md).
   */
  readonly events: readonly SessionEvent[]
  /** Last observed event seq, or -1 for an empty log. */
  readonly cursor: SessionSeqCursor
  /** Durable source revision for a cold prepared observation. */
  readonly revision?: SessionPersistenceRevision
  /** Exact projection baseline at {@link cursor}, when the registry is mounted. */
  readonly projections?: ProjectionSnapshot
  /**
   * Read-only data under this observation: a live Session's view, or the data a
   * cold read opened. A windowed observation exposes a view narrowed to its
   * window: state reads answer the restored cut, and event reads below the
   * window base reject instead of returning a truncated log.
   */
  readonly data: ReadonlySessionData
  /**
   * Retain the same immutable cut for another Host owner.
   * @returns an independently disposable lease over this observation.
   */
  retain(): SessionObservation
}

/** Projection work and cancellation requested for one exact observation. */
export interface SessionObservationOptions {
  /** Optional cancellation while resolving a cold source. */
  readonly signal?: AbortSignal
  /** Whether to compute every projection or leave projection state untouched. */
  readonly projectionMode?: 'all' | 'none'
  /**
   * Read the stored log's trailing window instead of decoding it completely.
   *
   * The window always ends at the stored log's last event and covers at least
   * the caller's `floor`; a projection read additionally widens it to reach the
   * projection cache's restore floor. A Session whose checkpoint is missing or
   * incomplete still reads as a window only when every live persisted unit
   * restores exactly from its row; any configuration that cannot be served
   * exactly — a historical generation, a seeded fork cut, a backend without
   * `readTail`, no projection registry or cache, a checkpoint a unit cannot
   * restore from, a tail that needs synthetic closers — falls back to the
   * complete-log path, so the observation is identical either way. A caller
   * whose required keys the window could not prove also falls back, so a
   * required value is never reported as absent. Omit to read the complete log.
   */
  readonly window?: {
    /** Lowest seq the observation must cover; the window widens to reach it. */
    readonly floor?: SessionLogOffsetType
    /**
     * Projection keys this caller cannot do without.
     *
     * A window publishes only the keys its restored states hold, and an
     * unpublished key may still carry a prefix transition the window never
     * saw. A required key that stays unpublished therefore cannot be answered
     * for, so the read returns the complete-log path instead of serving a
     * caller that would have to treat a missing key as absent state.
     */
    readonly requiredKeys?: readonly string[]
  }
}

/**
 * One reusable cold observation: read-only data opened over the exact
 * balanced log, valid while the producing persistence instance still reports
 * the same revision.
 */
interface PreparedEntry {
  readonly persistedEventCount: SessionLogOffsetType
  /** Stable service identity whose `stat` produced this revision; proxy references are not instance identities. */
  readonly persistenceIdentity: symbol
  /** Durable revision observed by `stat` immediately before the log read. */
  readonly revision: SessionPersistenceRevision
  /** Read-only data opened from the stored log; projection state for this entry is keyed by it. */
  readonly data: ReadonlySessionData
  /** Immutable balanced log (stored events plus in-memory interrupted-turn closers). */
  readonly events: readonly SessionEvent[]
  /** Active observation leases; a pinned entry (`refs > 0`) is never evicted. */
  refs: number
}

/**
 * Builds point observations without a corpus listing preflight.
 *
 * Cold reads are cached per session id, keyed by the persistence instance and
 * the `stat` revision observed before the log read: an unchanged revision
 * reuses the opened data without re-reading the log. The cache is bounded
 * (least-recently-used unpinned entries are evicted past the capacity), and
 * entries pinned by active leases survive eviction and replacement — a lease's
 * cut stays valid for the lease lifetime even after a newer revision lands.
 */
export class SessionObservationReader {
  private readonly cache = new Map<SessionId, PreparedEntry>()

  /**
   * @param ctx - context carrying Session and optional persistence/projection services.
   * @param cacheCapacity - maximum unpinned cold observations retained for reuse.
   */
  constructor(
    private readonly ctx: Context,
    private readonly cacheCapacity: number = SESSION_QUERY_DEFAULT_PREPARED_SESSION_CACHE_SIZE,
    private readonly windowEvents: number = SESSION_QUERY_DEFAULT_WINDOW_EVENTS,
  ) {}

  /**
   * Observe one live-preferred Session and retain a cold preparation until disposal.
   * @param sessionId - logical Session identity.
   * @param options - cancellation and all-or-none projection computation for this read.
   * @returns one exact immutable observation.
   * @throws {@link SessionQueryError} with code `SESSION_QUERY_CORRUPT_SESSION` when live or prepared projection computation fails.
   */
  async read(
    sessionId: SessionId,
    options: SessionObservationOptions = {},
  ): Promise<SessionObservation> {
    if (options.window !== undefined) {
      const windowed = await this.readWindow(sessionId, options)
      if (windowed !== undefined) return windowed
    }
    return await this.readComplete(sessionId, options)
  }

  /** Observe one complete live-preferred or stored Session cut. */
  private async readComplete(
    sessionId: SessionId,
    options: SessionObservationOptions,
  ): Promise<SessionObservation> {
    const { signal, projectionMode = 'all' } = options
    for (;;) {
      throwIfObservationAborted(signal)
      const live = this.ctx.sessions.get(sessionId)
      if (live !== undefined) return this.live(live, projectionMode)
      const persistence = this.ctx.get('sessionPersistence')
      if (persistence === undefined) throw notFound(sessionId)

      const snapshot = await this.statSource(persistence, sessionId, signal)
      const attachedDuringStat = this.ctx.sessions.get(sessionId)
      if (attachedDuringStat !== undefined) {
        return this.live(attachedDuringStat, projectionMode)
      }
      let entry = this.cachedEntry(persistence.identity, sessionId, snapshot.revision)
      if (entry === undefined) {
        let data: ReadonlySessionData
        try {
          data = await this.loadSource(sessionId, signal)
        } catch (error: unknown) {
          if (!hasCode(error, SESSION_DATA_CORRUPT)) throw error
          // A live owner that attached meanwhile is the fresher source, so
          // retry the live path. Otherwise the stored log failed restore validation.
          if (this.ctx.sessions.get(sessionId) !== undefined) continue
          throw new SessionQueryError(
            `stored session "${sessionId}" is corrupt: ${error.message}`,
            'SESSION_QUERY_CORRUPT_SESSION',
            { cause: error.cause },
          )
        }
        throwIfObservationAborted(signal)
        const attached = this.ctx.sessions.get(sessionId)
        if (attached !== undefined) return this.live(attached, projectionMode)
        entry = {
          persistedEventCount: data.persistedEventCount ?? data.seq,
          persistenceIdentity: persistence.identity,
          revision: snapshot.revision,
          data,
          // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
          events: data.snapshotEvents(),
          refs: 0,
        }
        this.store(sessionId, entry)
      }

      let projections: ProjectionSnapshot | undefined
      try {
        projections = projectionMode === 'none' ? undefined : this.preparedProjections(entry)
        // A unit stopped by a failed transition fails the read as its own fold did.
        if (projections !== undefined && 'error' in projections) throw projections.error
      } catch (error: unknown) {
        throw new SessionQueryError(
          `failed to project session "${sessionId}": ${errorMessage(error)}`,
          'SESSION_QUERY_CORRUPT_SESSION',
          { cause: error },
        )
      }
      return this.preparedLease(sessionId, entry, projections)
    }
  }

  /**
   * Observe the stored log's trailing window without decoding the complete log.
   *
   * The cut is exact because the complete path is: a `deferEvents` read open
   * yields the same header and fork cut, `readTail` yields the same trailing
   * events with the log's true length and window base, and the projection cache
   * supplies the identity-matched rows `sessionData.restoreWindowFromCheckpoint`
   * folds that window from. Every condition this path cannot satisfy exactly
   * returns `undefined`, so the caller reads the complete log and its results
   * and refusals stay authoritative.
   * @param sessionId - logical Session identity.
   * @param options - cancellation, projection selection, and the required window floor.
   * @returns the windowed observation, or `undefined` when the complete log must be read.
   */
  private async readWindow(
    sessionId: SessionId,
    options: SessionObservationOptions,
  ): Promise<SessionObservation | undefined> {
    const { signal, projectionMode = 'all' } = options
    throwIfObservationAborted(signal)
    const live = this.ctx.sessions.get(sessionId)
    if (live !== undefined) return this.live(live, projectionMode)
    const persistence = this.ctx.get('sessionPersistence')
    if (persistence === undefined) throw notFound(sessionId)
    const snapshot = await this.statSource(persistence, sessionId, signal)
    // A historical generation and a seeded fork cut both need decoded state the
    // window never reads; the complete path owns their migration and identity.
    if (snapshot.formatStatus === 'migration-required' || snapshot.header.isSeeded) return undefined
    const registry = projectionMode === 'none' ? undefined : this.ctx.get('sessionProjections')
    const sessionData = registry === undefined ? undefined : this.ctx.get('sessionData')
    // A cold projection fold must start from identity-matched rows; without the
    // state map there is no exact fold over a window that never contains the
    // first event each accumulating unit needs.
    if (registry !== undefined && sessionData === undefined) return undefined
    let checkpoint: SessionStoredStateRows = {}
    let restoreFloor: SessionLogOffsetType | undefined
    if (sessionData !== undefined) {
      // The zero-I/O read decodes exactly the lifecycle-matched rows the fold
      // needs; re-encoding them as rows keeps `restoreWindowFromCheckpoint` the
      // single fold entry point instead of adding a second one here. A record
      // from an older Session format is not accepted: its states were folded
      // under different event semantics, and the window never re-reads the
      // prefix that would reconcile them.
      checkpoint = decodedCheckpointRows(sessionData.getStatesFromCache(snapshot.header))
      restoreFloor = sessionData.windowRestoreFloor(checkpoint)
      // `undefined` means no live unit has a persisted form (nothing to restore),
      // and `0` means at least one unit has no usable row the stored log extends
      // past, so that unit would refold from `init` over a log it never saw.
      if (restoreFloor === undefined || restoreFloor === 0) return undefined
    }
    const openOptions = signal === undefined ? { deferEvents: true } : { deferEvents: true, signal }
    let handle
    try {
      handle = await persistence.open(sessionId, 'read', openOptions)
    } catch (error: unknown) {
      throwIfObservationAborted(signal)
      throw mapPersistenceFailure(sessionId, error)
    }
    try {
      if (handle.header.id !== sessionId || handle.inheritedEventCount !== 0) return undefined
      const readTail = handle.readTail?.bind(handle)
      if (readTail === undefined) return undefined
      let tail = await this.readTailWindow(readTail, this.windowEvents, signal)
      if (tail === undefined) return undefined
      const requested = options.window?.floor
      let required = tail.baseSeq
      if (requested !== undefined && requested < required) {
        required = SessionLogOffset(Math.max(0, requested - this.windowEvents))
      }
      if (restoreFloor !== undefined && restoreFloor < required) required = restoreFloor
      if (required < tail.baseSeq) {
        const needed = tail.logLength - required
        if (needed > tail.events.length) {
          // Past half the log the complete read is both cheaper and cacheable.
          if (needed * 2 > tail.logLength) return undefined
          const widened = await this.readTailWindow(readTail, needed, signal)
          if (widened === undefined || widened.logLength !== tail.logLength || widened.baseSeq > required) {
            return undefined
          }
          tail = widened
        }
      }
      // A tail that would need synthetic closers is balanced by the complete
      // path from the whole log; a window cannot reconstruct them exactly.
      if (!windowedTailIsBalanced(tail.events, tail.baseSeq)) return undefined
      // A live owner that attached during the read is the fresher source; the
      // complete path retries it instead of serving a cut older than it.
      if (this.ctx.sessions.get(sessionId) !== undefined) return undefined
      let states: SessionStateSnapshot | undefined
      if (sessionData !== undefined) {
        try {
          states = sessionData.restoreWindowFromCheckpoint(
            checkpoint,
            tail.events,
            tail.baseSeq,
            handle.header,
            handle.inheritedEventCount,
          ).states
        } catch {
          // A row the State Map cannot use (missing, version-mismatched,
          // schema-rejected, or beyond the window) is not an observation
          // failure: the complete path re-reads the log and owns its refusal.
          return undefined
        }
      }
      const cursor = tail.logLength === 0 ? -1 : SessionSeq(tail.logLength - 1)
      // The observation must carry `data`; this window view answers that field
      // and doubles as the state source `getProjections` views.
      const data = new WindowSessionData({
        header: handle.header,
        inheritedEventCount: handle.inheritedEventCount,
        logLength: tail.logLength,
        baseSeq: tail.baseSeq,
        events: tail.events,
        ...states === undefined ? {} : { states },
      })
      let projections: ProjectionSnapshot | undefined
      if (registry !== undefined) {
        projections = registry.getProjections(data)
        // A unit stopped by a failed transition would fail the complete read
        // the same way; the complete path owns that refusal.
        if (projections.error !== undefined) return undefined
      }
      const requiredKeys = options.window?.requiredKeys
      if (requiredKeys !== undefined && requiredKeys.length > 0) {
        // Without a projection read the window carries no values at all, so the
        // complete path must serve (and report) whatever the caller requires.
        if (projections === undefined) return undefined
        for (const key of requiredKeys) {
          // An unpublished key may still carry a prefix transition the window
          // never saw, so the window cannot answer for it.
          if (!(key in projections.values)) return undefined
        }
      }
      return this.windowLease({
        header: handle.header,
        inheritedEventCount: handle.inheritedEventCount,
        events: tail.events,
        cursor,
        data,
        ...projections === undefined ? {} : { projections },
      })
    } finally {
      try {
        await handle.close()
      } catch {
        // The window is already fully read; a close failure cannot change it.
      }
    }
  }

  /** Read one trailing window, treating a backend refusal as "read the complete log instead". */
  private async readTailWindow(
    readTail: NonNullable<SessionHandle['readTail']>,
    maxEvents: number,
    signal: AbortSignal | undefined,
  ): Promise<SessionHandleTailReadResult | undefined> {
    try {
      return await readTail(maxEvents, signal === undefined ? undefined : { signal })
    } catch {
      throwIfObservationAborted(signal)
      // A window the backend cannot establish is not an observation failure:
      // the complete path re-reads the log and owns whatever refusal it makes.
      return undefined
    }
  }

  /** Build one disposable lease over an exact trailing window. */
  private windowLease(cut: {
    readonly header: SessionHeader
    readonly inheritedEventCount: SessionLogOffsetType
    readonly events: readonly SessionEvent[]
    readonly cursor: SessionSeqCursor
    readonly data: ReadonlySessionData
    readonly projections?: ProjectionSnapshot
  }): SessionObservation {
    const lease = (): SessionObservation => {
      let disposed = false
      return {
        source: 'window',
        header: cut.header,
        inheritedEventCount: cut.inheritedEventCount,
        // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
        events: cut.events,
        cursor: cut.cursor,
        ...cut.projections === undefined ? {} : { projections: cut.projections },
        data: cut.data,
        retain: () => {
          if (disposed) throw new Error(`session observation "${cut.header.id}" is disposed`)
          return lease()
        },
        [Symbol.dispose]: () => { disposed = true },
      }
    }
    return lease()
  }

  /** Observe the stored snapshot, mapping absence and backend failures to the query taxonomy. */
  private async statSource(
    persistence: SessionPersistence,
    sessionId: SessionId,
    signal: AbortSignal | undefined,
  ): Promise<SessionPersistenceSnapshot> {
    let snapshot: SessionPersistenceSnapshot | undefined
    try {
      snapshot = await persistence.stat(sessionId, signal === undefined ? undefined : { signal })
    } catch (error: unknown) {
      throwIfObservationAborted(signal)
      throw mapPersistenceFailure(sessionId, error)
    }
    throwIfObservationAborted(signal)
    if (snapshot === undefined) throw notFound(sessionId)
    if (snapshot.header.id !== sessionId) {
      throw new SessionQueryError(
        `session persistence returned "${snapshot.header.id}" for "${sessionId}"`,
        'SESSION_QUERY_SOURCE_CONFLICT',
      )
    }
    return snapshot
  }

  /** Open the complete balanced cold log for reading, mapping backend failures to the query taxonomy; validation failures pass through. */
  private async loadSource(
    sessionId: SessionId,
    signal: AbortSignal | undefined,
  ): Promise<ReadonlySessionData> {
    const service = this.ctx.get('sessionData')
    if (service === undefined) {
      throw new SessionQueryError(
        `failed to observe session "${sessionId}": no SessionData provider is mounted`,
        'SESSION_QUERY_PERSISTENCE_FAILED',
      )
    }
    try {
      return await service.open(sessionId, { mode: 'read', ...signal === undefined ? {} : { signal } })
    } catch (error: unknown) {
      throwIfObservationAborted(signal)
      throw hasCode(error, SESSION_DATA_CORRUPT) ? error : mapPersistenceFailure(sessionId, error)
    }
  }

  /** Return a still-valid cached entry and mark it most recently used. */
  private cachedEntry(
    persistenceIdentity: symbol,
    sessionId: SessionId,
    revision: SessionPersistenceRevision,
  ): PreparedEntry | undefined {
    const cached = this.cache.get(sessionId)
    if (cached === undefined || cached.persistenceIdentity !== persistenceIdentity || cached.revision !== revision) {
      return undefined
    }
    this.cache.delete(sessionId)
    this.cache.set(sessionId, cached)
    return cached
  }

  /** Insert or replace the entry for one id, then evict past the capacity. */
  private store(sessionId: SessionId, entry: PreparedEntry): void {
    // Replacing a stale revision only drops the map's reference; live leases
    // keep the old entry alive through their own references.
    this.cache.delete(sessionId)
    this.cache.set(sessionId, entry)
    this.evictPastCapacity(entry)
  }

  /**
   * Evict oldest unpinned entries until the cache fits its capacity again.
   * Runs on store and whenever a lease release unpins an entry, so leases
   * that pinned every candidate cannot leave the cache over budget for good.
   * @param keep - the entry being stored, about to be leased; never evicted.
   */
  private evictPastCapacity(keep?: PreparedEntry): void {
    if (this.cache.size <= this.cacheCapacity) return
    for (const [id, candidate] of this.cache) {
      if (candidate === keep || candidate.refs > 0) continue
      this.cache.delete(id)
      if (this.cache.size <= this.cacheCapacity) return
    }
  }

  /** Build one disposable lease over a cached entry, pinning it until every lease releases. */
  private preparedLease(
    sessionId: SessionId,
    entry: PreparedEntry,
    projections: ProjectionSnapshot | undefined,
  ): SessionObservation {
    entry.refs += 1
    const lease = (): SessionObservation => {
      let disposed = false
      return {
        source: 'prepared',
        header: entry.data.header,
        inheritedEventCount: entry.data.inheritedEventCount,
        persistedEventCount: entry.persistedEventCount,
        // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
        events: entry.events,
        cursor: entry.events.at(-1)?.seq ?? -1,
        revision: entry.revision,
        ...projections === undefined ? {} : { projections },
        data: entry.data,
        retain: () => {
          if (disposed) throw new Error(`session observation "${sessionId}" is disposed`)
          entry.refs += 1
          return lease()
        },
        [Symbol.dispose]: () => {
          if (disposed) return
          disposed = true
          entry.refs -= 1
          if (entry.refs === 0) this.evictPastCapacity()
        },
      }
    }
    return lease()
  }

  private live(
    session: Session,
    projectionMode: NonNullable<SessionObservationOptions['projectionMode']>,
  ): SessionObservation {
    // The cut is the log length now. The log only appends, so the prefix
    // below `seq` is the same array whenever a consumer first reads `events`.
    const seq = session.seq
    let materialized: readonly SessionEvent[] | undefined
    let projections: ProjectionSnapshot | undefined
    try {
      projections = projectionMode === 'none'
        ? undefined
        : this.ctx.get('sessionProjections')?.getProjections(session)
      // A unit stopped by a failed transition fails the read as its own fold did.
      if (projections !== undefined && 'error' in projections) throw projections.error
    } catch (error: unknown) {
      throw new SessionQueryError(
        `failed to project session "${session.id}": ${errorMessage(error)}`,
        'SESSION_QUERY_CORRUPT_SESSION',
        { cause: error },
      )
    }
    const lease = (): SessionObservation => {
      let disposed = false
      return {
        source: 'live',
        header: session.header,
        inheritedEventCount: session.inheritedEventCount,
        // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
        get events() {
          // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
          materialized ??= session.snapshotEvents(SessionLogOffset(0), seq)
          return materialized
        },
        cursor: seq === 0 ? -1 : SessionSeq(seq - 1),
        ...projections === undefined ? {} : { projections },
        data: session.readonlyView(),
        retain: () => {
          if (disposed) throw new Error(`session observation "${session.id}" is disposed`)
          return lease()
        },
        [Symbol.dispose]: () => { disposed = true },
      }
    }
    return lease()
  }

  private preparedProjections(entry: PreparedEntry): ProjectionSnapshot | undefined {
    return this.ctx.get('sessionProjections')?.getProjections(entry.data)
  }
}

/**
 * Read-only data view over one trailing window, exposed as a windowed
 * observation's {@link SessionObservation.data} and used as the subject whose
 * states `sessionProjections.getProjections` views.
 *
 * The 0.3.0 observation always carries `data`, so a window needs one even
 * though it never decoded the log prefix: this view answers exactly the window
 * it read. State reads answer the restored cut; event reads and
 * {@link WindowSessionData.fork} throw when they need events below
 * {@link WindowSessionData.baseSeq} instead of returning a silently truncated
 * log, so a consumer can never mistake the window for the complete history.
 */
class WindowSessionData implements ReadonlySessionData {
  readonly header: SessionHeader
  readonly inheritedEventCount: SessionLogOffsetType
  /** Log length of the stored log, not the window length. */
  readonly seq: SessionLogOffsetType
  readonly isEmpty: boolean
  /** First seq this view covers; every earlier event exists in the log but was not read. */
  private readonly baseSeq: SessionLogOffsetType
  private readonly events: readonly SessionEvent[]
  private readonly states: SessionStateSnapshot | undefined

  /**
   * @param cut - the exact window and, when projections were restored, its states.
   */
  constructor(cut: {
    readonly header: SessionHeader
    readonly inheritedEventCount: SessionLogOffsetType
    readonly logLength: SessionLogOffsetType
    readonly baseSeq: SessionLogOffsetType
    readonly events: readonly SessionEvent[]
    readonly states?: SessionStateSnapshot
  }) {
    this.header = cut.header
    this.inheritedEventCount = cut.inheritedEventCount
    this.seq = cut.logLength
    this.isEmpty = cut.logLength === 0
    this.baseSeq = cut.baseSeq
    this.events = cut.events
    this.states = cut.states
  }

  /** {@inheritDoc ReadonlySessionData.readEvents}; a start below the window throws. */
  // oxlint-disable-next-line typescript/require-await -- async keeps an out-of-window read a rejection, not a synchronous throw
  async readEvents(
    fromSeq: SessionLogOffsetType = SessionLogOffset(0),
    toSeqExclusive?: SessionLogOffsetType,
  ): Promise<readonly SessionEvent[]> {
    return this.slice(fromSeq, toSeqExclusive)
  }

  /** {@inheritDoc ReadonlySessionData.eventAt}; an event below the window throws. */
  eventAt(seq: SessionSeqCursor): SessionEvent | undefined {
    this.assertCovered(seq)
    return this.events[seq - this.baseSeq]
  }

  /** {@inheritDoc ReadonlySessionData.snapshotEvents}; a start below the window throws. */
  snapshotEvents(
    fromSeq: SessionLogOffsetType = SessionLogOffset(0),
    toSeqExclusive?: SessionLogOffsetType,
  ): readonly SessionEvent[] {
    return this.slice(fromSeq, toSeqExclusive)
  }

  /** {@inheritDoc ReadonlySessionData.getState}; only keys the restored window cut holds are served. */
  getState(key: string): SessionStateEntry<unknown> | undefined {
    const states = this.states
    if (states === undefined || !Object.hasOwn(states.states, key)) return undefined
    const meta = states.meta[key]
    return meta === undefined ? undefined : { value: states.states[key], meta }
  }

  /** {@inheritDoc ReadonlySessionData.getStates}; only keys the restored window cut holds are served. */
  getStates(keys?: SessionStateKeySelection): SessionStateSnapshot {
    const states = this.states
    if (states === undefined) return { asOfSeq: this.cursorBeforeSeq(), states: {}, meta: {} }
    const selected = keys === undefined
      ? undefined
      : keys instanceof Set ? keys : new Set<string>(keys)
    const served: Record<string, unknown> = {}
    const meta: Record<string, SessionStateEntry<unknown>['meta']> = {}
    let error: unknown
    for (const [key, value] of Object.entries(states.states)) {
      if (selected !== undefined && !selected.has(key)) continue
      const entryMeta = states.meta[key]
      if (entryMeta === undefined) continue
      served[key] = value
      meta[key] = entryMeta
      error ??= entryMeta.error ? states.error : undefined
    }
    return { asOfSeq: states.asOfSeq, states: served, meta, ...error === undefined ? {} : { error } }
  }

  /** A window view cannot fork; the complete-log path owns every fork. */
  fork(): Promise<never> {
    return Promise.reject(new Error(
      `windowed session "${this.header.id}" cannot fork: events before seq ${String(this.baseSeq)} were not read`,
    ))
  }

  /** Return events `[fromSeq, toSeqExclusive)` and refuse a start the window never read. */
  private slice(
    fromSeq: SessionLogOffsetType,
    toSeqExclusive: SessionLogOffsetType | undefined,
  ): readonly SessionEvent[] {
    this.assertCovered(fromSeq)
    const end = Math.min(toSeqExclusive ?? this.seq, this.seq)
    return this.events.slice(fromSeq - this.baseSeq, end - this.baseSeq)
  }

  /** Refuse a read that would need events the window does not hold. */
  private assertCovered(seq: number): void {
    if (seq >= this.baseSeq) return
    throw new Error(
      `windowed session "${this.header.id}" starts at seq ${String(this.baseSeq)}; seq ${String(seq)} was not read`,
    )
  }

  /** The cursor immediately before the window's first seq. */
  private cursorBeforeSeq(): SessionSeqCursor {
    return this.baseSeq === 0 ? -1 : SessionSeq(this.baseSeq - 1)
  }
}

/**
 * Re-encode one decoded checkpoint as the rows the State Map folds from.
 *
 * `getStatesFromCache` serves only rows whose key is live, whose `ver` matches
 * the generation, and whose `val` passes its schema; those are exactly the rows
 * `restoreWindowFromCheckpoint` accepts, so the decoded cut round-trips through
 * the row form without a second decode.
 * @param states - the decoded zero-I/O cut, or `undefined` when no row served.
 * @returns rows keyed by state key; empty when nothing decoded.
 */
function decodedCheckpointRows(states: SessionStateSnapshot | undefined): SessionStoredStateRows {
  const rows: Record<string, { readonly ver: number; readonly seq: SessionSeqCursor; readonly val: unknown }> = {}
  if (states === undefined) return rows
  for (const [key, meta] of Object.entries(states.meta)) {
    if (meta.stateVersion === undefined || !Object.hasOwn(states.states, key)) continue
    rows[key] = { ver: meta.stateVersion, seq: meta.seq, val: states.states[key] }
  }
  return rows
}

/**
 * Whether a trailing window can be read without the synthetic closers the
 * complete path derives from the whole log.
 *
 * A balanced stored tail (the last turn boundary is a `turn/end`, or the window
 * already starts at the first event) yields no closers, so the window's events
 * are the complete path's events. Anything else leaves a turn open or a tool
 * call unanswered outside the window, which only a complete scan can resolve.
 * @param events - the trailing window in seq order.
 * @param baseSeq - the window's first seq.
 * @returns whether the complete path would append no closer to it.
 */
function windowedTailIsBalanced(events: readonly SessionEvent[], baseSeq: SessionLogOffsetType): boolean {
  if (events.length === 0 || baseSeq === 0) return true
  let open = false
  let sawBoundary = false
  for (const event of events) {
    if (event.type === 'turn/start') {
      open = true
      sawBoundary = true
    } else if (event.type === 'turn/end') {
      open = false
      sawBoundary = true
    }
  }
  return sawBoundary && !open
}

function throwIfObservationAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted !== true) return
  throw new SessionQueryError(
    'session observation was aborted',
    'SESSION_QUERY_ABORTED',
    { cause: signal.reason },
  )
}

function mapPersistenceFailure(sessionId: SessionId, error: unknown): SessionQueryError {
  if (hasErrorName(error, 'SessionPersistenceNotFoundError')) return notFound(sessionId, error)
  if (hasErrorName(error, 'SessionPersistenceCorruptionError')) {
    return new SessionQueryError(
      `stored session "${sessionId}" is corrupt: ${error.message}`,
      'SESSION_QUERY_CORRUPT_SESSION',
      { cause: error },
    )
  }
  return new SessionQueryError(
    `failed to observe session "${sessionId}": ${errorMessage(error)}`,
    'SESSION_QUERY_PERSISTENCE_FAILED',
    { cause: error },
  )
}

function notFound(sessionId: SessionId, cause?: unknown): SessionQueryError {
  return new SessionQueryError(
    `session "${sessionId}" not found`,
    'SESSION_QUERY_SESSION_NOT_FOUND',
    cause === undefined ? undefined : { cause },
  )
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown error'
}

function hasCode(error: unknown, code: string): error is Error & { readonly code: string } {
  return error instanceof Error && 'code' in error && error.code === code
}

function hasErrorName(error: unknown, name: string): error is Error {
  return error instanceof Error && error.name === name
}
