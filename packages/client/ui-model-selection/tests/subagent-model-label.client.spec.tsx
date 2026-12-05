// @vitest-environment jsdom
/**
 * The child session header's read-only model label. It must name the route the
 * subagent's latest recorded request actually used, from the Session's own
 * directory, and never invent one: a child that has not run yet, a model that
 * left the catalog, and the parent session all stay honest.
 */
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { bindSnapshotSelector, makeTranslate, sessionSnapshot } from '@deepseek-ai/dsh-client-test-runtime'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ModelProviderGroup, ModelSelection } from '@deepseek-ai/dsh-api-session-controller/types'
import type { ModelDirectoryState } from '../src/client/directory.ts'
import { SubagentModelLabel } from '../src/client/SubagentModelLabel.tsx'
import type { SubagentModelLabelProps } from '../src/client/SubagentModelLabel.tsx'
import { en, zh } from '../src/client/locales.ts'

afterEach(cleanup)

const PARENT = SessionId('parent')
const CHILD = SessionId('child')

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

function directory(used: ModelSelection | null, groups: readonly ModelProviderGroup[] = GROUPS): SnapshotStore<ModelDirectoryState> {
  return createSnapshotStore<ModelDirectoryState>({
    current: used,
    used,
    routable: used === null ? null : true,
    groups,
    failures: [],
    status: 'ready',
    pending: null,
    error: null,
  })
}

function props(
  store: SnapshotStore<ModelDirectoryState>,
  options: { subagent?: boolean; locale?: typeof zh } = {},
): SubagentModelLabelProps {
  const snapshot = {
    ...sessionSnapshot(CHILD),
    subagent: options.subagent === false ? null : {
      address: { parentSessionId: PARENT, childSessionId: CHILD, mode: 'continuable' as const },
    },
  }
  return {
    sessionId: CHILD,
    t: makeTranslate(options.locale ?? zh),
    useSession: (select: (value: typeof snapshot) => unknown) => select(snapshot),
    useDirectory: bindSnapshotSelector(store),
  } as unknown as SubagentModelLabelProps
}

describe('SubagentModelLabel', () => {
  it('names the provider and model the child request used, from the shared catalog', () => {
    render(<SubagentModelLabel {...props(directory({ provider: 'deepseek-official', model: 'deepseek-v4-pro' }))} />)
    const label = screen.getByText('DeepSeek-V4-Pro').closest('[data-subagent-model]')!
    expect(label.textContent).toBe('DeepSeek·DeepSeek-V4-Pro')
    expect(label.getAttribute('data-provider-id')).toBe('deepseek-official')
    expect(label.getAttribute('data-model-id')).toBe('deepseek-v4-pro')
    expect(label.getAttribute('title')).toBe(zh['subagentModel.hint'])
  })

  it('localizes the account provider heading like the composer and /model popup', () => {
    render(<SubagentModelLabel {...props(
      directory({ provider: 'deepseek-account', model: 'account-model' }, GROUPS),
      { locale: en },
    )} />)
    expect(screen.getByText('Account Model').closest('[data-subagent-model]')!.textContent)
      .toBe('DeepSeek Account·Account Model')
  })

  it('falls back to recorded ids when the provider and model left the catalog', () => {
    render(<SubagentModelLabel {...props(directory({ provider: 'removed-provider', model: 'removed-model' }))} />)
    expect(screen.getByText('removed-model').closest('[data-subagent-model]')!.textContent)
      .toBe('removed-provider·removed-model')
  })

  it('keeps a known provider but no catalog name for an unknown model', () => {
    render(<SubagentModelLabel {...props(directory({ provider: 'deepseek-official', model: 'retired-model' }))} />)
    const label = screen.getByText('retired-model').closest('[data-subagent-model]')!
    expect(label.textContent).toBe('DeepSeek·retired-model')
    expect(screen.getByText('DeepSeek')).toBeTruthy()
  })

  it('renders the provider alone when only a provider was recorded', () => {
    render(<SubagentModelLabel {...props(directory({ provider: 'deepseek-official', model: '' }))} />)
    const label = screen.getByText('DeepSeek').closest('[data-subagent-model]')!
    expect(label.textContent).toBe('DeepSeek')
    expect(label.getAttribute('data-model-id')).toBeNull()
  })

  it('renders nothing for a child that has not recorded a model request yet', () => {
    render(<SubagentModelLabel {...props(directory(null))} />)
    expect(screen.queryByText('DeepSeek')).toBeNull()
    expect(document.querySelector('[data-subagent-model]')).toBeNull()
  })

  it('renders nothing when the recorded route carries no provider', () => {
    render(<SubagentModelLabel {...props(directory({ provider: '', model: 'deepseek-v4-flash' }))} />)
    expect(document.querySelector('[data-subagent-model]')).toBeNull()
  })

  it('leaves the parent session header unchanged, even with a recorded route', () => {
    render(<SubagentModelLabel {...props(
      directory({ provider: 'deepseek-official', model: 'deepseek-v4-flash' }),
      { subagent: false },
    )} />)
    expect(document.querySelector('[data-subagent-model]')).toBeNull()
  })

  it('follows a route change from the same directory, keeping sessions isolated', () => {
    const first = directory({ provider: 'deepseek-official', model: 'deepseek-v4-flash' })
    const second = directory({ provider: 'deepseek-account', model: 'account-model' })
    render(
      <>
        <SubagentModelLabel {...props(first)} />
        <SubagentModelLabel {...props(second)} />
      </>,
    )
    const labels = () => Array.from(document.querySelectorAll('[data-subagent-model]')).map(node => node.textContent)
    expect(labels()).toEqual(['DeepSeek·DeepSeek-V4-Flash', 'DeepSeek 账号·Account Model'])
    act(() => { first.set({ ...first.getSnapshot(), used: { provider: 'deepseek-official', model: 'deepseek-v4-pro' } }) })
    expect(labels()).toEqual(['DeepSeek·DeepSeek-V4-Pro', 'DeepSeek 账号·Account Model'])
  })
})
