/** Web opening aggregation over one observation and a shared transforming buffer. */

import type { Context } from '@deepseek-ai/cordis'
import { remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'
import type { SessionObservation } from '@deepseek-ai/dsh-session-query'
import type { HistoryController } from '../history/controller.ts'
import { addressId, rejectNotFound } from '../history.ts'
import { EventListener, ListenerBuffer } from '../history/listener.ts'
import { history, projections, resolveHistoryRequest, validateObservationAddress } from '../history/controller.ts'
import type {
  SessionActivateRequest, SessionActivateValue, SessionAddress, SessionFollowFrame, SessionFollowRequest,
} from '../types.ts'

const ACCEPTED: SessionActivateValue = { accepted: true }

/** Combines opening data and consumes transformed listener output from one queue. */
export class WebController {

  /**
   * @param ctx - Host context carrying Session queries and identity projections.
   * @param historyController - passive reading and listener construction.
   * @param promote - background activation that owns the retained observation lease.
   */
  constructor(
    private readonly ctx: Context,
    private readonly historyController: HistoryController,
    private readonly promote: (observation: SessionObservation) => void,
  ) {}

  /**
   * Open a history snapshot and follow uncovered history and assistant notifications.
   * @param request - Session identity, page budget, assistant output, and whether
   *   this opening activates the Agent of a cold Session.
   * @param signal - cancellation for opening and streaming.
   * @returns an opening snapshot followed by uncovered queued increments.
   */
  async *follow(request: SessionFollowRequest, signal: AbortSignal): AsyncIterable<SessionFollowFrame> {
    const sessionId = addressId(request.address)
    const spec = resolveHistoryRequest(request)
    using queue = new ListenerBuffer<SessionFollowFrame>(this.ctx, signal)
    using listener = new EventListener(this.ctx, sessionId, signal, queue)
    const streams = this.historyController.streamsListener
    using assistantListener = request.assistantStream === true
      ? streams.bind(sessionId, signal, queue)
      : undefined
    using observation = await this.readObservation(request.address, signal)
    let opening: SessionFollowFrame = {
      type: 'snapshot',
      header: { ...observation.header },
      projections: projections(observation),
      ...history(observation, spec),
    }
    listener.setCursor(opening.cursor)
    if (assistantListener !== undefined) {
      const { baseline: assistantStream, ordinal } = assistantListener.snapshot()
      opening = { ...opening, assistantStream }
      assistantListener.setOrdinalCut(ordinal)
    }
    // Increments come from the queue, so the opening ends this lease in every branch;
    // activation continues on its own retained lease. An opening that requests activation
    // hands its own cut to background promotion, so preparation pays no second read and a
    // prompt arriving later joins that preparation instead of paying a cold resume.
    // Promotion starts before the opening is delivered, so a consumer that stops after the
    // snapshot still gets the activation it asked for; a read-only opening starts no Agent.
    if (request.activate === true && !signal.aborted
      && observation.header.origin !== 'subagent' && observation.source !== 'live') {
      this.start(this.retained(observation))
    } else {
      observation[Symbol.dispose]()
    }
    yield opening
    yield* queue.items()
  }

  /**
   * Start background activation of one addressed cold Session.
   *
   * The activation reads the cut a Follow opening reads and hands it to
   * promotion, which resolves or joins the Agent preparation on its own
   * retained lease, so a Session already preparing is never resumed twice. The
   * call returns once promotion runs: the receipt reports admission, never
   * preparation progress. A live Session is already activated and a direct
   * subagent is never activated, so both return the same receipt without
   * starting work.
   * @param request - ordinary Session or direct-subagent address.
   * @param signal - cancellation for the observation read.
   * @returns the admission receipt.
   * @throws RemoteError when the address does not match the observed Session or the Session is absent.
   */
  async activate(request: SessionActivateRequest, signal: AbortSignal): Promise<SessionActivateValue> {
    using observation = await this.readObservation(request.address, signal)
    if (observation.header.origin === 'subagent' || observation.source === 'live') return ACCEPTED
    this.start(this.retained(observation))
    return ACCEPTED
  }

  /**
   * Read one address-validated cut through the shared not-found mapping.
   *
   * Every read computes projections: activation hands this exact cut to Agent
   * resume, which requires the projected Agent preset to compose the Agent.
   */
  private async readObservation(address: SessionAddress, signal: AbortSignal): Promise<SessionObservation> {
    const observation = await this.historyController
      .usingObservation({ sessionId: addressId(address), projection: true, window: {} }, signal)
      .catch((error: unknown) => {
        if (remoteErrorOf(error)?.code === 'session/not-found') rejectNotFound(address)
        throw error
      })
    try {
      validateObservationAddress(address, observation)
    } catch (error: unknown) {
      observation[Symbol.dispose]()
      throw error
    }
    return observation
  }

  /** Retain the promotion lease and end the caller's, which every branch would otherwise leak. */
  private retained(observation: SessionObservation): SessionObservation {
    try {
      return observation.retain()
    } finally {
      observation[Symbol.dispose]()
    }
  }

  /** Hand one retained cut to promotion, disposing it when promotion rejects synchronously. */
  private start(promotion: SessionObservation): void {
    try {
      this.promote(promotion)
    } catch (error: unknown) {
      promotion[Symbol.dispose]()
      throw error
    }
  }
}
