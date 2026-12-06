/** Shared live/prepared observations for Session page and lifecycle consumers. */

import type { Context } from '@deepseek-ai/cordis'
import { SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent, SessionHeader, SessionId , SessionLogOffset as SessionLogOffsetType , SessionSeqCursor } from '@deepseek-ai/dsh-session'
import type SessionPersistence from '@deepseek-ai/dsh-session-persistence'
import type {
  SessionPersistenceRevision,
  SessionPersistenceSnapshot,
} from '@deepseek-ai/dsh-session-persistence'
import type { ProjectionCheckpoint, ProjectionSnapshot } from '@deepseek-ai/dsh-session-projection'
import type {
  SessionHandle,
  SessionHandleTailReadResult,
} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-session-projection-cache'
import {
  SESSION_QUERY_DEFAULT_PREPARED_SESSION_CACHE_SIZE,
  SESSION_QUERY_DEFAULT_WINDOW_EVENTS,
  SESSION_QUERY_OPENING_YIELD_MS,
  SESSION_QUERY_OPENING_YIELD_WINDOW_MS,
  SESSION_QUERY_WINDOW_TRAINING_DELAY_MS,
  SessionQueryError,
} from './config.ts'
import { readColdSessionLog, type ColdSessionLog } from './cold-read.ts'

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * A window-only cold read finished the complete read that wrote the
     * Session's missing projection checkpoint.
     *
     * Consumers that opened the Session before the checkpoint existed hold a
     * window baseline carrying only the keys a prefix-free fold could prove.
     * This event hands them the now-complete cut so they can republish the
     * remaining keys; a live Session's own projection frames still win on
     * every key they advanced past this cut.
     * @param value - the trained Session and its complete projection baseline.
     * @mode emit
     */
    'session-query/checkpoint-trained'(value: {
      readonly sessionId: SessionId
      readonly projections: ProjectionSnapshot
    }): void
  }
}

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
   * First seq present in {@link events}; every earlier event exists in the log
   * but was not read. `0` means the observation covers the log from its first
   * event, and every index in {@link events} is then the absolute seq.
   * A windowed read (`source: 'window'`) starts above 0 whenever the trailing
   * window is shorter than the log.
   */
  readonly baseSeq: SessionLogOffsetType
  /**
   * Immutable contiguous events from {@link baseSeq} through {@link cursor}.
   * A live observation materializes this array on first read, so a consumer
   * that reads only the header, cursor, or projections never copies the log.
   * Index into it by `seq - baseSeq`, never by `seq`.
   */
  readonly events: readonly SessionEvent[]
  /** Last observed event seq, or -1 for an empty log. */
  readonly cursor: SessionSeqCursor
  /** Durable source revision for a cold prepared observation. */
  readonly revision?: SessionPersistenceRevision
  /** Exact projection baseline at {@link cursor}, when the registry is mounted. */
  readonly projections?: ProjectionSnapshot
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
   * incomplete still reads as a window: the projection publishes only the keys
   * a prefix-free fold proves exact (a usable checkpoint row, a window reaching
   * the first event, or a unit declaring `windowRecovery`), and one complete
   * read is queued afterwards to write the checkpoint later opens seed from.
   * Every other configuration that cannot be served exactly — a historical
   * generation, a seeded fork cut, a backend without `readTail`, a cache that
   * refuses the lifecycle, an inherited cut, a tail that needs synthetic
   * closers — falls back to the complete-log path. A caller whose keys the
   * window could not prove also falls back, so a required value is never
   * reported as absent. Omit to read the complete log.
   */
  readonly window?: {
    /** Lowest seq the observation must cover; the window widens to reach it. */
    readonly floor?: SessionLogOffsetType
    /**
     * Projection keys this caller cannot do without.
     *
     * A window read without a usable checkpoint row publishes only the keys a
     * prefix-free fold proves exact (see `restoreWindow`); a required key that
     * stays unpublished may still carry a prefix transition, so the read
     * cannot answer for it. The read then returns the complete-log path
     * instead of serving a caller that would have to treat a missing key as
     * absent state. With a usable checkpoint row (or a window reaching the
     * first event) every key is exact and this list changes nothing.
     *
     * Consumers that need only a couple of projection values (the Agent
     * resume preflight, the skill catalog) pass their keys here so the common
     * case reads a tail instead of decoding the complete log.
     */
    readonly requiredKeys?: readonly string[]
  }
}

