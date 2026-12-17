/**
 * App completion codec (anchor resources/apps.py AppCompletion / Thought
 * / DocReference / WorkflowMessage / AppUsage and the _build_* wire
 * helpers). The envelope is flattened with envelope-wins / null-drop
 * rules; a HTTP-200 business code raises service on the non-streaming
 * path. Stream frames degrade instead: a non-JSON frame reads as an
 * empty AppCompletion (anchor _parse on a non-dict payload).
 *
 * The `parameters` escape hatch is merged LAST and wins over the named
 * knobs — the opposite of the audio plane (anchor _build_parameters).
 */
import { DashScopeError } from '../../core/errors.js';
import { isRecord, isString, isNumber, optString, optNumber } from '../../core/json.js';
import { assertNoBusinessError } from '../../core/businessError.js';
import {
  flattenEnvelope,
  pythonTruthy,
  wrapProtocolErrors,
} from '../../core/pageEnvelope.js';
import { invalidRequest } from '../../core/validate.js';
import type { Usage } from '../../protocols/chatContract.js';

/** One planning or tool-call step; set `hasThoughts` to get them. */
export interface Thought {
  thought?: string;
  actionType?: string;
  actionName?: string;
  action?: string;
  actionInput?: Record<string, unknown>;
  actionInputStream?: string;
  response?: string;
  observation?: string;
  [wireKey: string]: unknown;
}

/** One retrieved document behind the answer (RAG citation). */
export interface DocReference {
  indexId?: string;
  docId?: string;
  docName?: string;
  docUrl?: string;
  title?: string;
  text?: string;
  bizId?: string;
  images: string[];
  pageNumber: number[];
  [wireKey: string]: unknown;
}

/** Workflow node progress, from `output.workflow_message`. */
export interface WorkflowMessage {
  nodeId?: string;
  nodeName?: string;
  nodeType?: string;
  nodeStatus?: string;
  /** The wire spells the completion flag as a string, not a bool. */
  nodeIsCompleted?: string;
  nodeMsgSeqId?: number;
  message?: { role?: string; content?: string; [wireKey: string]: unknown };
  [wireKey: string]: unknown;
}

/** Per-model token detail of one entry in `usage.models`. */
export interface AppModelUsage {
  modelId?: string;
  inputTokens: number;
  outputTokens: number;
  [wireKey: string]: unknown;
}

/** App usage: the shared counters plus per-model detail. */
export interface AppUsage extends Usage {
  models: AppModelUsage[];
}

export interface AppCompletion {
  requestId?: string;
  text?: string;
  finishReason?: string;
  sessionId?: string;
  thoughts?: Thought[];
  docReferences?: DocReference[];
  workflowMessage?: WorkflowMessage;
  usage?: AppUsage;
  [wireKey: string]: unknown;
}

/** Input for `client.apps.completions.create`. */
export interface AppCompletionCreateInput {
  appId: string;
  /** One turn; appended as the latest user turn when messages is set. */
  prompt?: string;
  /** Wire-shaped transcript the caller maintains; copied before append. */
  messages?: Array<Record<string, unknown>>;
  /** Literal true selects the streaming overload. */
  stream?: boolean;
  sessionId?: string;
  bizParams?: Record<string, unknown>;
  hasThoughts?: boolean;
  docTagCodes?: string[];
  docReferenceType?: string;
  memoryId?: string;
  imageList?: string[];
  fileList?: string[];
  ragOptions?: Record<string, unknown>;
  incrementalOutput?: boolean;
  temperature?: number;
  topP?: number;
  topK?: number;
  seed?: number;
  /** Escape hatch merged into `parameters` last; wins over named knobs. */
  parameters?: Record<string, unknown>;
}

function protocolError(message: string): DashScopeError {
  return new DashScopeError(message, { kind: 'protocol' });
}

/**
 * Unknown wire keys pass through verbatim; consumed keys, typed camelCase
 * fields (even when unassigned), "__proto__" and keys already on the
 * target never do.
 */
