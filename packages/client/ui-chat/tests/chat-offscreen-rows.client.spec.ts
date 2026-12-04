/**
 * Offscreen flow rows skip layout and paint. jsdom has no layout, so these read
 * the declarations that let the browser skip a row below the viewport, and the
 * containment they must not grow into: the inline axis, collapsed and empty
 * Seats, and the running status.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const read = (name: string): string =>
  readFileSync(fileURLToPath(new URL(`../src/client/chat/${name}`, import.meta.url)), 'utf8')

const declarationsFrom = (source: string, selector: string): string[] => {
  const declarationText = source.replace(/\/\*[\s\S]*?\*\//g, ' ')
  const rule = new RegExp(`(?:^|[{}])\\s*${selector.replace(/[.[\]():*+^$\\]/g, '\\$&')}\\s*\\{([^{}]*)\\}`).exec(declarationText)
  if (rule === null) throw new Error(`no \`${selector}\` rule`)
  return (rule[1] ?? '').split(';').map(part => part.trim()).filter(Boolean)
}

/** Selectors of every rule declaring `property`, with comments removed. */
const selectorsDeclaring = (source: string, property: string): string[] => {
  const declarationText = source.replace(/\/\*[\s\S]*?\*\//g, ' ')
  const selectors: string[] = []
  for (const match of declarationText.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const body = match[2] ?? ''
    if (new RegExp(`(?:^|;)\\s*${property}\\s*:`).test(body)) selectors.push((match[1] ?? '').trim())
  }
  return selectors
}

const css = read('ChatView.module.css')
const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, ' ')

describe('Offscreen flow rows', () => {
  it('skip layout and paint below the viewport through the block axis only', () => {
    // The row keeps its place in the flow at the block size it last rendered;
    // 800px covers a row that has never been on screen. Inline size is left
    // alone, so a skipped row is exactly as wide as a rendered one.
    expect(declarationsFrom(css, '.flowItem:not([hidden])')).toEqual(expect.arrayContaining([
      'content-visibility: auto',
      'contain-intrinsic-block-size: auto 800px',
    ]))
  })

  it('never constrain the inline axis with a two-axis shorthand', () => {
    // `contain-intrinsic-size` sets both axes from one value; a row would then
    // lay out at that width instead of the column's, changing line breaking.
    expect(withoutComments).not.toMatch(/contain-intrinsic-size\s*:/)
    expect(withoutComments).not.toMatch(/contain-intrinsic-inline-size\s*:/)
    expect(withoutComments).not.toMatch(/contain-intrinsic-width\s*:/)
  })

  it('apply to flow rows alone', () => {
    expect(selectorsDeclaring(css, 'content-visibility')).toEqual(['.flowItem:not([hidden])'])
  })

  it('leave collapsed rows on the UA rule that keeps their searchable box', () => {
    // `hidden="until-found"` is the UA's `content-visibility: hidden`; an
    // unconditional `content-visibility: auto` here would un-collapse the row.
    const hiddenRows = '.flowItem:is(:empty, :has(> [data-slot="conversation.chat.node"]:empty))'
    expect(declarationsFrom(css, hiddenRows)).toEqual(expect.arrayContaining(['height: 0']))
    expect(declarationsFrom(css, hiddenRows)).not.toEqual(expect.arrayContaining(['content-visibility: auto']))
  })

  it('leave the running status rendering', () => {
    expect(selectorsDeclaring(css, 'content-visibility')).not.toContain('.running')
    expect(declarationsFrom(css, '.running')).not.toEqual(expect.arrayContaining(['content-visibility: auto']))
  })
})
