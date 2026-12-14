# Agent Note: Subagent composer model seat

Status: implemented

English | [中文](2026-12-05-subagent-header-model.zh.md)

## Problem

A user entering a subagent session could read its messages, tools, and timing but not which model the child actually ran. The composer model seat — where a session's model is read, beside the send control — rendered nothing for addressed subagent sessions, because their Agent-bound selection RPCs would activate persisted history outside the direct-parent continuation path, and `/model` is unavailable there for the same reason. The seat's selection state does not answer the question either: `ModelDirectoryState.current` is the durable `next` selection or the Host catalog default, so a child that had not issued its first request would have displayed the Host default — a fabricated route. The child's declared `agentProvider`/`agentModel` live in its durable `subagent/descriptor` event, which the client-visible identity projection deliberately omits, and a declared route is not the route a runtime switch leaves in use.

## Decision

The composer's existing `conversation.input.model` seat renders a compact read-only label for an addressed subagent without an Agent-bound selection — a one-shot or unknown-mode child — instead of returning nothing: `ModelSelect` passes its directory `state` to `SubagentModelLabel` in the `!available` branch. Continuable children keep the interactive seat and submit through `subagents.selectModelByUser`; the main session's control is unchanged. The label occupies the same composer position beside the send control, so every session reads its model at one place.

The label reads a new `used` field of the directory snapshot. `used` is the durable `modelSelection` projection's `lastUsed`, the route carried by the Session's latest recorded `request/header` — what the Agent loop actually dispatched after preparation, adapter defaults, and any pre-step `agent.model.select()`. It never falls back to the Host default, so a child with no recorded request renders nothing; a selection recorded but not yet used by a request stays unnamed until that request records it. A switch therefore updates the label when its request header lands.

Catalog display names resolve from the directory's last good provider groups; an unknown provider or model id renders verbatim, and a recorded route without a model renders the provider alone, so no unknown route is renamed. The label is passive: it calls neither `load` nor `select`, so viewing a subagent never activates or writes it, and it reads only its own session's resident directory.

## Testing

`packages/client/ui-model-selection/tests/subagent-model-label.client.spec.tsx` pins catalog names, account-provider localization, the raw-id fallback for a provider/model that left the catalog, an unknown model under a known provider, a provider-only route, the no-recorded-request and empty-provider hidden cases, per-session isolation with a live switch update, and the seat's branching: an addressed subagent seat shows the read-only label while the main-session seat keeps its interactive control.

`packages/client/ui-model-selection/tests/browser-plugin.client.spec.ts` pins that no `conversation.session.header.actions` seat is registered, the addressed subagent seat's `available: false` face and its `used` derivation from `lastUsed` while `current` still holds the Host default, the absence of catalog or select RPCs, and one directory per child session.

`packages/client/ui-model-selection/tests/subagent-model-label-styles.client.spec.ts` pins the narrow composer-row stylesheet contract: the model name stays visible while only the passive icon, provider, and separator drop.

## Alternatives considered

**Render the label in the session header.** Rejected: the user's placement requirement is the composer model seat beside the send control — the same place the main session shows its model; a header seat puts model chrome where main sessions never show it.

**Read the existing `current` selection.** Rejected: it falls back to the Host catalog default, fabricating a route for a subagent that has not run yet — exactly the no-real-data case.

**Expose the child's declared `agentProvider`/`agentModel`.** Rejected: the client-visible subagent identity projection omits them by design, and a declared route does not follow a runtime switch; surfacing it would need a new client-visible projection or a second durable copy.

**Add a dedicated model projection for the label.** Rejected: `modelSelection` already owns the durable request route; a second projection would duplicate truth and drift from it.

**Render the label from `ui-subagent`.** Rejected: that package owns child navigation, not model data. The catalog and per-session directory are `ui-model-selection`'s concern, and reaching across would leak directory internals.

**Render an "unknown model" placeholder instead of hiding.** Rejected: a compact read-only seat is quieter with nothing to show, and the no-real-data requirement permits hiding.

## Consequences

Entering a subagent session names, beside the send control, the model it actually ran, and the label follows a switch once the next request records it. The main session's interactive seat and the session header are untouched, and no model control is added, so an addressed child stays read-only. One-shot and unknown addressed children keep the read-only composer replacement, so no model seat appears there.

The trade-off is visible in the empty and transitional states: a child shows no label before its first request; the label names the latest request's route rather than a pending selection; and the shared directory snapshot gains a derived field whose actual-route semantics differ from `current`'s intended-selection semantics, which later consumers must not conflate.