function passthrough(
  target: Record<string, unknown>,
  flat: Record<string, unknown>,
  consumed: ReadonlySet<string>,
  typed: ReadonlySet<string>,
): void {
  for (const [key, value] of Object.entries(flat)) {
    if (!consumed.has(key) && !typed.has(key) && key !== '__proto__' && !(key in target)) {
      target[key] = value;
    }
  }
}

const THOUGHT_CONSUMED: ReadonlySet<string> = new Set([
  'thought', 'action_type', 'action_name', 'action', 'action_input',
  'action_input_stream', 'response', 'observation',
]);
const THOUGHT_TYPED: ReadonlySet<string> = new Set([
  'thought', 'actionType', 'actionName', 'action', 'actionInput',
  'actionInputStream', 'response', 'observation',
]);

function thoughtFromRecord(raw: Record<string, unknown>): Thought {
  const thought: Thought = {};
  for (const [field, wire] of [
    ['thought', 'thought'],
    ['actionType', 'action_type'],
    ['actionName', 'action_name'],
    ['action', 'action'],
    ['actionInputStream', 'action_input_stream'],
    ['response', 'response'],
    ['observation', 'observation'],
  ] as const) {
    const value = optString(raw, wire);
    if (value !== undefined) thought[field] = value;
  }
  if (isRecord(raw['action_input'])) thought.actionInput = raw['action_input'];
  passthrough(thought, raw, THOUGHT_CONSUMED, THOUGHT_TYPED);
  return thought;
}

const DOC_CONSUMED: ReadonlySet<string> = new Set([
  'index_id', 'doc_id', 'doc_name', 'doc_url', 'title', 'text', 'biz_id',
  'images', 'page_number',
]);
const DOC_TYPED: ReadonlySet<string> = new Set([
  'indexId', 'docId', 'docName', 'docUrl', 'title', 'text', 'bizId',
  'images', 'pageNumber',
]);

function docReferenceFromRecord(raw: Record<string, unknown>): DocReference {
  const doc: DocReference = {
    images: Array.isArray(raw['images']) ? raw['images'].filter(isString) : [],
    pageNumber: Array.isArray(raw['page_number']) ? raw['page_number'].filter(isNumber) : [],
  };
  for (const [field, wire] of [
    ['indexId', 'index_id'],
    ['docId', 'doc_id'],
    ['docName', 'doc_name'],
    ['docUrl', 'doc_url'],
    ['title', 'title'],
    ['text', 'text'],
    ['bizId', 'biz_id'],
  ] as const) {
    const value = optString(raw, wire);
    if (value !== undefined) doc[field] = value;
  }
  passthrough(doc, raw, DOC_CONSUMED, DOC_TYPED);
  return doc;
}

const WORKFLOW_CONSUMED: ReadonlySet<string> = new Set([
  'node_id', 'node_name', 'node_type', 'node_status', 'node_is_completed',
  'node_msg_seq_id', 'message',
]);
const WORKFLOW_TYPED: ReadonlySet<string> = new Set([
  'nodeId', 'nodeName', 'nodeType', 'nodeStatus', 'nodeIsCompleted',
  'nodeMsgSeqId', 'message',
]);

function workflowMessageFromRecord(raw: Record<string, unknown>): WorkflowMessage {
  const node: WorkflowMessage = {};
  for (const [field, wire] of [
    ['nodeId', 'node_id'],
    ['nodeName', 'node_name'],
    ['nodeType', 'node_type'],
    ['nodeStatus', 'node_status'],
    ['nodeIsCompleted', 'node_is_completed'],
  ] as const) {
    const value = optString(raw, wire);
    if (value !== undefined) node[field] = value;
  }
  const seq = optNumber(raw, 'node_msg_seq_id');
  if (seq !== undefined) node.nodeMsgSeqId = seq;
  const message = raw['message'];
  if (isRecord(message)) {
    const inner: NonNullable<WorkflowMessage['message']> = {};
    const role = optString(message, 'role');
    if (role !== undefined) inner.role = role;
    const content = optString(message, 'content');
    if (content !== undefined) inner.content = content;
    passthrough(inner, message, new Set(['role', 'content']), new Set(['role', 'content']));
    node.message = inner;
  }
  passthrough(node, raw, WORKFLOW_CONSUMED, WORKFLOW_TYPED);
  return node;
}

