// @vitest-environment jsdom
// The cross-mount settled cache is bounded: this file fills it past its limit
// and proves the oldest documents were evicted. It runs in its own module
// graph, so no earlier spec has seeded the cache.
import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MarkdownText } from '../src/client/markdown/MarkdownText.tsx'
import type { MarkdownLabels } from '../src/client/markdown/MarkdownText.tsx'

const parses = vi.hoisted(() => ({ settled: 0 }))

vi.mock('../src/client/markdown/parse.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/client/markdown/parse.ts')>()
  return {
    ...actual,
    parseGfmWithMath: (text: string) => {
      parses.settled += 1
      return actual.parseGfmWithMath(text)
    },
  }
})

afterEach(cleanup)

const LABELS: MarkdownLabels = { code: { copyLabel: '复制', copiedLabel: '复制成功' }, footnotes: '脚注' }
/** Loose bound on the module's 128-entry cache: only the newest entries survive. */
const FILL = 200

const source = (index: number): string => `第 ${index} 条 **消息**。`

/** Render one source and return how many settled parses it cost. */
function mountCost(index: number): number {
  const start = parses.settled
  const view = render(<MarkdownText text={source(index)} labels={LABELS} />)
  view.unmount()
  return parses.settled - start
}

describe('MarkdownText settled render cache bound', () => {
  it('evicts the oldest documents once the cache is full', () => {
    for (let index = 0; index < FILL; index += 1) mountCost(index)

    // Newest entries are still cached.
    expect(mountCost(FILL - 1)).toBe(0)
    expect(mountCost(FILL - 128)).toBe(0)
    // The oldest entry was evicted long before the fill finished.
    expect(mountCost(0)).toBe(1)
    // Refilling the evicted entry cannot evict past the bound either.
    expect(mountCost(FILL - 1)).toBe(0)
  })
})
