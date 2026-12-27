// @vitest-environment jsdom
// Cross-mount reuse of settled Markdown: switching sessions unmounts the whole
// transcript, so a finished reply must re-render from cache when it returns.
// Parse counts are the observable: a hit must not re-parse the source.
import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MarkdownText } from '../src/client/markdown/MarkdownText.tsx'
import type { MarkdownFileMentions, MarkdownLabels, MarkdownPathImages } from '../src/client/markdown/MarkdownText.tsx'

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

/** An equal-content labels object: the cache keys on content, not identity. */
const equalLabels = (): MarkdownLabels => ({ code: { copyLabel: '复制', copiedLabel: '复制成功' }, footnotes: '脚注' })

function settledParses(): number {
  return parses.settled
}

describe('MarkdownText settled render cache', () => {
  it('reuses the rendered elements after an unmount/remount of the whole document', () => {
    const text = '# 标题\n\n一段 **粗体** 文本，含 `inline` 与 [链接](https://example.com)。'
    const start = settledParses()
    const first = render(<MarkdownText text={text} labels={LABELS} />)
    const html = first.container.innerHTML
    expect(settledParses() - start).toBe(1)
    first.unmount()

    const second = render(<MarkdownText text={text} labels={equalLabels()} />)
    expect(settledParses() - start).toBe(1)
    expect(second.container.innerHTML).toBe(html)
    second.unmount()

    // A third mount keeps hitting, so reuse does not spend the entry.
    const third = render(<MarkdownText text={text} labels={equalLabels()} />)
    expect(settledParses() - start).toBe(1)
    expect(third.container.innerHTML).toBe(html)
  })

  it('keys settled entries by textInteractionSource as well as source text', () => {
    const text = '访问 [示例](https://example.com)。'
    const start = settledParses()
    const first = render(<MarkdownText text={text} labels={LABELS} textInteractionSource />)
    first.unmount()

    const second = render(<MarkdownText text={text} labels={LABELS} textInteractionSource={false} />)
    expect(settledParses() - start).toBe(2)
    second.unmount()

    const third = render(<MarkdownText text={text} labels={equalLabels()} textInteractionSource={false} />)
    expect(settledParses() - start).toBe(2)
    third.unmount()
  })

  it('keeps the per-mount image load while reusing the elements', () => {
    const pathImages: MarkdownPathImages = { resolve: () => 'http://127.0.0.1:3080/api/file?path=%2Ftmp%2Fgraph.png' }
    const text = '见 ![示意图](/tmp/graph.png)。'
    const start = settledParses()
    const first = render(<MarkdownText text={text} labels={LABELS} pathImages={pathImages} />)
    const firstSrc = first.container.querySelector('img')?.getAttribute('src')
    expect(firstSrc).toMatch(/[?&]load=\d+$/u)
    first.unmount()

    // The vocabulary has no render state, so the same resolver object still hits.
    const second = render(<MarkdownText text={text} labels={equalLabels()} pathImages={pathImages} />)
    expect(settledParses() - start).toBe(1)
    const secondSrc = second.container.querySelector('img')?.getAttribute('src')
    expect(secondSrc).toMatch(/[?&]load=\d+$/u)
    // Cached elements must not freeze an earlier load tag: a remount refreshes.
    expect(secondSrc).not.toBe(firstSrc)
    expect(secondSrc?.replace(/[?&]load=\d+$/u, '')).toBe(firstSrc?.replace(/[?&]load=\d+$/u, ''))
  })

  it('re-renders when the source differs', () => {
    const start = settledParses()
    const first = render(<MarkdownText text={'第一段 **文本**。'} labels={LABELS} />)
    first.unmount()
    const second = render(<MarkdownText text={'第二段 **文本**。'} labels={LABELS} />)
    expect(settledParses() - start).toBe(2)
    expect(second.container.textContent).toContain('第二段')
  })

  it('re-renders when a localized label differs', () => {
    const text = '引用[^1]\n\n[^1]: 脚注正文'
    const start = settledParses()
    const first = render(<MarkdownText text={text} labels={LABELS} />)
    expect(first.container.querySelector('#footnote-label')?.textContent).toBe('脚注')
    first.unmount()

    const second = render(
      <MarkdownText text={text} labels={{ code: { copyLabel: '复制', copiedLabel: '复制成功' }, footnotes: 'Footnotes' }} />,
    )
    expect(settledParses() - start).toBe(2)
    expect(second.container.querySelector('#footnote-label')?.textContent).toBe('Footnotes')
  })

  it('re-renders when the code-card toolbar labels differ', () => {
    const text = '```\nconst a = 1\n```'
    const withToolbar = (codeLabel: string): MarkdownLabels => ({
      code: {
        copyLabel: '复制', copiedLabel: '复制成功',
        toolbarLabels: { codeLabel, wrapLabel: '自动换行', unwrapLabel: '取消自动换行' },
      },
      footnotes: '脚注',
    })
    const start = settledParses()
    const first = render(<MarkdownText text={text} labels={withToolbar('代码块')} />)
    expect(first.container.textContent).toContain('代码块')
    first.unmount()

    const second = render(<MarkdownText text={text} labels={withToolbar('代码')} />)
    expect(settledParses() - start).toBe(2)
    expect(second.container.textContent).toContain('代码')
    expect(second.container.textContent).not.toContain('代码块')
  })

  it('re-renders when the raw-HTML policy differs', () => {
    const text = '前 <b>raw</b> 后'
    const start = settledParses()
    const literal = render(<MarkdownText text={text} labels={LABELS} />)
    // Raw HTML is literal text, never markup: the tags themselves are visible.
    expect(literal.container.textContent).toBe('前 <b>raw</b> 后')
    literal.unmount()

    const omitted = render(<MarkdownText text={text} labels={LABELS} omitHtml />)
    expect(settledParses() - start).toBe(2)
    expect(omitted.container.textContent).toBe('前 raw 后')
  })

  it('re-renders when the file-mention vocabulary identity differs', () => {
    const text = '打开 `src/index.ts`。'
    const mentions = (label: string): MarkdownFileMentions => ({
      resolve: value => value === 'src/index.ts' ? { open: () => {}, label, title: '/repo/src/index.ts' } : undefined,
    })
    const firstVocabulary = mentions('打开文件')
    const start = settledParses()
    const first = render(<MarkdownText text={text} labels={LABELS} fileMentions={firstVocabulary} />)
    expect(first.container.querySelector('button')?.getAttribute('aria-label')).toBe('打开文件')
    first.unmount()

    // Same content, new resolver identity: cached openers would close over the
    // previous session, so the render must not be reused.
    const second = render(<MarkdownText text={text} labels={equalLabels()} fileMentions={mentions('打开所记录的文件')} />)
    expect(settledParses() - start).toBe(2)
    expect(second.container.querySelector('button')?.getAttribute('aria-label')).toBe('打开所记录的文件')
  })

  it('re-renders when the path-image vocabulary identity differs', () => {
    const text = '见 ![示意图](/tmp/graph.png)。'
    const start = settledParses()
    const first = render(
      <MarkdownText text={text} labels={LABELS} pathImages={{ resolve: () => 'http://127.0.0.1:3080/api/file?path=one' }} />,
    )
    expect(first.container.querySelector('img')?.getAttribute('src')).toContain('path=one')
    first.unmount()

    const second = render(
      <MarkdownText text={text} labels={equalLabels()} pathImages={{ resolve: () => 'http://127.0.0.1:3080/api/file?path=two' }} />,
    )
    expect(settledParses() - start).toBe(2)
    expect(second.container.querySelector('img')?.getAttribute('src')).toContain('path=two')
  })

  it('never seeds the settled cache from a streaming render', () => {
    const text = '流式 **回复** 的最后一段。'
    const start = settledParses()
    const view = render(<MarkdownText text={'流'} streaming labels={LABELS} />)
    view.rerender(<MarkdownText text={'流式 **回复**'} streaming labels={LABELS} />)
    view.rerender(<MarkdownText text={text} streaming labels={LABELS} />)
    expect(settledParses() - start).toBe(0)
    view.unmount()

    const settled = render(<MarkdownText text={text} labels={LABELS} />)
    expect(settledParses() - start).toBe(1)
    settled.unmount()

    const remounted = render(<MarkdownText text={text} labels={equalLabels()} />)
    expect(settledParses() - start).toBe(1)
    expect(remounted.container.textContent).toContain('最后一段')
  })
})