const MODEL_USAGE_CONSUMED: ReadonlySet<string> = new Set([
  'model_id', 'input_tokens', 'output_tokens',
]);
const MODEL_USAGE_TYPED: ReadonlySet<string> = new Set([
  'modelId', 'inputTokens', 'outputTokens',
]);

function modelUsageFromRecord(raw: Record<string, unknown>): AppModelUsage {
  const usage: AppModelUsage = {
    inputTokens: optNumber(raw, 'input_tokens') ?? 0,
    outputTokens: optNumber(raw, 'output_tokens') ?? 0,
  };
  const modelId = optString(raw, 'model_id');
  if (modelId !== undefined) usage.modelId = modelId;
  passthrough(usage, raw, MODEL_USAGE_CONSUMED, MODEL_USAGE_TYPED);
  return usage;
}

const USAGE_CONSUMED: ReadonlySet<string> = new Set([
  'input_tokens', 'output_tokens', 'total_tokens', 'models',
]);
const USAGE_TYPED: ReadonlySet<string> = new Set([
  'inputTokens', 'outputTokens', 'totalTokens', 'models',
]);

function appUsageFromRaw(raw: unknown): AppUsage | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isRecord(raw)) throw protocolError('usage must be an object');
  const models = raw['models'];
  const usage: AppUsage = {
    inputTokens: optNumber(raw, 'input_tokens') ?? 0,
    outputTokens: optNumber(raw, 'output_tokens') ?? 0,
    totalTokens: optNumber(raw, 'total_tokens') ?? 0,
    models: Array.isArray(models) ? models.filter(isRecord).map(modelUsageFromRecord) : [],
  };
  passthrough(usage, raw, USAGE_CONSUMED, USAGE_TYPED);
  return usage;
}

const COMPLETION_CONSUMED: ReadonlySet<string> = new Set([
  'text', 'finish_reason', 'session_id', 'thoughts', 'doc_references',
  'workflow_message', 'usage', 'request_id',
]);
const COMPLETION_TYPED: ReadonlySet<string> = new Set([
  'requestId', 'text', 'finishReason', 'sessionId', 'thoughts',
  'docReferences', 'workflowMessage', 'usage',
]);

function appCompletionFromFlat(
  flat: Record<string, unknown>,
  requestId?: string,
): AppCompletion {
  const completion: AppCompletion = {};
  for (const [field, wire] of [
    ['text', 'text'],
    ['finishReason', 'finish_reason'],
    ['sessionId', 'session_id'],
  ] as const) {
    const value = optString(flat, wire);
    if (value !== undefined) completion[field] = value;
  }
  const thoughts = flat['thoughts'];
  if (Array.isArray(thoughts)) {
    completion.thoughts = thoughts.filter(isRecord).map(thoughtFromRecord);
  }
  const docs = flat['doc_references'];
  if (Array.isArray(docs)) {
    completion.docReferences = docs.filter(isRecord).map(docReferenceFromRecord);
  }
  if (isRecord(flat['workflow_message'])) {
    completion.workflowMessage = workflowMessageFromRecord(flat['workflow_message']);
  }
  const usage = appUsageFromRaw(flat['usage']);
  if (usage !== undefined) completion.usage = usage;
  passthrough(completion, flat, COMPLETION_CONSUMED, COMPLETION_TYPED);
  // with_headers parity: an empty body id yields to the transport header.
  const wireId = optString(flat, 'request_id');
  const rid = (wireId !== undefined && wireId !== '' ? wireId : undefined) ?? requestId;
  if (rid !== undefined) completion.requestId = rid;
  return completion;
}

