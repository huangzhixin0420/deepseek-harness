import type { Context } from '@deepseek-ai/cordis'
import type {
  ISessions, SessionBinding, SessionListState, SessionReference, SessionReferenceSource,
  SessionRetainOptions, SessionTarget,
} from '@deepseek-ai/dsh-api-session-controller/client'
import type { ResourceProvider } from '@deepseek-ai/dsh-client-resources/client'
import type { SidebarRightTabDefinition } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SubagentAddress } from '@deepseek-ai/dsh-subagent/client'
import { describe, expect, it } from 'vitest'
import {
  registerSidebarChat, subagentChatAddress,
} from '../src/client/sidebar-chat/index.tsx'
import {
  SUBAGENT_CHAT_RECENT_CAPACITY, SubagentChatReferenceCache,
} from '../src/client/sidebar-chat/recent.ts'

const PARENT = 'parent/a' as SessionId
const CHILD = 'child#1' as SessionId
const ADDRESS: SubagentAddress = {
  parentSessionId: PARENT,
  childSessionId: CHILD,
  mode: 'continuable',
}

/** One reference whose release count and settlement the test controls. */
class TestReference implements SessionReference {
  readonly binding = {} as SessionBinding
  readonly ready: Promise<SessionBinding>
  private readonly readiness = Promise.withResolvers<SessionBinding>()
  private releases = 0

  constructor(readonly sessionId: SessionId, private readonly onRelease?: () => void) {
    this.ready = this.readiness.promise
    // The Session Controller also attaches one; a rejected reference is terminal.
    void this.ready.catch(() => {})
  }

  get releaseCount(): number { return this.releases }

  release(): void {
    if (this.releases > 0) return
    this.releases += 1
    this.readiness.reject(new Error(`reference "${this.sessionId}" released`))
    this.onRelease?.()
  }

  [Symbol.dispose](): void { this.release() }

  /** Reject the shared opening, as a failed Host history open does. */
  fail(error: Error): void { this.readiness.reject(error) }

  settle(): void { this.readiness.resolve(this.binding) }
}

interface RetainRecord {
  readonly target: SubagentAddress
  readonly source: SessionReferenceSource
  readonly reference: TestReference
}

interface FakeSessions {
  readonly retain: (target: SessionTarget, options: SessionRetainOptions) => SessionReference
  readonly retained: RetainRecord[]
}

function addressTarget(target: SessionTarget): SubagentAddress {
  return typeof target === 'string'
    ? { parentSessionId: PARENT, childSessionId: target, mode: 'continuable' }
    : target
}

/** A Sessions stand-in that mints one independent reference per retain call. */
function createFakeSessions(options: { refuse?: SessionReferenceSource } = {}): FakeSessions {
  const retained: RetainRecord[] = []
  const retain = (target: SessionTarget, { source }: SessionRetainOptions): SessionReference => {
    if (source === options.refuse) throw new Error(`sessions: ${source} retain refused`)
    const address = addressTarget(target)
    const reference = new TestReference(address.childSessionId)
    retained.push({ target: address, source, reference })
    return reference
  }
  return { retain, retained }
}

/** Distinct addresses and their complete resource keys. */
function distinctChats(count: number): { key: string; address: SubagentAddress }[] {
  return Array.from({ length: count }, (_unused, index) => {
    const address: SubagentAddress = {
      parentSessionId: `parent-${index}` as SessionId,
      childSessionId: `child-${index}` as SessionId,
      mode: 'continuable',
    }
    return { key: subagentChatAddress(address), address }
  })
}

function flushReadyHandlers(): Promise<void> {
  return Promise.resolve().then(() => Promise.resolve())
}

interface WindowState {
  count: number
  opens: number
  drops: number
}

/** Counts Host window opens and drops the way a zero reference count does. */
function createWindowSessions(): FakeSessions & { readonly windows: Map<SessionId, WindowState> } {
  const retained: RetainRecord[] = []
  const windows = new Map<SessionId, WindowState>()
  const retain = (target: SessionTarget, { source }: SessionRetainOptions): SessionReference => {
    const address = addressTarget(target)
    const window = windows.get(address.childSessionId) ?? { count: 0, opens: 0, drops: 0 }
    if (window.count === 0) window.opens += 1
    window.count += 1
    windows.set(address.childSessionId, window)
    const reference = new TestReference(address.childSessionId, () => {
      window.count -= 1
      if (window.count === 0) window.drops += 1
    })
    retained.push({ target: address, source, reference })
    return reference
  }
  return { retain, retained, windows }
}

