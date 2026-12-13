/**
 * The `includeOwn` restriction option and `catalog()` on the scoped tool
 * registry: a scope's own contributions stay exempt from its restriction
 * unless the filter opts into own admission, and the catalog lists every
 * registered name before restrictions.
 */
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { describe, expect, expectTypeOf, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { bindScopeParent, createScope } from '@deepseek-ai/dsh-scope'
import type { Scope } from '@deepseek-ai/dsh-scope'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { Agent } from '@deepseek-ai/dsh-agent'

import { brandString } from '@deepseek-ai/dsh-brand'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'

const testToolSignal = new AbortController().signal

/** Mount the registry (with its systemPrompt dependency) on a fresh context. */
async function mount(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt, {})
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  return ctx
}

/** Mint a scope whose key doubles as a minimal Agent-like object. */
async function mintAgentScope(ctx: Context, name: string): Promise<{ scope: Scope; key: Agent }> {
  const key = { id: name as SessionId } as Agent
  let scope!: Scope
  await ctx.plugin(Object.assign((inner: Context) => { scope = createScope(inner, key) },
    { inject: ['tools', 'systemPrompt'] }))
  return { scope, key }
}

/** Mint a child scope parented to `parentKey`, as a subagent's creation window does. */
async function mintChild(ctx: Context, parentKey: Agent, name: string): Promise<{ scope: Scope; key: Agent }> {
  const key = { id: name as SessionId } as Agent
  bindScopeParent(key, parentKey)
  let scope!: Scope
  await ctx.plugin(Object.assign((inner: Context) => { scope = createScope(inner, key) },
    { inject: ['tools', 'systemPrompt'] }))
  return { scope, key }
}

function tool(name: string, reply = `ran:${name}`): ToolDefinition {
  return {
    name,
    description: `tool ${name}`,
    parameters: { type: 'object', properties: {} },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value as string }],
    },
    execute: (): Promise<string> => Promise.resolve(reply),
  }
}

async function run(ctx: Context, name: string, agent?: Agent): Promise<string> {
  const result = await executeToolFixture(ctx, {
    signal: testToolSignal,
    callId: brandString<ToolCallId>('c1'),
    name,
    arguments: {},
    ...agent ? { agent } : {},
  })
  const first = result.content[0]
  return first?.type === 'text' ? first.text : JSON.stringify(result.content)
}

/** The names `catalog()` lists for one scope. */
function catalogNames(ctx: Context, scope?: Agent): string[] {
  return ctx.tools.catalog(scope).map(definition => definition.name).sort()
}

