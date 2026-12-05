/**
 * The child session header's read-only model label.
 *
 * It names the route a subagent actually used — the `used` field of the same
 * per-session directory the composer and /model popup render from, folded from
 * the Session's durable `modelSelection` projection. The label is passive: an
 * addressed subagent session exposes no model controls, so a control here
 * would promise a switch the Host refuses. A child that has not recorded a
 * request yet reads no route and renders nothing, rather than borrowing the
 * Host default the composer's selection state falls back to. The parent
 * (non-subagent) header renders nothing, so main-session chrome is unchanged.
 */
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { ModelProviderGroup } from '@deepseek-ai/dsh-api-session-controller/types'
import {
  IconDataOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
// Type-only: pulls the ui-conversation SlotMap merge (the header actions).
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type { ModelDirectoryState } from './directory.ts'
import { NS } from './locales.ts'
import css from './SubagentModelLabel.module.css'

/** Registration-side business face: the resident directory of the rendered Session. */
export interface SubagentModelLabelInjected {
  hooks: {
    /** Per-session directory bound by the renderer as `useDirectory`. */
    directory: SnapshotStore<ModelDirectoryState>
  }
}

/** Full props for the session-header model label. */
export type SubagentModelLabelProps =
  PropsRuntime<'conversation.session.header.actions'>
  & PropsLocale<typeof NS>
  & InjectFace<SubagentModelLabelInjected>

/** Provider heading copy: the account route uses its localized display name. */
function providerName(
  groups: readonly ModelProviderGroup[],
  providerId: string,
  t: TranslateNS<typeof NS>,
): string {
  const group = groups.find(entry => entry.id === providerId)
  if (group === undefined) return providerId
  return group.id === 'deepseek-account' ? t('provider.account') : group.name
}

/** Catalog name for an exact provider/model pair, or the recorded id when absent. */
function modelName(groups: readonly ModelProviderGroup[], providerId: string, modelId: string): string {
  const group = groups.find(entry => entry.id === providerId)
  return group?.models.find(model => model.id === modelId)?.name ?? modelId
}

/**
 * Render the route this subagent's latest model request used.
 * @param props - standard session seat (snapshot + directory hook) and copy.
 * @returns the compact label, or null for the parent header, or when no
 *   durable request route exists yet (no model is named rather than a guess).
 */
export function SubagentModelLabel({
  useSession, useDirectory, t,
}: SubagentModelLabelProps) {
  const isSubagent = useSession(snapshot => snapshot.subagent !== null)
  const used = useDirectory(state => state.used)
  const groups = useDirectory(state => state.groups)
  if (!isSubagent || used === null) return null
  if (used.provider === '') return null
  const provider = providerName(groups, used.provider, t)
  const model = used.model === '' ? undefined : modelName(groups, used.provider, used.model)
  return (
    <span
      className={css.label}
      title={t('subagentModel.hint')}
      data-subagent-model=""
      data-provider-id={used.provider}
      data-model-id={used.model === '' ? undefined : used.model}
    >
      <IconDataOutlineRegular size={13} className={css.icon} />
      <span className={css.provider}>{provider}</span>
      {model === undefined ? null : (
        <>
          <span className={css.separator} aria-hidden="true">·</span>
          <span className={css.model}>{model}</span>
        </>
      )}
    </span>
  )
}
