/**
 * WebSocket transport port: the seam realtime resources use to open a
 * duplex session without importing the `ws` library. Defined in core so
 * resources stay transport-agnostic (same intent as RequestPort).
 *
 * One session owns one socket and one task (anchor transport/ws.py
 * WsSession). Shared-connection multiplexing is deferred until the
 * independent sessions are proven stable.
 */

/** One control event: the `{header, payload}` envelope, wire keys kept. */
export type WsEvent = Record<string, unknown>;

/** A received frame: a parsed control event or raw binary audio. */
export type WsFrame = WsEvent | Uint8Array;

/** run-task payload fields (wire snake_case is assembled by transport). */
export interface WsRunTaskSpec {
  taskGroup: string;
  task: string;
  function: string;
  model: string;
  parameters?: Record<string, unknown>;
  input?: Record<string, unknown>;
  resources?: Record<string, unknown>[];
  /** Header `streaming` value; defaults to 'duplex'. */
  streaming?: string;
}

export interface WsOpenOptions {
  /** Explicit endpoint; overrides the workspace/region derivation. */
  url?: string;
  /** Overrides the Client api key for this session only. */
  apiKey?: string;
  /** Overrides the Client workspace (header and gateway derivation). */
  workspace?: string;
  /** Overrides the Client region for gateway derivation. */
  region?: string;
  /** Extra handshake headers; auth headers cannot be overridden. */
  headers?: Readonly<Record<string, string>>;
  /** Functional module tag for SDK identification headers. */
  module?: string;
  /** Handshake and per-read idle deadline; defaults to the Client's. */
  timeoutMs?: number;
  /** Caller cancellation; aborting closes the session. */
  signal?: AbortSignal;
}

/**
 * One duplex task session. State violations reject with kind `closed`,
 * malformed events with `protocol`, task-failed with `service` — the
 * anchor's WsStateError/WsEventError/business-code split mapped onto the
 * unified kind system.
 */
export interface WsSessionPort {
  /** Client-minted task id (uuid hex), sent on every frame. */
  readonly taskId: string;
  /** Last server request id seen; starts as the task id. */
  readonly requestId: string;
  /** True once task-finished/task-failed arrived. */
  readonly finished: boolean;
  /** True once close() ran (or the session aborted). */
  readonly closed: boolean;
  /** Send run-task and wait for task-started; failure closes the session. */
  runTask(spec: WsRunTaskSpec): Promise<WsEvent>;
  /** Send one binary audio frame; only while input is active. */
  sendBinary(data: Uint8Array): Promise<void>;
  /** Send a continue-task input fragment; only while input is active. */
  continueTask(input: Record<string, unknown>): Promise<void>;
  /**
   * End input (empty input), or cancel with `{directive:'cancel'}`.
   * Idempotent per anchor: finish after finish is a no-op, cancel is
   * sent at most once and still allowed after a plain finish.
   */
  finishTask(input?: Record<string, unknown>): Promise<void>;
  /** Next frame; null once finished. Premature EOF is an error. */
  recv(): Promise<WsFrame | null>;
  /** Next control event, skipping binary frames. */
  recvEvent(): Promise<WsEvent>;
  /** Release the socket; idempotent. Pending reads reject with `closed`. */
  close(): void;
}

/** Implemented by transport/ws; injected into resources by the Client. */
export interface WsPort {
  open(options?: WsOpenOptions): Promise<WsSessionPort>;
}

/**
 * Raw realtime session (anchor resources/audio/_ws_session.py
 * WsSessionBase): no task id and no header envelope — one socket IS one
 * session, exchanging plain JSON events. Protocol state (finish acks,
 * response tracking, business errors) belongs to the resource layer;
 * this port only moves text frames and reports EOF as null.
 */
export interface WsRawSessionPort {
  /** Final endpoint, including the model query parameter. */
  readonly url: string;
  /** True once close() ran (or the session aborted). */
  readonly closed: boolean;
  /** Send one JSON text frame; failure closes the session. */
  sendText(text: string): Promise<void>;
  /** Next parsed event; null on EOF or after close. */
  recv(): Promise<WsEvent | null>;
  /**
   * Release the socket; idempotent. Pending reads settle to null.
   * `abort` skips the Close handshake and tears the socket down at once
   * (anchor WsSessionBase._close(abort=True), used by Live cancel()).
   */
  close(abort?: boolean): void;
}

export interface WsRawOpenOptions extends WsOpenOptions {
  /** Rides as the `model` query parameter unless the URL pins one. */
  model: string;
}

/** Raw-session seam, implemented by transport/ws alongside WsPort. */
export interface WsRawPort {
  openRaw(options: WsRawOpenOptions): Promise<WsRawSessionPort>;
}