describe('Subagent chat reference cache', () => {
  it('keeps one reference per complete address and hands the same one back on a hit', () => {
    const { retain, retained } = createFakeSessions()
    const cache = new SubagentChatReferenceCache({ retain })
    const key = subagentChatAddress(ADDRESS)

    const first = cache.acquire(key, ADDRESS)
    const second = cache.acquire(key, ADDRESS)

    expect(second).toBe(first)
    expect(retained).toHaveLength(1)
    expect(retained[0]?.source).toBe('sidebarChatRecent')
    expect(cache.size).toBe(1)
  })

  it('evicts the least recently used address once a seventh address arrives', async () => {
    const { retain, retained } = createFakeSessions()
    const cache = new SubagentChatReferenceCache({ retain })
    const chats = distinctChats(SUBAGENT_CHAT_RECENT_CAPACITY + 1)

    for (const { key, address } of chats) cache.acquire(key, address)
    await flushReadyHandlers()

    expect(cache.size).toBe(SUBAGENT_CHAT_RECENT_CAPACITY)
    expect(retained.map(record => record.reference.releaseCount))
      .toEqual([1, 0, 0, 0, 0, 0, 0])
  })

  it('refreshes recency on a hit so the next overflow skips it', () => {
    const { retain, retained } = createFakeSessions()
    const cache = new SubagentChatReferenceCache({ retain })
    const chats = distinctChats(SUBAGENT_CHAT_RECENT_CAPACITY + 2)

    for (const { key, address } of chats.slice(0, SUBAGENT_CHAT_RECENT_CAPACITY)) cache.acquire(key, address)
    // The first address becomes the most recently used, so the second is now oldest.
    cache.acquire(chats[0]!.key, chats[0]!.address)
    cache.acquire(chats[6]!.key, chats[6]!.address)

    expect(cache.size).toBe(SUBAGENT_CHAT_RECENT_CAPACITY)
    expect(retained[0]?.reference.releaseCount).toBe(0)
    expect(retained[1]?.reference.releaseCount).toBe(1)
  })

  it('keeps parent and mode in the key so one child never aliases another route', () => {
    const { retain, retained } = createFakeSessions()
    const cache = new SubagentChatReferenceCache({ retain })
    const oneShot: SubagentAddress = { ...ADDRESS, mode: 'one-shot' }
    const otherParent: SubagentAddress = { ...ADDRESS, parentSessionId: 'parent/b' as SessionId }

    cache.acquire(subagentChatAddress(ADDRESS), ADDRESS)
    cache.acquire(subagentChatAddress(oneShot), oneShot)
    cache.acquire(subagentChatAddress(otherParent), otherParent)

    expect(cache.size).toBe(3)
    expect(retained.map(record => record.target.mode)).toEqual(['continuable', 'one-shot', 'continuable'])
    expect(retained.map(record => record.target.parentSessionId)).toEqual([PARENT, PARENT, 'parent/b'])
  })

  it('drops a reference whose opening fails instead of serving it again', async () => {
    const { retain, retained } = createFakeSessions()
    const cache = new SubagentChatReferenceCache({ retain })
    const key = subagentChatAddress(ADDRESS)

    const failed = cache.acquire(key, ADDRESS)!
    failed.ready.catch(() => {})
    ;(failed as TestReference).fail(new Error('host history open failed'))
    await flushReadyHandlers()

    expect(cache.size).toBe(0)
    expect((failed as TestReference).releaseCount).toBe(1)

    const retried = cache.acquire(key, ADDRESS)
    expect(retried).not.toBe(failed)
    expect(retained).toHaveLength(2)
  })

  it('caches nothing when Sessions refuses the cache-owned retain', () => {
    const { retain, retained } = createFakeSessions({ refuse: 'sidebarChatRecent' })
    const cache = new SubagentChatReferenceCache({ retain })

    expect(cache.acquire(subagentChatAddress(ADDRESS), ADDRESS)).toBeUndefined()
    expect(cache.size).toBe(0)
    expect(retained).toHaveLength(0)
  })

  it('releases every owned reference exactly once on dispose', async () => {
    const { retain, retained } = createFakeSessions()
    const cache = new SubagentChatReferenceCache({ retain })
    const chats = distinctChats(3)
    for (const { key, address } of chats) cache.acquire(key, address)

    cache.dispose()
    cache.dispose()
    // Released entries settle their opening; the cache must not release them twice.
    await flushReadyHandlers()

    expect(cache.size).toBe(0)
    expect(retained.map(record => record.reference.releaseCount)).toEqual([1, 1, 1])
    expect(cache.acquire(chats[0]!.key, chats[0]!.address)).toBeUndefined()
    expect(retained).toHaveLength(3)
  })
})

