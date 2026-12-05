/**
 * Flow rows keep their real box while off screen. jsdom has no layout, so this
 * contract reads the stylesheet: no rule may skip layout or paint for a flow
 * row, because a substituted block size changes the column's `scrollHeight`
 * and makes scroll anchoring jump while a reader pages through a long session.
 * The retained constraints cover the inline axis, collapsed and empty Seats,
 * the flow-item identity boundary, and the running status.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const read = (name: string): string =>
  readFileSync(fileURLToPath(new URL(`../src/client/chat/${name}`, import.meta.url)), 'utf8')

const withoutComments = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, ' ')

interface Rule {
  selector: string
  declarations: string[]
}

const rules = (source: string): Rule[] => {
  const rules: Rule[] = []
  for (const match of withoutComments(source).matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const declarations = (match[2] ?? '').split(';').map(part => part.trim()).filter(Boolean)
    rules.push({ selector: (match[1] ?? '').trim(), declarations })
  }
  return rules
}

const declarationsFrom = (source: string, selector: string): string[] => {
  const rule = rules(source).find(candidate => candidate.selector === selector)
  if (rule === undefined) throw new Error(`no \`${selector}\` rule`)
  return rule.declarations
}

/** Selectors of every rule declaring `property`, with comments removed. */
const selectorsDeclaring = (source: string, property: string): string[] =>
  rules(source)
    .filter(rule => rule.declarations.some(declaration => new RegExp(`^${property}\\s*:`).test(declaration)))
    .map(rule => rule.selector)

const css = read('ChatView.module.css')

/** Every containment property that substitutes a size for real layout, both axes. */
const OFFSCREEN_PROPERTIES = [
  'content-visibility',
  'contain-intrinsic-block-size',
  'contain-intrinsic-inline-size',
  'contain-intrinsic-size',
  'contain-intrinsic-width',
  'contain-intrinsic-height',
]

describe('Offscreen flow rows', () => {
  it('keep real layout instead of estimating an off-screen block size', () => {
    // An estimated block size is swapped for the measured one as a row enters
    // or leaves the viewport. That delta moves every row below it, so the
    // column's scrollHeight and the reader's anchor jump on a long session.
    const flowRows = rules(css).filter(rule => rule.selector.includes('flowItem'))
    expect(flowRows.length).toBeGreaterThan(0)
    for (const rule of flowRows) {
      for (const declaration of rule.declarations) {
        expect(declaration, `${rule.selector} must not skip off-screen layout`).not.toMatch(/^(?:content-visibility|contain-intrinsic-[a-z-]+)\s*:/)
      }
    }
  })

  it('never declare off-screen containment anywhere in the chat stylesheet', () => {
    for (const property of OFFSCREEN_PROPERTIES) {
      expect(selectorsDeclaring(css, property)).toEqual([])
    }
  })

  it('keep the flow-item identity boundary', () => {
    // The row stays the neutral measurement/mount unit for a virtualizer that
    // never changes the column gap.
    expect(declarationsFrom(css, '.flowItem')).toEqual(['min-width: 0'])
  })

  it('never constrain the inline axis with a two-axis shorthand', () => {
    // `contain-intrinsic-size` sets both axes from one value; a row would then
    // lay out at that width instead of the column's, changing line breaking.
    for (const property of ['contain-intrinsic-size', 'contain-intrinsic-inline-size', 'contain-intrinsic-width']) {
      expect(selectorsDeclaring(css, property)).toEqual([])
    }
  })

  it('leave collapsed and empty rows on their zero-height rule', () => {
    // `hidden="until-found"` keeps the UA's own content-visibility: hidden and
    // stays searchable; an unconditional rule here would un-collapse the row.
    const hiddenRows = '.flowItem:is(:empty, :has(> [data-slot="conversation.chat.node"]:empty))'
    expect(declarationsFrom(css, hiddenRows)).toEqual(['height: 0'])
  })

  it('leave the running status rendering', () => {
    expect(selectorsDeclaring(css, 'content-visibility')).not.toContain('.running')
    for (const rule of rules(css).filter(candidate => candidate.selector.includes('.running'))) {
      expect(rule.declarations.some(declaration => /^content-visibility\s*:/.test(declaration))).toBe(false)
    }
  })
})
