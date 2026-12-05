/**
 * The addressed subagent session's read-only model label, rendered in the
 * composer's `conversation.input.model` seat — the same place the main session
 * shows its interactive model control, beside the send button.
 *
 * It names the route a subagent actually used: the `used` field of the same
 * per-session directory the seat and /model popup render from, folded from the
 * Session's durable `modelSelection` projection. The label is passive because
 * an addressed subagent session has no Agent-bound model selection. A child
 * that has not recorded a request yet reads no route and renders nothing,
 * rather than borrowing the Host default the composer's selection state falls
 * back to. The main session never takes this branch and keeps its interactive
 * seat unchanged.
 */
import type { ModelProviderGroup } from '@deepseek-ai/dsh-api-session-controller/types'
import { IconDataOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { ModelDirectoryState } from './directory.ts'
import { NS } from './locales.ts'
import css from './SubagentModelLabel.module.css'

/** Props of the read-only label: the resident directory snapshot and copy. */
export interface SubagentModelLabelProps {
  /** The subagent session's resident model directory snapshot. */
  state: ModelDirectoryState
  /** Model-namespace translate thunk. */
  t: TranslateNS<typeof NS>
}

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
 * @param props - the session's directory snapshot and model copy.
 * @returns the compact label, or null when no durable request route exists
 *   yet (no model is named rather than a guess).
 */
export function SubagentModelLabel({ state, t }: SubagentModelLabelProps) {
  const { used, groups } = state
  if (used === null || used.provider === '') return null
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