interface MountedChat {
  readonly provider: ResourceProvider<'subagentchat'>
  readonly sessions: FakeSessions
  readonly dispose: () => void
  readonly definition: SidebarRightTabDefinition | undefined
}

/** Register the Sidebar chat contributions over a fake Sessions face. */
function mount(sessions: FakeSessions = createFakeSessions()): MountedChat {
  let provider: ResourceProvider<'subagentchat'> | undefined
  let definition: SidebarRightTabDefinition | undefined
  const disposers: (() => void)[] = []
  const list = {
    getSnapshot: () => ({
      ids: [], byId: {}, phase: 'ready', projectionsBySession: {}, jobsBySession: {},
    } as unknown as SessionListState),
    subscribe: () => () => {},
  }
  const ctx = {
    sessions: { retain: sessions.retain, list } as unknown as ISessions,
    resources: {
      register: (value: ResourceProvider<'subagentchat'>) => {
        provider = value
        return () => {}
      },
    },
    sidebarRightTabs: {
      register: (value: SidebarRightTabDefinition) => { definition = value; return () => {} },
    },
    slots: {
      inject: (_name: string, install: () => () => void) => install(),
      register: () => () => {},
    },
    effect: (install: () => unknown) => {
      const cleanup = install()
      if (typeof cleanup === 'function') disposers.push(cleanup as () => void)
      return () => {}
    },
  } as unknown as Context

  registerSidebarChat(ctx, (key: string) => key)
  return {
    provider: provider!,
    sessions,
    definition,
    dispose: () => { for (const disposer of [...disposers].reverse()) disposer() },
  }
}