describe('restrict() with includeOwn', () => {
  it('keeps own tools exempt from default restrictions and lists masked tools in catalog()', async () => {
    const ctx = await mount()
    const { scope, key } = await mintAgentScope(ctx, 'a')
    ctx.tools.register(tool('read'))
    ctx.tools.register(tool('bash'))
    scope.ctx.tools.register(tool('local'))
    scope.ctx.tools.restrict({ allow: ['read'] })

    expect(ctx.tools.getAll(key).map(t => t.name).sort()).toEqual(['local', 'read'])
    expect(await run(ctx, 'local', key)).toBe('ran:local')
    expect(await run(ctx, 'bash', key)).toBe('Error: unknown tool "bash"')
    expect(() => scope.ctx.tools.restrict({ allow: ['local'] })).toThrow(/unknown inherited tool "local"/)
    expect(catalogNames(ctx, key)).toEqual(['bash', 'local', 'read'])
  })

  it('admits only listed own and inherited tools with includeOwn: true', async () => {
    const ctx = await mount()
    const parent = await mintAgentScope(ctx, 'parent')
    parent.scope.ctx.tools.register(tool('ancestor'))
    const child = await mintChild(ctx, parent.key, 'child')
    ctx.tools.register(tool('read'))
    ctx.tools.register(tool('bash'))
    child.scope.ctx.tools.register(tool('capture'))
    child.scope.ctx.tools.register(tool('heartbeat'))
    child.scope.ctx.tools.restrict({ allow: ['ancestor', 'capture'], includeOwn: true })

    expect(ctx.tools.getAll(child.key).map(t => t.name).sort()).toEqual(['ancestor', 'capture'])
    expect(await run(ctx, 'ancestor', child.key)).toBe('ran:ancestor')
    expect(await run(ctx, 'capture', child.key)).toBe('ran:capture')
    expect(await run(ctx, 'bash', child.key)).toBe('Error: unknown tool "bash"')
    expect(await run(ctx, 'heartbeat', child.key)).toBe('Error: unknown tool "heartbeat"')
    expect(catalogNames(ctx, child.key)).toEqual(['ancestor', 'bash', 'capture', 'heartbeat', 'read'])
  })

  it('lets includeOwn: true deny an own tool and restores it on dispose', async () => {
    const ctx = await mount()
    const { scope, key } = await mintAgentScope(ctx, 'a')
    ctx.tools.register(tool('read'))
    scope.ctx.tools.register(tool('capture'))
    const lift = scope.ctx.tools.restrict({ deny: ['capture'], includeOwn: true })

    expect(ctx.tools.getAll(key).map(t => t.name)).toEqual(['read'])
    expect(await run(ctx, 'capture', key)).toBe('Error: unknown tool "capture"')
    expect(catalogNames(ctx, key)).toEqual(['capture', 'read'])
    lift()
    expect(ctx.tools.getAll(key).map(t => t.name).sort()).toEqual(['capture', 'read'])
    expect(await run(ctx, 'capture', key)).toBe('ran:capture')
  })

  it('hides a later own registration behind an existing includeOwn allow-list', async () => {
    const ctx = await mount()
    const { scope, key } = await mintAgentScope(ctx, 'a')
    ctx.tools.register(tool('read'))
    scope.ctx.tools.register(tool('capture'))
    const lift = scope.ctx.tools.restrict({ allow: ['capture', 'read'], includeOwn: true })
    scope.ctx.tools.register(tool('later'))

    expect(ctx.tools.getAll(key).map(t => t.name).sort()).toEqual(['capture', 'read'])
    expect(await run(ctx, 'later', key)).toBe('Error: unknown tool "later"')
    expect(catalogNames(ctx, key)).toEqual(['capture', 'later', 'read'])
    lift()
    expect(ctx.tools.getAll(key).map(t => t.name).sort()).toEqual(['capture', 'later', 'read'])
  })

  it('keeps a descendant\'s own registrations outside an ancestor includeOwn filter', async () => {
    // includeOwn names the contributions of the scope that declares the
    // filter; a descendant still answers through the tools it registers itself.
    const ctx = await mount()
    ctx.tools.register(tool('global'))
    const parent = await mintAgentScope(ctx, 'parent')
    parent.scope.ctx.tools.register(tool('ancestor'))
    parent.scope.ctx.tools.restrict({ allow: ['ancestor'], includeOwn: true })
    const child = await mintChild(ctx, parent.key, 'child')
    child.scope.ctx.tools.register(tool('report'))

    expect(ctx.tools.getAll(child.key).map(t => t.name).sort()).toEqual(['ancestor', 'report'])
    expect(await run(ctx, 'report', child.key)).toBe('ran:report')
    expect(await run(ctx, 'ancestor', child.key)).toBe('ran:ancestor')
    // The ancestor's allow-list still filters every tool the child inherits.
    expect(await run(ctx, 'global', child.key)).toBe('Error: unknown tool "global"')
    expect(catalogNames(ctx, child.key)).toEqual(['ancestor', 'global', 'report'])
    // And it still admits the ancestor's own registrations by name.
    expect(ctx.tools.getAll(parent.key).map(t => t.name)).toEqual(['ancestor'])
  })

  it('keeps sibling agents\' own registrations isolated', async () => {
    const ctx = await mount()
    const parent = await mintAgentScope(ctx, 'parent')
    parent.scope.ctx.tools.register(tool('shared'))
    parent.scope.ctx.tools.restrict({ allow: ['shared'], includeOwn: true })
    const first = await mintChild(ctx, parent.key, 'first')
    const second = await mintChild(ctx, parent.key, 'second')
    first.scope.ctx.tools.register(tool('first-only'))
    second.scope.ctx.tools.register(tool('second-only'))

    expect(ctx.tools.getAll(first.key).map(t => t.name).sort()).toEqual(['first-only', 'shared'])
    expect(ctx.tools.getAll(second.key).map(t => t.name).sort()).toEqual(['second-only', 'shared'])
    expect(await run(ctx, 'first-only', first.key)).toBe('ran:first-only')
    expect(await run(ctx, 'second-only', first.key)).toBe('Error: unknown tool "second-only"')
    expect(await run(ctx, 'second-only', second.key)).toBe('ran:second-only')
    expect(ctx.tools.getAll(parent.key).map(t => t.name)).toEqual(['shared'])
  })

  it('rejects an unknown allow name under includeOwn and keeps run_code reserved', async () => {
    const ctx = await mount()
    const { scope } = await mintAgentScope(ctx, 'a')
    ctx.tools.register(tool('read'))
    scope.ctx.tools.register(tool('local'))
    expect(() => scope.ctx.tools.restrict({ allow: ['ghost'], includeOwn: true }))
      .toThrow(/unknown tool "ghost"; known tools: local, read/)
    expect(() => scope.ctx.tools.restrict({ deny: ['run_code'], includeOwn: true }))
      .toThrow(/reserved PTC program entry/)
  })
})

