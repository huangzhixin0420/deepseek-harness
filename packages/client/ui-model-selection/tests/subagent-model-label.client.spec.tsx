// @vitest-environment jsdom
/**
 * The addressed subagent session's composer model seat. It must name the route
 * the subagent's latest recorded request actually used, from the Session's own
 * directory, and never invent one: a child that has not run yet, a model that
 * left the catalog, and the main session (whose interactive seat must not
 * change) all stay honest.
 */
import { act, cleanup, render, screen } from '@testing-library/react'
import { useSyncExternalStore } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { makeTranslate, responsiveHooks } from '@deepseek-ai/dsh-client-test-runtime'
import type { ModelProviderGroup } from '@deepseek-ai/dsh-api-settings-controller/types'
import type { ModelSelection } from '@deepseek-ai/dsh-api-session-controller/types'
import type { TeamProjection } from '@deepseek-ai/dsh-agent-team/client'
import type { ComponentProps } from 'react'
import type { ModelDirectoryState } from '../src/client/directory.ts'
import { ModelSelect } from '../src/client/ModelSelect.tsx'
import { SubagentModelLabel } from '../src/client/SubagentModelLabel.tsx'
import { en, zh } from '../src/client/locales.ts'

afterEach(cleanup)

const GROUPS: readonly ModelProviderGroup[] = [{
  id: 'deepseek-official',
  name: 'DeepSeek',
  models: [
    { id: 'deepseek-v4-flash', name: 'DeepSeek-V4-Flash' },
    { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro' },
  ],
}, {
  id: 'deepseek-account',
  name: 'DeepSeek Account',
  models: [{ id: 'account-model', name: 'Account Model' }],
}]

function state(
  used: ModelSelection | null,
  groups: readonly ModelProviderGroup[] = GROUPS,
): ModelDirectoryState {
  return {
    current: used,
    used,
    routable: used === null ? null : true,
    groups,
    failures: [],
    status: 'ready',
    pending: null,
    error: null,
  }
}

function label(used: ModelSelection | null, groups: readonly ModelProviderGroup[] = GROUPS) {
  return <SubagentModelLabel state={state(used, groups)} t={makeTranslate(zh)} />
}

describe('SubagentModelLabel', () => {
  it('names the provider and model the child request used, from the shared catalog', () => {
    render(label({ provider: 'deepseek-official', model: 'deepseek-v4-pro' }))
    const element = screen.getByText('DeepSeek-V4-Pro').closest('[data-subagent-model]')!
    expect(element.textContent).toBe('DeepSeek·DeepSeek-V4-Pro')
    expect(element.getAttribute('data-provider-id')).toBe('deepseek-official')
    expect(element.getAttribute('data-model-id')).toBe('deepseek-v4-pro')
    expect(element.getAttribute('title')).toBe(zh['subagentModel.hint'])
  })

  it('localizes the account provider heading like the composer and /model popup', () => {
    render(<SubagentModelLabel state={state({ provider: 'deepseek-account', model: 'account-model' })} t={makeTranslate(en)} />)
    expect(screen.getByText('Account Model').closest('[data-subagent-model]')!.textContent)
      .toBe('DeepSeek Account·Account Model')
  })

  it('falls back to recorded ids when the provider and model left the catalog', () => {
    render(label({ provider: 'removed-provider', model: 'removed-model' }))
    expect(screen.getByText('removed-model').closest('[data-subagent-model]')!.textContent)
      .toBe('removed-provider·removed-model')
  })

  it('keeps a known provider but no catalog name for an unknown model', () => {
    render(label({ provider: 'deepseek-official', model: 'retired-model' }))
    const element = screen.getByText('retired-model').closest('[data-subagent-model]')!
    expect(element.textContent).toBe('DeepSeek·retired-model')
    expect(screen.getByText('DeepSeek')).toBeTruthy()
  })

  it('renders the provider alone when only a provider was recorded', () => {
    render(label({ provider: 'deepseek-official', model: '' }))
    const element = screen.getByText('DeepSeek').closest('[data-subagent-model]')!
    expect(element.textContent).toBe('DeepSeek')
    expect(element.getAttribute('data-model-id')).toBeNull()
  })

  it('renders nothing for a child that has not recorded a model request yet', () => {
    render(label(null))
    expect(screen.queryByText('DeepSeek')).toBeNull()
    expect(document.querySelector('[data-subagent-model]')).toBeNull()
  })

  it('renders nothing when the recorded route carries no provider', () => {
    render(label({ provider: '', model: 'deepseek-v4-flash' }))
    expect(document.querySelector('[data-subagent-model]')).toBeNull()
  })

  it('follows a route change and keeps sessions isolated', () => {
    const first = createSnapshotStore<ModelDirectoryState>(state({ provider: 'deepseek-official', model: 'deepseek-v4-flash' }))
    const second = createSnapshotStore<ModelDirectoryState>(state({ provider: 'deepseek-account', model: 'account-model' }))
    function Seats() {
      const one = useSeatState(first)
      const two = useSeatState(second)
      return (
        <>
          <SubagentModelLabel state={one} t={makeTranslate(zh)} />
          <SubagentModelLabel state={two} t={makeTranslate(zh)} />
        </>
      )
    }
    render(<Seats />)
    const labels = () => Array.from(document.querySelectorAll('[data-subagent-model]')).map(node => node.textContent)
    expect(labels()).toEqual(['DeepSeek·DeepSeek-V4-Flash', 'DeepSeek 账号·Account Model'])
    act(() => { first.set({ ...first.getSnapshot(), used: { provider: 'deepseek-official', model: 'deepseek-v4-pro' } }) })
    expect(labels()).toEqual(['DeepSeek·DeepSeek-V4-Pro', 'DeepSeek 账号·Account Model'])
  })
})

/** The observable slice both a directory store and the seat need. */
type DirectoryStore = {
  subscribe: (listener: () => void) => () => void
  getSnapshot: () => ModelDirectoryState
}

/** Subscribe one pure label to a directory store the way the seat does. */
function useSeatState(store: DirectoryStore): ModelDirectoryState {
  return useSyncExternalStore(store.subscribe, store.getSnapshot)
}

type SeatProps = ComponentProps<typeof ModelSelect>

const renderFallback: SeatProps['renderSlot'] = (_name, _owner, options) => options?.fallback ?? null

function seat(available: boolean, store: DirectoryStore): SeatProps {
  return {
    ...responsiveHooks(),
    locked: false,
    available,
    directory: store,
    load: vi.fn(),
    resolveText: (text: string | { en: string; zh?: string }) => typeof text === 'string' ? text : text.en,
    select: vi.fn(async () => ({ ok: true as const, value: undefined })),
    t: makeTranslate(zh),
    renderSlot: renderFallback,
    useProjection: (_key: 'agentTeam', select?: (value: TeamProjection | undefined) => unknown) =>
      select === undefined ? undefined : select(undefined),
  } as unknown as SeatProps
}

describe('the composer model seat', () => {
  it('shows the read-only subagent route in place of an interactive control', () => {
    const store = createSnapshotStore<ModelDirectoryState>(state({ provider: 'deepseek-official', model: 'deepseek-v4-pro' }))
    render(<ModelSelect {...seat(false, store)} />)
    expect(document.querySelector('[data-subagent-model]')?.textContent).toBe('DeepSeek·DeepSeek-V4-Pro')
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('renders nothing for an addressed subagent seat without a recorded request', () => {
    const store = createSnapshotStore<ModelDirectoryState>(state(null))
    render(<ModelSelect {...seat(false, store)} />)
    expect(document.querySelector('[data-subagent-model]')).toBeNull()
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('leaves the main session interactive seat unchanged, even with a recorded route', () => {
    const store = createSnapshotStore<ModelDirectoryState>(state({ provider: 'deepseek-official', model: 'deepseek-v4-pro' }))
    render(<ModelSelect {...seat(true, store)} />)
    expect(screen.getByRole('button')).toBeTruthy()
    expect(document.querySelector('[data-subagent-model]')).toBeNull()
  })

  it('reacts to a recorded route change through the shared directory', () => {
    const store = createSnapshotStore<ModelDirectoryState>(state({ provider: 'deepseek-official', model: 'deepseek-v4-flash' }))
    render(<ModelSelect {...seat(false, store)} />)
    expect(document.querySelector('[data-subagent-model]')?.textContent).toBe('DeepSeek·DeepSeek-V4-Flash')
    act(() => { store.set(state({ provider: 'deepseek-official', model: 'deepseek-v4-pro' })) })
    expect(document.querySelector('[data-subagent-model]')?.textContent).toBe('DeepSeek·DeepSeek-V4-Pro')
  })
})