/**
 * One reusable cold observation: an unpublished restored Session plus the
 * exact balanced log it represents, valid while the producing persistence
 * instance still reports the same revision.
 */
interface PreparedEntry {
  /** Stable service identity whose `stat` produced this revision; proxy references are not instance identities. */
  readonly persistenceIdentity: symbol
  /** Durable revision observed by `stat` immediately before the log read. */
  readonly revision: SessionPersistenceRevision
  /** Unpublished Session restored from the balanced log; never entered into the store. */
  readonly session: Session
  /** Immutable balanced log (stored events plus in-memory interrupted-turn closers). */
  readonly events: readonly SessionEvent[]
  /** Exact stored event count at the front of {@link events}; closers beyond it are not durable. */
  readonly storedEventCount: SessionLogOffsetType
  /** Active observation leases; a pinned entry (`refs > 0`) is never evicted. */
  refs: number
  /** Whether this entry already offered its complete fold to the projection cache. */
  backfilled: boolean
}

/** One complete cold read every concurrent caller of the same revision shares. */
interface PendingLoad {
  /** Persistence instance whose revision this read decodes. */
  readonly persistenceIdentity: symbol
  /** Stored revision being decoded; a newer revision starts a new load. */
  readonly revision: SessionPersistenceRevision
  /** Resolves to the first caller's prepared entry, or `undefined` once it was attached as a live Session. */
  readonly promise: Promise<PreparedEntry | undefined>
}

/**
 * Builds point observations without a corpus listing preflight.
 *
 * Cold reads are cached per session id, keyed by the persistence instance and
 * the `stat` revision observed before the log read: an unchanged revision
 * reuses the restored Session without re-reading the log. The cache is bounded
 * (least-recently-used unpinned entries are evicted past the capacity), and
 * entries pinned by active leases survive eviction and replacement — a lease's
 * cut stays valid for the lease lifetime even after a newer revision lands.
 */
