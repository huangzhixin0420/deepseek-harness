# Agent Note: Immediate submission echoes and explicit activation for message sending

Status: implemented

English | [中文](2026-12-05-message-send-acceptance.zh.md)

## Problem

A default send kept the composer in its sending state until the Host accepted the prompt: the draft, its attachments, and the undo history stayed visible, the submission echo did not render, and the blank-to-engaging display waited for the receipt. Because the same wait covered the prompt round-trip, a local Web client measured the RPC at 51.6 ms, the echo at 43.9 ms, and the draft clear at 51.7 ms — three views of one admission-bound gesture, not three independent costs.

Cold Sessions paid a second cost. An activating `session/activate` read the observation a Follow opening had already read, and the first prompt then resolved or resumed the Agent again; an isolated large-history cold resolve measured 275.9 ms. A failing receipt that arrived after the Host had already admitted the message also read as a failed send, so a retry could duplicate a message the Host held, and a reload before acceptance lost the committed draft.

## Decision

### Publish the echo at the send gesture

`session.beginSubmission` publishes its echo in `SessionSnapshot.pendingSubmissions` and moves the Session from blank to engaging synchronously, before `prompt` is called or the RPC starts. Acceptance is no longer what makes the echo visible; it only makes the engagement permanent. The prompt receipt, an `inbox` row carrying the request id, and a durable `user/message` admission all prove acceptance, and whichever arrives first applies it.

A prompt that is rejected, throws, or is abandoned before acceptance retires its unaccepted echo immediately and restores the display captured before the oldest unaccepted registration. The first prompt's blank bit returns, so an empty Session that never reached the Host stays eligible for workspace reuse. A sibling that is still pending or already accepted keeps the engaged state; an observed `running` bit also prevents a re-blank.

### Treat durable admission as the strongest acceptance proof

`Session` remembers up to 64 recently proven host-held prompt identities (`HOST_HELD_MEMORY`). An admission or Inbox row observed before the prompt call starts, or after its echo retires, records the identity; a later failing receipt for that identity resolves as success and leaves the echo in place, because the Host already holds the message and retracting it would duplicate it on retry. The identity is forgotten when the prompt call settles. The `ConversationController` applies the same rule to a thrown prompt: once its acceptance callback fired, the throw is not a failed send and the echo is not abandoned.

### Keep the committed draft persisted until acceptance

The composer commits at the gesture: the editor, occurrence table, undo history, and attachment rail clear immediately. Sending ends where the echo begins, not where the Host answers: `SessionInputShell` renders the composer read-only and Send as progress only until the Session publishes the submission echo that owns the draft, then returns the composer to plain at once so the next message can be started while admission is still in flight. The persisted draft still follows the message until acceptance, so a reload before the Host answers restores its text, reference chips, and quotes. Browser-owned attachments do not cross a reload: their blob previews and draft-local ids live only in the page, so an unaccepted reload restores the draft without those images or files. Acceptance clears the persisted copy with the visible editor. A rejected or failed message restores the attempt's exact text, chips, quotes, and attachment ids to the composer and rail, then cuts history so the restoration is the baseline rather than an undo step; a failure that arrives after the composer moved on places that restored content ahead of whatever was typed since, keeping both.

### Share one Agent preparation per cold Session

An activating Follow opening hands the cut it just read to background promotion before delivering its snapshot, so preparation pays no second read and a prompt arriving later joins that preparation instead of starting a cold resolve. `session/activate` remains the explicit entry point for callers that did not follow: an ordinary Session that is live or already preparing answers `{ accepted: true }` without reading another cut, while a direct subagent is never activated. The caller's cancellation is checked before that receipt.

A read-only Follow opening starts no Agent. A failed activation is contained and released: the error is reported, the Session stops counting as preparing, and the next prompt retries. Teardown waits for an in-flight preparation.

## Testing

`packages/api/session-controller/tests/session-pending-submissions.client.spec.ts` pins publication at registration, blank restoration after a pre-acceptance failure, durable admission ahead of a failing receipt (both rejection and throw), an echo that retired before the prompt call began, one failure among several pending echoes, and retention of an echo whose acceptance proof preceded the failing receipt.

`packages/api/session-controller/tests/session-warm-selection.host.spec.ts` pins the read-only opening that starts no Agent and the activating opening that reuses its own cut; the explicit receipt without a second read; joining an in-flight preparation from a later prompt; one resume across concurrent cold prompts; the live Session that never resumes; cancellation checked before the receipt; a contained failure that retries on the next prompt; and teardown waiting for preparation.

`packages/client/ui-conversation/tests/` pins the send-time commit, the composer handoff when the echo is published (the send button leaves its progress state before the prompt is even called, let alone accepted), consecutive sends overlapping while the Host withholds a receipt, the restored draft, reference chips, and image rail after a late failure, and the persisted draft that survives rejection but clears on acceptance.

Client send-path samples measured the prompt RPC at 51.6 ms, echo visibility at 43.9 ms, and draft clear at 51.7 ms. An isolated large-history cold resolve measured 275.9 ms, and the prompt resolveAgent after that preparation measured 0.02 ms. These are different measurement planes — an RPC round-trip, a client-visible frame, and an isolated Host path — and cannot be subtracted from one another.

## Alternatives considered

**Keep the echo and draft gated on Host acceptance.** Rejected: the measured ~50 ms admission window is exactly the perceived hang, and it returns for every default send.

**Keep the composer read-only and Send in progress for the whole admission.** Rejected: it decouples the composer from what the conversation already shows. Once the echo owns the draft the message is out of the composer's hands, and a receipt the Host withholds (a stalled connection, a slow admission) would leave a sent message beside a spinning button that no evidence can stop without a timeout. Sending therefore ends at the handoff, while acceptance and its rollback stay in the background.

**Start activation from every Follow opening.** Rejected: a read-only browse would resolve an Agent it never asked for. Activation stays explicit (`activate: true` or `session/activate`), while the opening still donates its cut when asked.

**Read a fresh observation on every explicit activation.** Rejected: it duplicates the opening's read and reopens the cold-resolve race. A live-or-preparing Session answers the receipt directly.

**Let a failing receipt retract an echo the Host already admitted.** Rejected: the Host holds the message, and retraction invites a duplicate on retry.

**Restore browser attachments across a reload.** Rejected as infeasible: blob URLs and draft-local upload ids are page-scoped and not part of the persisted draft. The persisted text, references, and quotes are restored; the attachment rail is not.

## Consequences

The send gesture paints its message and clears the composer immediately, and the first send no longer pays a cold Agent resolve that an explicit activation already started. Late failures converge on what the Host actually holds instead of retracting admitted sends, and a reload before acceptance keeps the composed text and references.

The trade-off is visible in the failure paths: an echo can appear before the Host answers, so every pre-acceptance failure restores the exact draft and attachments — ahead of anything typed since the send, because the composer is free again as soon as the echo owns the draft; host-held identities are bounded at 64; the persisted draft follows the oldest unsettled message until its acceptance rather than the editor; and browser attachments remain a reload boundary. A read-only opening still starts no Agent, so a cold Session whose UI never requests activation pays its resume on the first prompt.