describe('Sidebar chat resource provider over the recent cache', () => {
  it('keeps the child reference across a close and reuses the cached window on the next visit', async () => {
    const { provider, sessions } = mount()
    const key = subagentChatAddress(ADDRESS)

    const first = new AbortController()
    const firstStream = provider.open(key, { signal: first.signal })[Symbol.asyncIterator]()
    const firstFrame = await firstStream.next()
    expect(firstFrame.done).toBe(false)
    expect(sessions.retained.map(record => record.source)).toEqual(['sidebarChat', 'sidebarChatRecent'])
    const consumer = sessions.retained[0]!.reference
    const cached = sessions.retained[1]!.reference
    expect(firstFrame.value).toEqual({ ok: true, value: { address: ADDRESS, reference: consumer } })

    first.abort()
    expect(await firstStream.next()).toEqual({ done: true, value: undefined })
    expect(consumer.releaseCount).toBe(1)
    expect(cached.releaseCount).toBe(0)

    const second = new AbortController()
    const secondStream = provider.open(key, { signal: second.signal })[Symbol.asyncIterator]()
    const secondFrame = await secondStream.next()
    expect(sessions.retained).toHaveLength(3)
    expect(sessions.retained[2]!.source).toBe('sidebarChat')
    expect(secondFrame.done).toBe(false)
    expect((secondFrame.value as { value: { reference: SessionReference } }).value.reference)
      .toBe(sessions.retained[2]!.reference)
    expect(sessions.retained[1]!.reference).toBe(cached)
  })

  it('retains nothing for an already-aborted stream', async () => {
    const { provider, sessions } = mount()
    const controller = new AbortController()
    controller.abort()

    const stream = provider.open(subagentChatAddress(ADDRESS), { signal: controller.signal })[Symbol.asyncIterator]()

    expect(await stream.next()).toEqual({ done: true, value: undefined })
    expect(sessions.retained).toHaveLength(0)
  })

  it('evicts the cached reference without releasing a still-open consumer', async () => {
    const { provider, sessions } = mount()
    const chats = distinctChats(SUBAGENT_CHAT_RECENT_CAPACITY + 1)
    const first = chats[0]!
    const controllers = [new AbortController(), new AbortController()]
    const streams = controllers.map(controller => provider.open(first.key, { signal: controller.signal })[Symbol.asyncIterator]())
    const frames = await Promise.all(streams.map(stream => stream.next()))
    expect(frames.every(frame => frame.done === false)).toBe(true)
    // Two consumers, one cache-owned reference.
    expect(sessions.retained).toHaveLength(3)
    const consumers = sessions.retained
      .filter(record => record.source === 'sidebarChat')
      .map(record => record.reference)
    const cached = sessions.retained.find(record => record.source === 'sidebarChatRecent')!.reference
    const [consumerOne, consumerTwo] = consumers as [TestReference, TestReference]

    for (const { key, address } of chats.slice(1)) {
      const controller = new AbortController()
      const stream = provider.open(key, { signal: controller.signal })[Symbol.asyncIterator]()
      await stream.next()
      controller.abort()
      expect(await stream.next()).toEqual({ done: true, value: undefined })
      void address
    }

    expect(cached.releaseCount).toBe(1)
    expect(consumerOne.releaseCount).toBe(0)
    expect(consumerTwo.releaseCount).toBe(0)

    for (const controller of controllers) controller.abort()
    expect(await streams[0]!.next()).toEqual({ done: true, value: undefined })
    expect(await streams[1]!.next()).toEqual({ done: true, value: undefined })
    expect(consumerOne.releaseCount).toBe(1)
    expect(consumerTwo.releaseCount).toBe(1)
  })

  it('releases the cached references on plugin dispose without touching open consumers', async () => {
    const { provider, sessions, dispose } = mount()
    const chats = distinctChats(2)
    const controllers = chats.map(() => new AbortController())
    const streams = chats.map(({ key }, index) => provider.open(key, { signal: controllers[index]!.signal })[Symbol.asyncIterator]())
    for (const stream of streams) await stream.next()
    const consumers = sessions.retained.filter(record => record.source === 'sidebarChat').map(record => record.reference)
    const cached = sessions.retained.filter(record => record.source === 'sidebarChatRecent').map(record => record.reference)

    dispose()

    expect(cached.map(reference => reference.releaseCount)).toEqual([1, 1])
    expect(consumers.map(reference => reference.releaseCount)).toEqual([0, 0])

    for (const controller of controllers) controller.abort()
    for (const stream of streams) await stream.next()
    expect(consumers.map(reference => reference.releaseCount)).toEqual([1, 1])
  })

  it('repeats three visits through the provider with one Host window open', async () => {
    const sessions = createWindowSessions()
    const { provider, dispose } = mount(sessions)
    const key = subagentChatAddress(ADDRESS)

    for (let visit = 0; visit < 3; visit += 1) {
      const controller = new AbortController()
      const stream = provider.open(key, { signal: controller.signal })[Symbol.asyncIterator]()
      await stream.next()
      controller.abort()
      await stream.next()
    }

    // One retained window, one recent reference: visits two and three only
    // re-retain the tab's own reference.
    expect(sessions.windows.get(CHILD)).toMatchObject({ opens: 1, drops: 0 })
    expect(sessions.retained.filter(record => record.source === 'sidebarChatRecent')).toHaveLength(1)
    expect(sessions.retained.filter(record => record.source === 'sidebarChat')).toHaveLength(3)

    dispose()
    expect(sessions.windows.get(CHILD)).toMatchObject({ opens: 1, drops: 1 })
  })

  it('reopens the window on every visit when no cache holds the reference', () => {
    const sessions = createWindowSessions()

    for (let visit = 0; visit < 3; visit += 1) {
      sessions.retain(ADDRESS, { source: 'sidebarChat' }).release()
    }

    expect(sessions.windows.get(CHILD)).toMatchObject({ opens: 3, drops: 3 })
  })

  it('does not keep a failed cache reference, so the next visit retains again', async () => {
    const { provider, sessions } = mount()
    const key = subagentChatAddress(ADDRESS)
    const first = new AbortController()
    const stream = provider.open(key, { signal: first.signal })[Symbol.asyncIterator]()
    await stream.next()
    const cached = sessions.retained[1]!.reference
    cached.fail(new Error('host history open failed'))
    await flushReadyHandlers()
    first.abort()
    await stream.next()
    expect(cached.releaseCount).toBe(1)

    const second = new AbortController()
    const next = provider.open(key, { signal: second.signal })[Symbol.asyncIterator]()
    await next.next()

    expect(sessions.retained.filter(record => record.source === 'sidebarChatRecent')).toHaveLength(2)
    second.abort()
    await next.next()
  })
})