export class SessionObservationReader {
  private readonly cache = new Map<SessionId, PreparedEntry>()
  /** Complete reads currently decoding, shared by every concurrent caller of the same revision. */
  private readonly pendingLoads = new Map<SessionId, PendingLoad>()
  /** Session ids with a checkpoint-training run queued or in flight. */
  private readonly windowTraining = new Set<SessionId>()
  /** `performance.now()` of the last window read served; 0 before the first one. */
  private lastWindowReadAt = 0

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
   * Read domain-owned state from a live or prepared Session without publishing it.
   * The callback runs synchronously at a fresh cut and must not mutate or retain the Session.
   * @param sessionId - logical Session identity.
   * @param read - synchronous domain getter, typically an owned projection or policy resolver.
   * @param signal - cancellation of preparation.
   * @returns the getter's detached value.
   */
  async inspect<T>(sessionId: SessionId, read: (session: Session) => T, signal?: AbortSignal): Promise<T> {
    const { observation, session } = await this.acquire(sessionId, { projectionMode: 'none', ...signal === undefined ? {} : { signal } })
    try {
      signal?.throwIfAborted()
      return read(session)
    } finally {
      observation[Symbol.dispose]()
    }
  }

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
    return (await this.acquire(sessionId, options)).observation
  }

  /**
   * Observe the stored log's trailing window without decoding the complete log.
   *
   * The cut is exact because the complete path is: a `deferEvents` read open
   * yields the same header and fork cut, and `readTail` yields the same trailing
   * events with the log's true length and window base. Projections fold that
   * window from the identity-matched checkpoint rows when the cache has them;
   * with no complete checkpoint the window publishes only the keys a
   * prefix-free fold proves exact and queues the complete read that writes the
   * missing checkpoint. Every condition this path cannot satisfy exactly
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
    const cache = registry === undefined ? undefined : this.ctx.get('sessionProjectionCache')
    // A cold projection fold must start from identity-matched rows or from no
    // registered unit at all; without the cache every live unit would refold
    // from `init` over a window that never contains its first event.
    if (registry !== undefined && cache === undefined) return undefined
    let checkpoint: ProjectionCheckpoint = {}
    let restoreFloor: SessionLogOffsetType | undefined
    if (cache !== undefined) {
      try {
        const restore = cache.checkpointForRestore(snapshot.header, SessionLogOffset(0))
        checkpoint = restore.rows
        restoreFloor = restore.floor
      } catch {
        // The cache refuses an inconsistent lifecycle header; the complete path repeats the refusal.
        return undefined
      }
      // `0` means a live unit has no usable row the stored log extends past:
      // the window then publishes only keys a prefix-free fold can prove and
      // queues the complete read that writes the checkpoint this Session lacks.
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
      if (restoreFloor !== undefined && restoreFloor > 0 && restoreFloor < required) required = restoreFloor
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
      // No usable checkpoint row for at least one live unit: a fold seeded from
      // the rows that ARE usable stays exact, and every other unit may publish
      // only when its own state proves prefix-free. Keys that cannot prove it
      // are omitted instead of served with missing prefix contributions.
      const seedless = restoreFloor === 0
      let projections: ProjectionSnapshot | undefined
      if (registry !== undefined) {
        try {
          projections = seedless
            ? registry
              .restoreWindow(checkpoint, tail.events, tail.baseSeq, handle.header, handle.inheritedEventCount)
              .snapshot
            : registry
              .restore(checkpoint, tail.events, tail.baseSeq, handle.header, handle.inheritedEventCount)
              .snapshot
        } catch {
          return undefined
        }
      }
      // A caller that cannot tolerate a missing key asks for the complete log
      // instead: a window without a usable row publishes only what it can
      // prove, and an unpublished key may still carry a prefix transition.
      const requiredKeys = options.window?.requiredKeys
      if (requiredKeys !== undefined && requiredKeys.length > 0) {
        // Without a projection registry the window carries no values at all,
        // so the complete path must serve (and report) whatever it can.
        if (projections === undefined) return undefined
        for (const key of requiredKeys) {
          if (!(key in projections.values)) return undefined
        }
      }
      // The next cold read can seed a complete tail restore once this Session's
      // checkpoint exists; the window already served its cut, so training runs
      // after the snapshot on its own complete read.
      if (seedless) this.scheduleWindowTraining(sessionId)
      this.lastWindowReadAt = performance.now()
      return this.windowLease({
        header: handle.header,
        inheritedEventCount: handle.inheritedEventCount,
        baseSeq: tail.baseSeq,
        events: tail.events,
        cursor: tail.logLength === 0 ? -1 : SessionSeq(tail.logLength - 1),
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

  /**
   * Queue the complete read that writes this cold Session's projection
   * checkpoint.
   *
   * A window read never decodes the log prefix, so it cannot compute the units
   * whose state accumulates one; the persisted checkpoint is what makes the
   * NEXT cold read exact. Training is deliberately detached from the request:
   * the first screen already answered from the window, and only the durable
   * write benefits later reads. One run per Session is queued at a time, and a
   * live Session — whose registry cells already hold the complete fold — is
   * left to the cache's own write-behind.
   * @param sessionId - Session whose missing checkpoint the complete read rebuilds.
   */
  private scheduleWindowTraining(sessionId: SessionId): void {
    if (this.windowTraining.has(sessionId)) return
    this.windowTraining.add(sessionId)
    const timer = setTimeout(() => { void this.trainWindowCheckpoint(sessionId) }, SESSION_QUERY_WINDOW_TRAINING_DELAY_MS)
    timer.unref?.()
  }

  /** Run one queued complete read, then release its cached preparation. */
  private async trainWindowCheckpoint(sessionId: SessionId): Promise<void> {
    try {
      // Activation publishes the Session with the complete fold already in its
      // registry cells, so joining it is cheaper than a second complete read and
      // never competes with the activation's own read.
      const live = this.ctx.sessions.get(sessionId)
      if (live !== undefined) {
        const projections = this.ctx.get('sessionProjections')?.snapshot(live)
        if (projections !== undefined) this.publishCheckpointTrained(sessionId, projections)
        return
      }
      const { observation } = await this.acquire(sessionId, { projectionMode: 'all' })
      if (observation.projections !== undefined) {
        this.publishCheckpointTrained(sessionId, observation.projections)
      }
      observation[Symbol.dispose]()
    } catch {
      // Training is an optimization: the window read already served its cut and
      // the next cold read simply queues it again.
    } finally {
      this.windowTraining.delete(sessionId)
      this.evictUnpinned(sessionId)
    }
  }

  /**
   * Announce one trained baseline without letting a listener failure undo it.
   * @param sessionId - Session whose complete projection cut is now available.
   * @param projections - the complete baseline at the stored log end.
   */
  private publishCheckpointTrained(sessionId: SessionId, projections: ProjectionSnapshot): void {
    try {
      this.ctx.emit('session-query/checkpoint-trained', { sessionId, projections })
    } catch {
      // Publishing is advisory; the durable checkpoint is already written.
    }
  }

  /** Drop one cached preparation once nothing pins it, so training does not retain a complete log. */
  private evictUnpinned(sessionId: SessionId): void {
    const entry = this.cache.get(sessionId)
    if (entry === undefined || entry.refs > 0) return
    this.cache.delete(sessionId)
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
    readonly baseSeq: SessionLogOffsetType
    readonly events: readonly SessionEvent[]
    readonly cursor: SessionSeqCursor
    readonly projections?: ProjectionSnapshot
  }): SessionObservation {
    const lease = (): SessionObservation => {
      let disposed = false
      return {
        source: 'window',
        header: cut.header,
        inheritedEventCount: cut.inheritedEventCount,
        baseSeq: cut.baseSeq,
        events: cut.events,
        cursor: cut.cursor,
        ...cut.projections === undefined ? {} : { projections: cut.projections },
        retain: () => {
          if (disposed) throw new Error(`session observation "${cut.header.id}" is disposed`)
          return lease()
        },
        [Symbol.dispose]: () => { disposed = true },
      }
    }
    return lease()
  }

  /** Pair a live or prepared Session with the observation lease that retains it. */
  private async acquire(
    sessionId: SessionId,
    options: SessionObservationOptions,
  ): Promise<{ observation: SessionObservation; session: Session }> {
    const { signal, projectionMode = 'all' } = options
    for (;;) {
      throwIfObservationAborted(signal)
      const live = this.ctx.sessions.get(sessionId)
      if (live !== undefined) return { observation: this.live(live, projectionMode), session: live }
      const persistence = this.ctx.get('sessionPersistence')
      if (persistence === undefined) throw notFound(sessionId)

      const snapshot = await this.statSource(persistence, sessionId, signal)
      const attachedDuringStat = this.ctx.sessions.get(sessionId)
      if (attachedDuringStat !== undefined) {
        return { observation: this.live(attachedDuringStat, projectionMode), session: attachedDuringStat }
      }
      let entry = this.cachedEntry(persistence.identity, sessionId, snapshot.revision)
      if (entry === undefined) {
        const inFlight = this.pendingLoads.get(sessionId)
        if (inFlight !== undefined
          && inFlight.persistenceIdentity === persistence.identity
          && inFlight.revision === snapshot.revision) {
          // Another caller is already decoding this exact stored revision:
          // join that read instead of paying a second complete decode. The
          // shared load ignores this caller's cancellation; the wait below
          // still ends promptly when this caller aborts.
          entry = await this.awaitLoad(inFlight.promise, signal)
          if (entry === undefined) continue
        } else {
          await this.yieldOpening()
          const pending: PendingLoad = {
            persistenceIdentity: persistence.identity,
            revision: snapshot.revision,
            promise: this.loadEntry(persistence, sessionId, snapshot.revision, signal),
          }
          this.pendingLoads.set(sessionId, pending)
          try {
            entry = await this.awaitLoad(pending.promise, signal)
          } finally {
            if (this.pendingLoads.get(sessionId) === pending) this.pendingLoads.delete(sessionId)
          }
          if (entry === undefined) continue
        }
      }

      let projections: ProjectionSnapshot | undefined
      try {
        projections = projectionMode === 'none' ? undefined : this.preparedProjections(entry)
      } catch (error: unknown) {
        throw new SessionQueryError(
          `failed to project session "${sessionId}": ${errorMessage(error)}`,
          'SESSION_QUERY_CORRUPT_SESSION',
          { cause: error },
        )
      }
      return { observation: this.preparedLease(sessionId, entry, projections), session: entry.session }
    }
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

  /**
   * Give an opening frame the loop before this complete read occupies it.
   *
   * The reads that follow a first screen — activation's resume and the Session
   * list — each decode the complete log synchronously on the Host loop. A
   * window opening is only a few milliseconds of work, so without this yield
   * the frame it just produced can sit behind one or two second-scale complete
   * reads. Only a complete read that starts right after a window read pays this
   * short delay; anything later (and the queue-training read) does not.
   */
  private async yieldOpening(): Promise<void> {
    if (this.lastWindowReadAt === 0) return
    if (performance.now() - this.lastWindowReadAt > SESSION_QUERY_OPENING_YIELD_WINDOW_MS) return
    await new Promise<void>((resolve) => { setTimeout(resolve, SESSION_QUERY_OPENING_YIELD_MS) })
  }

  /**
   * Decode one complete stored log into a reusable preparation.
   *
   * This is the shared half of a cold read: it runs with the signal of the
   * caller that started it. A peer that joins later waits under its own
   * cancellation, so a join ends promptly even while this read continues; a
   * read the starter cancels fails for every waiter, and each of them simply
   * reads again.
   * @param persistence - the mounted backend.
   * @param sessionId - the stored Session to read.
   * @param revision - the revision observed before the read, recorded on the entry.
   * @param signal - the starting caller's cancellation, propagated to the backend.
   * @returns the cached preparation, or `undefined` when the Session became live first.
   */
  private async loadEntry(
    persistence: SessionPersistence,
    sessionId: SessionId,
    revision: SessionPersistenceRevision,
    signal: AbortSignal | undefined,
  ): Promise<PreparedEntry | undefined> {
    const loaded = await this.loadSource(persistence, sessionId, signal)
    const attached = this.ctx.sessions.get(sessionId)
    if (attached !== undefined) return undefined
    // The handle marks persisted events as adoptable; synthetic closers
    // are owned by this read, so the combined seed needs no copy.
    const seed = loaded.events
    let session: Session
    try {
      session = this.ctx.sessions.prepare(sessionId, {
        seed,
        meta: structuredClone(loaded.header),
        inheritedEventCount: loaded.inheritedEventCount,
        eventState: loaded.eventState,
      })
    } catch (error: unknown) {
      // The store rejects an id with a live owner: that owner is the fresher
      // source, so the caller retries the live path. Any other rejection means
      // the stored log failed restore validation.
      if (this.ctx.sessions.get(sessionId) !== undefined) return undefined
      throw new SessionQueryError(
        `stored session "${sessionId}" is corrupt: ${errorMessage(error)}`,
        'SESSION_QUERY_CORRUPT_SESSION',
        { cause: error },
      )
    }
    const entry: PreparedEntry = {
      persistenceIdentity: persistence.identity,
      revision,
      session,
      events: Object.freeze(seed),
      storedEventCount: loaded.storedEventCount,
      refs: 0,
      backfilled: false,
    }
    this.store(sessionId, entry)
    return entry
  }

  /**
   * Wait for a shared or owned load while still honouring this caller's cancellation.
   * @param promise - the in-flight complete read.
   * @param signal - this caller's cancellation.
   * @returns the load result.
   */
  private async awaitLoad(
    promise: Promise<PreparedEntry | undefined>,
    signal: AbortSignal | undefined,
  ): Promise<PreparedEntry | undefined> {
    try {
      return await raceObservationAbort(promise, signal)
    } catch (error: unknown) {
      throwIfObservationAborted(signal)
      throw error
    }
  }

  /** Read the complete balanced cold log, mapping backend failures to the query taxonomy. */
  private async loadSource(
    persistence: SessionPersistence,
    sessionId: SessionId,
    signal: AbortSignal | undefined,
  ): Promise<ColdSessionLog> {
    try {
      return await readColdSessionLog(persistence, sessionId, signal)
    } catch (error: unknown) {
      throwIfObservationAborted(signal)
      throw mapPersistenceFailure(sessionId, error)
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
        header: entry.session.header,
        inheritedEventCount: entry.session.inheritedEventCount,
        baseSeq: SessionLogOffset(0),
        events: entry.events,
        cursor: entry.events.at(-1)?.seq ?? -1,
        revision: entry.revision,
        ...projections === undefined ? {} : { projections },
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
        : this.ctx.get('sessionProjections')?.snapshot(session)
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
        baseSeq: SessionLogOffset(0),
        get events() {
          // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
          materialized ??= session.snapshotEvents(SessionLogOffset(0), seq)
          return materialized
        },
        cursor: seq === 0 ? -1 : SessionSeq(seq - 1),
        ...projections === undefined ? {} : { projections },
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
    const registry = this.ctx.get('sessionProjections')
    if (registry === undefined) return undefined
    const cache = this.ctx.get('sessionProjectionCache')
    if (cache === undefined) {
      return registry.hydrate(entry.session, {}, entry.events, SessionLogOffset(0))
    }
    const projections = cache.hydratePrepared(entry.session, entry.events)
    // This fold read the complete log, so it is the authoritative cut a live
    // checkpoint writes. Storing it repairs a record whose missing unit rows
    // would otherwise keep sending every window read back to the complete log.
    // One offer per prepared entry: repeat reads and leases share the fold.
    if (!entry.backfilled) {
      entry.backfilled = true
      cache.backfillPrepared(entry.session, entry.events, {
        asOfSeq: projections.asOfSeq,
        storedEventCount: entry.storedEventCount,
      })
    }
    return projections
  }
}

/**
 * Whether a trailing window can be read without the synthetic closers the
 * complete path derives from the whole log.
 *
 * A balanced stored tail (the last turn boundary is a `turn/end`, or the window
 * already starts at the first event) yields no closers, so the window's events
 * are the complete path's events. Anything else leaves a turn open or a tool
 * call unanswered outside the window, which only a complete scan can resolve.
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

/**
 * Race one shared load against a caller's cancellation without cancelling the load.
 * @param work - shared promise other callers also await.
 * @param signal - this caller's cancellation, if any.
 * @returns the work result.
 */
function raceObservationAbort<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return work
  if (signal.aborted) return Promise.reject(abortedObservation(signal))
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => { reject(abortedObservation(signal)) }
    signal.addEventListener('abort', onAbort, { once: true })
    work.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value) },
      (error: unknown) => { signal.removeEventListener('abort', onAbort); reject(error) },
    )
  })
}

function abortedObservation(signal: AbortSignal): SessionQueryError {
  return new SessionQueryError(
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

function hasErrorName(error: unknown, name: string): error is Error {
  return error instanceof Error && error.name === name
}
