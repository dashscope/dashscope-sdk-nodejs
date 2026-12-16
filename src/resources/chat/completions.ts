/**
 * Shared chat execution engine behind `chat.completions` and
 * `multimodal.chat` — the Node counterpart of the anchor's
 * resources/chat/completions.py `_build_request` + `_send`.
 *
 * Owns the incrementalOutput rules: `false` asks for cumulative
 * snapshots; native models that only stream incrementally get a
 * client-side merge (wire stays incremental_output=true so the escape
 * hatch cannot double the merge); exempt models honor the flag
 * server-side; compatible protocols always merge client-side.
 */
import { DashScopeError } from '../../core/errors.js';
import type { RequestPort, RequestSpec } from '../../core/request.js';
import type { RequestOptions } from '../../config/options.js';
import type {
  ChatCompletion,
  MultimodalChatCreateInput,
} from '../../protocols/chatContract.js';
import type { ChatProtocol } from '../../protocols/protocol.js';
import { ChatStream } from './stream.js';

// tts / omni / qwen-deep-research honor incremental_output=False on the
// server; every other model streams incrementally only (anchor _params).
const SERVER_SIDE_MODELS = ['tts', 'omni', 'qwen-deep-research'];

function honorsServerSideIncremental(model: string): boolean {
  // Non-string models fail later in buildChatRequest as invalid_request;
  // never let toLowerCase() leak a raw TypeError first (anchor _params).
  if (typeof model !== 'string') return false;
  const lowered = model.toLowerCase();
  return SERVER_SIDE_MODELS.some((name) => lowered.includes(name));
}

export async function executeChat(
  port: RequestPort,
  protocol: ChatProtocol,
  input: MultimodalChatCreateInput,
  options?: RequestOptions,
  multimodal = false,
): Promise<ChatCompletion | ChatStream> {
  const nativeMultimodal = multimodal && protocol.name === 'native';
  if (input.extraInput !== undefined && !nativeMultimodal) {
    throw new DashScopeError(
      'extraInput requires multimodal.chat with the native protocol',
      { kind: 'invalid_request' },
    );
  }
  if (input.messages === undefined && !nativeMultimodal) {
    throw new DashScopeError('messages must be a non-empty array', {
      kind: 'invalid_request',
    });
  }
  const stream = input.stream === true;

  let mergeIncremental = false;
  let extraParameters = input.extraParameters;
  if (stream && input.incrementalOutput !== undefined) {
    if (protocol.name === 'native') {
      if (
        input.incrementalOutput === false &&
        !honorsServerSideIncremental(input.model)
      ) {
        mergeIncremental = true;
        // Force the wire incremental while merging client-side, so an
        // escape-hatch incremental_output=false cannot double the merge.
        extraParameters = { ...extraParameters, incremental_output: true };
      } else {
        extraParameters = {
          ...extraParameters,
          incremental_output: input.incrementalOutput,
        };
      }
    } else if (input.incrementalOutput === false) {
      mergeIncremental = true;
    }
  }
  // A wire value of false means the server itself streams cumulative
  // snapshots; the final message is each choice's last snapshot then.
  const serverCumulative =
    stream &&
    !mergeIncremental &&
    protocol.name === 'native' &&
    extraParameters?.['incremental_output'] === false;

  const request = protocol.buildChatRequest(
    { ...input, messages: input.messages ?? [], extraParameters },
    stream,
    {
      path: multimodal ? protocol.multimodalPath : undefined,
      allowEmptyMessages: nativeMultimodal,
    },
  );
  if (
    nativeMultimodal &&
    (input.extraInput !== undefined || input.messages === undefined)
  ) {
    const body = request.body as { input?: Record<string, unknown> };
    const inputBag: Record<string, unknown> = { ...(body.input ?? {}) };
    if (input.messages === undefined) {
      delete inputBag['messages'];
    }
    Object.assign(inputBag, input.extraInput ?? {});
    request.body = { ...request.body, input: inputBag };
  }

  const spec: RequestSpec = {
    route: protocol.route,
    method: 'POST',
    path: request.path,
    headers: request.headers,
    body: request.body,
    responseMode: stream ? 'stream' : 'json',
    retryable: false,
    // 1.x tags the whole chat family "aigc"; media routing keeps the tag.
    module: 'aigc',
  };
  if (!stream) {
    const response = await port.json(spec, options);
    return protocol.parseCompletion(response.body, response.requestId);
  }
  const response = await port.stream(spec, options);
  return new ChatStream(response.stream, {
    requestId: response.requestId,
    clientRequestId: response.clientRequestId,
    protocol,
    mergeIncremental,
    serverCumulative,
  });
}