/** Non-streaming completion; a HTTP-200 business code raises service. */
export function parseAppCompletion(payload: unknown, requestId?: string): AppCompletion {
  if (!isRecord(payload)) {
    throw protocolError('app completion body must be an object');
  }
  assertNoBusinessError(payload, requestId);
  return wrapProtocolErrors(() =>
    appCompletionFromFlat(flattenEnvelope(payload), requestId),
  );
}

/**
 * One stream frame. Non-JSON / non-object payloads degrade to an empty
 * completion (anchor _parse); no business check — only an `event:error`
 * frame raises, and the frame body alone supplies the request id.
 */
export function parseAppFrame(payload: unknown): AppCompletion {
  if (!isRecord(payload)) return {};
  return wrapProtocolErrors(() => appCompletionFromFlat(flattenEnvelope(payload)));
}

/** Truthy string gate: the anchor sends session_id & co only when set. */
function truthyString(value: string | undefined): value is string {
  return isString(value) && value !== '';
}

function buildInput(input: AppCompletionCreateInput): Record<string, unknown> {
  const bag: Record<string, unknown> = {};
  if (input.messages === undefined) {
    bag['prompt'] = input.prompt;
  } else {
    // deepcopy parity: appending the prompt never touches the caller's
    // transcript, nested bags included.
    const msgs = structuredClone(input.messages);
    if (pythonTruthy(input.prompt)) {
      msgs.push({ role: 'user', content: input.prompt });
    }
    bag['messages'] = msgs;
  }
  if (truthyString(input.sessionId)) bag['session_id'] = input.sessionId;
  if (truthyString(input.docReferenceType)) bag['doc_reference_type'] = input.docReferenceType;
  if (input.docTagCodes !== undefined) {
    if (!Array.isArray(input.docTagCodes) || !input.docTagCodes.every(isString)) {
      throw invalidRequest('docTagCodes must be a list of strings');
    }
    // An explicit [] still goes on the wire.
    bag['doc_tag_codes'] = input.docTagCodes;
  }
  if (truthyString(input.memoryId)) bag['memory_id'] = input.memoryId;
  if (pythonTruthy(input.bizParams)) bag['biz_params'] = input.bizParams;
  if (pythonTruthy(input.imageList)) bag['image_list'] = input.imageList;
  if (pythonTruthy(input.fileList)) bag['file_list'] = input.fileList;
  return bag;
}

function buildParameters(input: AppCompletionCreateInput): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  // Non-None merge: false / 0 are deliberate values and still sent.
  if (input.temperature !== undefined) merged['temperature'] = input.temperature;
  if (input.topP !== undefined) merged['top_p'] = input.topP;
  if (input.topK !== undefined) merged['top_k'] = input.topK;
  if (input.seed !== undefined) merged['seed'] = input.seed;
  if (input.hasThoughts !== undefined) merged['has_thoughts'] = input.hasThoughts;
  if (input.ragOptions !== undefined) merged['rag_options'] = input.ragOptions;
  if (input.incrementalOutput !== undefined) merged['incremental_output'] = input.incrementalOutput;
  // The escape hatch wins over the named knobs (anchor merged.update).
  // Spread, not Object.assign: a caller bag with an own "__proto__" key
  // (JSON.parse output) must ride the wire as a plain key, never hit the
  // prototype setter.
  if (pythonTruthy(input.parameters)) return { ...merged, ...input.parameters };
  return merged;
}

/** Validate and build the wire body; `input` + `parameters` always present. */
export function buildAppBody(input: AppCompletionCreateInput): Record<string, unknown> {
  if (!isString(input.appId) || input.appId === '') {
    throw invalidRequest('appId is required');
  }
  if (!pythonTruthy(input.prompt) && !pythonTruthy(input.messages)) {
    throw invalidRequest('prompt or messages is required');
  }
  return { input: buildInput(input), parameters: buildParameters(input) };
}