describe('catalog()', () => {
  it('includes masked registrations without granting execution', async () => {
    const ctx = await mount()
    const { scope, key } = await mintAgentScope(ctx, 'a')
    ctx.tools.register(tool('read'))
    ctx.tools.register(tool('bash'))
    scope.ctx.tools.register(tool('capture'))
    scope.ctx.tools.restrict({ allow: ['capture', 'read'], includeOwn: true })

    expect(catalogNames(ctx, key)).toEqual(['bash', 'capture', 'read'])
    expect(await run(ctx, 'bash', key)).toBe('Error: unknown tool "bash"')
    expect(await run(ctx, 'capture', key)).toBe('ran:capture')
  })

  it('projects catalog() entries onto the model-facing schema fields', async () => {
    const ctx = await mount()
    const { scope, key } = await mintAgentScope(ctx, 'a')
    const parameters = { type: 'object', properties: { target: { type: 'string' } } }
    scope.ctx.tools.register({
      ...tool('presented'),
      parameters,
      presentCall: () => undefined,
      presentResult: () => undefined,
      projectContent: () => undefined,
      finalizeContent: () => undefined,
      isConcurrencySafe: () => true,
    })

    const [entry] = ctx.tools.catalog(key)
    expectTypeOf(entry!).toEqualTypeOf<ToolSchema>()
    expect(entry).toStrictEqual({ name: 'presented', description: 'tool presented', parameters })
    expect(Object.keys(entry!).sort()).toEqual(['description', 'name', 'parameters'])
    expect(entry).not.toHaveProperty('execute')
    expect(entry).not.toHaveProperty('output')
    expect(entry).not.toHaveProperty('presentCall')
    expect(entry).not.toHaveProperty('presentResult')

    ;(entry!.parameters as { properties?: unknown }).properties = { injected: { type: 'string' } }
    expect(parameters.properties).toEqual({ target: { type: 'string' } })
    expect(ctx.tools.get('presented', key)?.parameters).toEqual({ type: 'object', properties: { target: { type: 'string' } } })
    expect(await run(ctx, 'presented', key)).toBe('ran:presented')
  })

  it('keeps only the nearest definition for a duplicate name', async () => {
    const ctx = await mount()
    const { scope, key } = await mintAgentScope(ctx, 'a')
    ctx.tools.register(tool('shadow', 'global-shadow'))
    scope.ctx.tools.register({ ...tool('shadow', 'own-shadow'), description: 'own shadow' })

    expect(ctx.tools.catalog(key).filter(t => t.name === 'shadow')).toHaveLength(1)
    expect(ctx.tools.catalog(key).find(t => t.name === 'shadow')?.description).toBe('own shadow')
    expect(ctx.tools.catalog().find(t => t.name === 'shadow')?.description).toBe('tool shadow')
    expect(await run(ctx, 'shadow', key)).toBe('own-shadow')
  })

  it('keeps inherited names restrictable when an own tool has the same name', async () => {
    const ctx = await mount()
    const { scope, key } = await mintAgentScope(ctx, 'a')
    ctx.tools.register(tool('shadow', 'global-shadow'))
    ctx.tools.register(tool('bash', 'global-bash'))
    scope.ctx.tools.register(tool('shadow', 'own-shadow'))
    scope.ctx.tools.register(tool('local', 'own-local'))

    const lift = scope.ctx.tools.restrict({ allow: ['shadow'] })

    expect(ctx.tools.getAll(key).map(t => t.name).sort()).toEqual(['local', 'shadow'])
    expect(ctx.tools.get('shadow', key)?.description).toBe('tool shadow')
    expect(await run(ctx, 'shadow', key)).toBe('own-shadow')
    expect(await run(ctx, 'local', key)).toBe('own-local')
    expect(await run(ctx, 'bash', key)).toBe('Error: unknown tool "bash"')
    expect(catalogNames(ctx, key)).toEqual(['bash', 'local', 'shadow'])
    expect(ctx.tools.catalog(key).find(t => t.name === 'shadow')?.description).toBe('tool shadow')
    lift()
    expect(() => scope.ctx.tools.restrict({ allow: ['local'] }))
      .toThrow(/unknown inherited tool "local"; known inherited tools: bash, shadow/)
    expect(() => scope.ctx.tools.restrict({ allow: ['local', 'shadow'], includeOwn: true }))
      .not.toThrow()
  })

  it('keeps run_code out of registration and restrictions', async () => {
    const ctx = await mount()
    const { scope, key } = await mintAgentScope(ctx, 'a')
    ctx.tools.register(tool('read'))

    expect(() => ctx.tools.register(tool('run_code')))
      .toThrow(/tool name "run_code" is reserved.*cannot be registered/)
    expect(() => scope.ctx.tools.restrict({ deny: ['run_code'] }))
      .toThrow(/cannot name reserved PTC program entry/)
    expect(() => scope.ctx.tools.restrict({ deny: ['run_code'], includeOwn: true }))
      .toThrow(/cannot name reserved PTC program entry/)
    expect(catalogNames(ctx, key)).toEqual(['read'])
  })
})
