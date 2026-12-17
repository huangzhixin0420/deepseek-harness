/**
 * Recent Sidebar chat references whose Session window outlives the tab.
 *
 * The resource provider retains one reference per open tab. A closed tab drops
 * that reference, so the Session window and its Host history open are torn down
 * and the next visit pays for them again. The cache adds a second, cache-owned
 * reference per address and keeps the most recently used few after their tabs
 * close; the per-tab references stay independent, so an evicted cache entry
 * never invalidates a still-open consumer.
 */
import type { ISessions, SessionReference } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SubagentAddress } from '@deepseek-ai/dsh-subagent/client'

/**
 * How many recently closed Sidebar chat Sessions keep their Client reference.
 *
 * Each retained Session keeps a Host window open, so the bound is a product
 * decision rather than a deployment setting.
 */
export const SUBAGENT_CHAT_RECENT_CAPACITY = 6

/** The Sessions face the cache retains through, narrowed so tests can stand in. */
export type RecentChatRetainer = Pick<ISessions, 'retain'>

/**
 * Least-recently-used ownership of independent Sidebar chat Session references.
 *
 * One cache-owned reference exists per complete resource address, so the same
 * child reached through another parent or mode is a distinct entry. Hits refresh
 * recency without retaining again; the overflow release drops only the entry's
 * own reference, never a consumer's.
 */
export class SubagentChatReferenceCache {
  /** Address to cache-owned reference, in least- to most-recently used order. */
  private readonly entries = new Map<string, SessionReference>()
  private disposed = false

  /**
   * @param sessions - Sessions service that owns the retained windows.
   * @param capacity - address entries kept retained; every release past it hits the oldest.
   */
  constructor(
    private readonly sessions: RecentChatRetainer,
    private readonly capacity: number = SUBAGENT_CHAT_RECENT_CAPACITY,
  ) {}

  /**
   * The cache-owned reference of one address, retaining it on a miss.
   *
   * A refused retain caches nothing, and a reference whose opening rejects is
   * dropped instead of serving the next visit a failed window.
   * @param key - the complete resource address, including parent and mode.
   * @param address - the direct-parent address the key encodes.
   * @returns the cache-owned reference, or undefined when disposed or refused.
   */
  acquire(key: string, address: SubagentAddress): SessionReference | undefined {
    if (this.disposed) return undefined
    const existing = this.entries.get(key)
    if (existing !== undefined) {
      // Re-inserting moves the address to the most-recently used end.
      this.entries.delete(key)
      this.entries.set(key, existing)
      return existing
    }
    let reference: SessionReference
    try {
      reference = this.sessions.retain(address, { source: 'sidebarChatRecent' })
    } catch (_retainRefused) {
      // Sessions refused to own a window, so this address must not enter the cache.
      return undefined
    }
    this.entries.set(key, reference)
    void reference.ready.catch(() => { this.discard(key, reference) })
    this.trim()
    return reference
  }

  /**
   * Release every cache-owned reference and refuse later acquisitions.
   *
   * Idempotent: a second call releases nothing more.
   */
  dispose(): void {
    this.disposed = true
    const entries = [...this.entries.values()]
    this.entries.clear()
    for (const reference of entries) reference.release()
  }

  /**
   * Current number of addresses the cache holds.
   * @returns the number of addresses currently held.
   */
  get size(): number {
    return this.entries.size
  }

  private discard(key: string, reference: SessionReference): void {
    if (this.entries.get(key) !== reference) return
    this.entries.delete(key)
    reference.release()
  }

  private trim(): void {
    while (this.entries.size > this.capacity) {
      // `size > capacity` guarantees at least one entry, so the iterator has one.
      const [key, reference] = this.entries.entries().next().value as [string, SessionReference]
      this.entries.delete(key)
      reference.release()
    }
  }
}
