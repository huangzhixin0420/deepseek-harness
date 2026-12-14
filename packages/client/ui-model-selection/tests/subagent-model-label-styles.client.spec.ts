/**
 * Narrow composer-row CSS contract for the subagent model label.
 *
 * jsdom evaluates neither container queries nor the row's width, so the
 * stylesheet itself is the contract: a phone-width composer row must keep the
 * model name visible — dropping only the passive icon, provider, and separator
 * — while desktop keeps provider and model with ellipsis. The regression this
 * guards against is a `display: none` on the label (or its model half) at
 * narrow widths, which made the actual model disappear on phones.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const css = readFileSync(fileURLToPath(new URL('../src/client/SubagentModelLabel.module.css', import.meta.url)), 'utf8')
/** Comment bodies blanked so prose about hiding is not parsed as a declaration. */
const rules = css.replace(/\/\*[\s\S]*?\*\//g, text => ' '.repeat(text.length))

interface Rule {
  selectors: string[]
  body: string
}

/** Flat rules of one stylesheet region; the enclosing at-rule is matched separately. */
function parseRules(source: string): Rule[] {
  const parsed: Rule[] = []
  for (const match of source.matchAll(/(?:^|\n)[ \t]*([^@{} \t\n][^{}]*?)\s*\{([^}]*)\}/g)) {
    const selectors = (match[1] ?? '').split(',').map(selector => selector.trim()).filter(Boolean)
    parsed.push({ selectors, body: match[2] ?? '' })
  }
  return parsed
}

/** Declarations of every rule whose selector list contains exactly this selector. */
function declarations(source: string, selector: string): string[] {
  return parseRules(source)
    .filter(rule => rule.selectors.includes(selector))
    .map(rule => rule.body)
}

const HIDING = /(?:display:\s*none|visibility:\s*hidden)/

const narrow = /@container \(max-width: 540px\) \{([\s\S]*?)\n\}/.exec(rules)?.[1]
if (narrow === undefined) throw new Error('SubagentModelLabel.module.css exposes no narrow composer-row container rule')

describe('subagent model label narrow composer-row contract', () => {
  it('keeps the model name visible at phone width', () => {
    const model = declarations(narrow, '.model')
    expect(model).not.toHaveLength(0)
    expect(model.every(body => !HIDING.test(body))).toBe(true)
    // The name takes the width the dropped qualifiers left behind.
    expect(model.join('\n')).toMatch(/flex:\s*1 1 auto/)
    expect(declarations(narrow, '.label').every(body => !HIDING.test(body))).toBe(true)
  })

  it('never hides the label or its model half in any rule', () => {
    for (const selector of ['.label', '.model']) {
      const bodies = declarations(rules, selector)
      expect(bodies).not.toHaveLength(0)
      expect(bodies.filter(body => HIDING.test(body))).toEqual([])
    }
  })

  it('drops only the passive qualifiers at phone width', () => {
    for (const selector of ['.icon', '.provider', '.separator']) {
      const bodies = declarations(narrow, selector)
      expect(bodies).toHaveLength(1)
      expect(bodies[0]).toMatch(/display:\s*none/)
    }
  })

  it('bounds the narrow label and lets it shrink inside the composer row', () => {
    const label = declarations(narrow, '.label').join('\n')
    expect(label).toMatch(/max-width:\s*168px/)
    // A percentage or automatic minimum width would refuse to shrink and push the name out.
    expect(label).not.toMatch(/width:\s*100%|min-width:\s*auto/)
  })

  it('keeps the desktop provider-and-model rule with ellipsis', () => {
    const label = declarations(rules, '.label')[0] ?? ''
    expect(label).toMatch(/max-width:\s*240px/)
    expect(label).toMatch(/min-width:\s*0/)
    expect(label).toMatch(/overflow:\s*hidden/)
    const provider = declarations(rules, '.provider')[0] ?? ''
    expect(provider).not.toMatch(HIDING)
    const model = declarations(rules, '.model')[0] ?? ''
    expect(model).toMatch(/text-overflow:\s*ellipsis/)
    expect(model).toMatch(/min-width:\s*0/)
  })
})
