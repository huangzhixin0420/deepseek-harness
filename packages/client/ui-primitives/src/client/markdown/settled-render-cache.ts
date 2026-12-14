/**
 * Cross-mount cache for settled Markdown renders. Switching sessions unmounts
 * the whole transcript, so returning to one re-parses and re-renders every
 * finished reply; caching the rendered elements by source turns that remount
 * into a map lookup. Only settled passes enter: a streaming pass owns a
 * private incremental renderer and never publishes unfinalized elements.
 *
 * Cached elements carry no mount-time state. Per-mount values such as an
 * image's `load` tag and every `MarkdownDelegate` read are produced when the
 * cached element mounts, so a reused element still refreshes its images and
 * still reaches the current provider.
 */

import type { ReactNode } from 'react'
import type { MarkdownFileMentions, MarkdownLabels, MarkdownPathImages } from './render.tsx'

/** Rendered documents retained before the least recently used one is evicted. */
const SETTLED_RENDER_LIMIT = 128

/** One cached settled render plus the inputs its elements were rendered against. */
interface SettledRender {
  readonly labelsKey: string
  readonly omitHtml: boolean
  readonly textInteractionSource: boolean
  readonly fileMentions: MarkdownFileMentions | undefined
  readonly pathImages: MarkdownPathImages | undefined
  readonly children: ReactNode[]
}

// Insertion order is recency order: every hit and write re-appends the entry.
const settledRenders = new Map<string, SettledRender>()

/**
 * Content key for the localized chrome baked into settled elements. A labels
 * object is rebuilt per mount and per locale revision, so its identity cannot
 * key the cache; every label a settled render bakes in must be listed here, or
 * a reused document would keep the previous locale's copy.
 * @param labels - Localized Markdown chrome for this pass.
 * @returns A key that differs whenever any baked-in label differs.
 */
function labelsKey(labels: MarkdownLabels): string {
  const toolbar = labels.code.toolbarLabels
  return JSON.stringify([
    labels.code.copyLabel,
    labels.code.copiedLabel,
    labels.footnotes,
    toolbar === undefined ? null : [toolbar.codeLabel, toolbar.wrapLabel, toolbar.unwrapLabel],
  ])
}

/**
 * Reuse the settled render for this source and these rendering inputs, or
 * render it and cache the result. The cache is bounded by
 * {@link SETTLED_RENDER_LIMIT}, evicting the least recently used document.
 * @param text - The complete Markdown source.
 * @param labels - Localized Markdown chrome the rendered elements bake in.
 * @param fileMentions - Inline-code vocabulary whose resolved openers the
 * elements bake in; a new identity closes over new session state, so only the
 * same object may reuse them.
 * @param pathImages - Local-path image vocabulary the elements bake in; keyed
 * by identity for the same reason.
 * @param omitHtml - Whether raw HTML renders nothing.
 * @param textInteractionSource - Whether links and file mentions are interactive in this surface.
 * @param render - Produces the elements for a miss.
 * @returns The cached or freshly rendered block elements.
 */
export function settledRender(
  text: string,
  labels: MarkdownLabels,
  fileMentions: MarkdownFileMentions | undefined,
  pathImages: MarkdownPathImages | undefined,
  omitHtml: boolean,
  textInteractionSource: boolean,
  render: () => ReactNode[],
): ReactNode[] {
  const key = labelsKey(labels)
  const cached = settledRenders.get(text)
  if (
    cached !== undefined
    && cached.labelsKey === key
    && cached.omitHtml === omitHtml
    && cached.textInteractionSource === textInteractionSource
    && cached.fileMentions === fileMentions
    && cached.pathImages === pathImages
  ) {
    settledRenders.delete(text)
    settledRenders.set(text, cached)
    return cached.children
  }
  const children = render()
  // Delete before set: Map.set keeps the original position of an existing key.
  settledRenders.delete(text)
  settledRenders.set(text, { labelsKey: key, omitHtml, textInteractionSource, fileMentions, pathImages, children })
  if (settledRenders.size > SETTLED_RENDER_LIMIT) {
    const oldest = settledRenders.keys().next()
    /* v8 ignore next -- a Map holding more entries than the limit always yields one. */
    if (!oldest.done) settledRenders.delete(oldest.value)
  }
  return children
}
