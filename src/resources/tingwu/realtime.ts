/**
 * Realtime TingWu speech understanding over one duplex websocket
 * (anchor resources/tingwu.py TingWuRealtime). run-task carries the
 * start directive; binary frames carry audio up; result events arrive
 * until `speech-end`. A payload-level `task-failed` action raises
 * through the service kind, like the header-level failure the
 * transport session raises on.
 *
 * Node difference: realtime() resolves to an already-started session
 * (the anchor defers the socket to the context manager). The caller
 * owns close(); events() does not auto-close on a payload failure,
 * matching the anchor's context-manager cleanup split.
 */
import { DashScopeError } from '../../core/errors.js';
import { isRecord, isString, optErrorCode } from '../../core/json.js';
import { pythonTruthy } from '../../core/pageEnvelope.js';
import type { WsEvent, WsPort, WsSessionPort } from '../../core/ws.js';

/** Input for `client.tingwu.realtime`. */
export interface TingWuRealtimeInput {
  model: string;
  appId: string;
  /** Audio container; defaults to 'pcm'. */
  format?: string;
  /** Defaults to 16000. */
  sampleRate?: number;
  terminology?: string;
  maxEndSilence?: number;
  /** Escape hatch: merged over the base, under the named fields. */
  parameters?: Record<string, unknown>;
  workspaceId?: string;
  dataId?: string;
  /** Explicit endpoint; overrides the workspace/region derivation. */
  url?: string;
  apiKey?: string;
  workspace?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export class TingWuRealtime {
  #session: WsSessionPort;
  #appId: string;
  #closed = false;

  private constructor(session: WsSessionPort, appId: string) {
    this.#session = session;
    this.#appId = appId;
  }

  /** Open the socket and send the start directive; failure closes it. */
  static async start(ws: WsPort, input: TingWuRealtimeInput): Promise<TingWuRealtime> {
    // Wire keys follow the 1.x TingWuRealtime convention (camelCase);
    // named kwargs win over the parameters escape hatch.
    const base: Record<string, unknown> = {
      format: input.format ?? 'pcm',
      sampleRate: input.sampleRate ?? 16000,
    };
    const parameters: Record<string, unknown> = pythonTruthy(input.parameters)
      ? { ...base, ...input.parameters }
      : base;
    if (input.terminology !== undefined && input.terminology !== null) {
      parameters['terminology'] = input.terminology;
    }
    if (input.maxEndSilence !== undefined && input.maxEndSilence !== null) {
      parameters['maxEndSilence'] = input.maxEndSilence;
    }
    const startInput: Record<string, unknown> = { appId: input.appId, directive: 'start' };
    if (input.workspaceId !== undefined && input.workspaceId !== null) {
      startInput['workspace_id'] = input.workspaceId;
    }
    if (input.dataId !== undefined && input.dataId !== null) {
      startInput['dataId'] = input.dataId;
    }
    const session = await ws.open({
      url: input.url,
      apiKey: input.apiKey,
      workspace: input.workspace,
      module: 'multimodal',
      timeoutMs: input.timeoutMs,
      signal: input.signal,
    });
    const realtime = new TingWuRealtime(session, input.appId);
    try {
      await session.runTask({
        taskGroup: 'aigc',
        task: 'multimodal-generation',
        function: 'generation',
        model: input.model,
        input: startInput,
        parameters,
      });
    } catch (err) {
      realtime.close();
      throw err;
    }
    return realtime;
  }

  /** The transport session; rejects once closed (anchor .session). */
  get session(): WsSessionPort {
    if (this.closed) {
      throw new DashScopeError('tingwu realtime session is not open', { kind: 'closed' });
    }
    return this.#session;
  }

  get closed(): boolean {
    return this.#closed || this.#session.closed;
  }

  /** Send one raw audio frame (format/sampleRate as configured). */
  sendAudioFrame(data: Uint8Array): Promise<void> {
    return this.#session.sendBinary(data);
  }

  /** Signal end of audio; results keep arriving as events. */
  stop(): Promise<void> {
    // 1.x sent appId=None here; v2 sends the real app id (anchor parity).
    return this.#session.finishTask({ appId: this.#appId, directive: 'stop' });
  }

  /** Yield result events until `speech-end` (or session end). */
  async *events(): AsyncGenerator<WsEvent, void, undefined> {
    const session = this.#session;
    // recv-first (binary skipped): a finished pre-check would swallow a
    // queued header-level task-failed, which recv still surfaces. recv
    // returns null once the task ended and the queue drained.
    for (;;) {
      const frame = await session.recv();
      if (frame === null) return;
      if (frame instanceof Uint8Array) continue;
      const event = frame;
      const payload = event['payload'];
      const output =
        isRecord(payload) && isRecord(payload['output']) ? payload['output'] : {};
      const action = output['action'];
      if (action === 'task-failed') {
        // The frame's request_id lives in the header; forward it like
        // the transport does for header-level task-failed. Tolerate a
        // drifted non-string id: the service error must still surface.
        const header = event['header'];
        const wireId = isRecord(header) ? header['request_id'] : undefined;
        const requestId = isString(wireId) && wireId !== '' ? wireId : undefined;
        throw new DashScopeError(
          pythonTruthy(output['errorMessage']) ? String(output['errorMessage']) : 'task failed',
          {
            kind: 'service',
            code: optErrorCode(output, 'errorCode'),
            body: event,
            ...(requestId !== undefined
              ? { requestId, headers: { 'x-request-id': requestId } }
              : {}),
          },
        );
      }
      yield event;
      if (action === 'speech-end') return;
    }
  }

  /** Release the socket; idempotent. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#session.close();
  }
}