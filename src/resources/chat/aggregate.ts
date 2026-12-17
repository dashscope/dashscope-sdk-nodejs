/**
 * Chunk folding for chat streams — the Node counterpart of the anchor's
 * resources/chat/completions.py `_aggregate`, `_cumulative_chunk` and
 * `_merge_tool_calls`. Every parsed chunk is folded on arrival so the
 * final message is available whether or not the consumer aggregates.
 *
 * Two frame shapes: incremental deltas concatenate per choice.index;
 * server-side cumulative snapshots (native wire incremental_output=false)
 * keep each choice's last snapshot instead of concatenating.
 */
import type {
  ChatCompletion,
  ChatCompletionChunk,
  ChatCompletionMessage,
  Choice,
  Delta,
  SearchInfo,
  StreamChoice,
  ToolCall,
  Usage,
} from '../../protocols/chatContract.js';

function cloneToolCall(call: ToolCall): ToolCall {
  const fn: ToolCall['function'] = { arguments: call.function.arguments };
  if (call.function.name !== undefined) fn.name = call.function.name;
  const out: ToolCall = { type: call.type, function: fn };
  if (call.id !== undefined) out.id = call.id;
  if (call.index !== undefined) out.index = call.index;
  return out;
}

/**
 * OpenAI streams tool_calls as fragments addressed by `index`; native
 * chunks carry cumulative snapshots. When no fragment carries an index,
 * the delta list replaces the accumulated one wholesale; otherwise
 * id/type overwrite and name/arguments concatenate per slot.
 */
export function mergeToolCalls(
  existing: ToolCall[] | undefined,
  deltaCalls: ToolCall[],
): ToolCall[] {
  if (deltaCalls.every((call) => call.index === undefined)) {
    return deltaCalls.map(cloneToolCall);
  }
  const merged = (existing ?? []).map(cloneToolCall);
  for (const call of deltaCalls) {
    const index = call.index ?? 0;
    while (merged.length <= index) {
      merged.push({ type: 'function', function: { arguments: '' } });
    }
    const target = merged[index]!;
    if (call.id) target.id = call.id;
    if (call.type) target.type = call.type;
    if (call.function.name) {
      target.function.name = (target.function.name ?? '') + call.function.name;
    }
    if (call.function.arguments) {
      target.function.arguments += call.function.arguments;
    }
  }
  return merged;
}

interface ChoiceSlot {
  role?: string;
  content: string;
  reasoning: string;
  signature: string;
  contentParts?: Array<Record<string, unknown>>;
  /** Cumulative snapshot (Anthropic thinking); latest frame wins. */
  reasoningBlocks?: Array<Record<string, unknown>>;
  toolCalls?: ToolCall[];
  finishReason?: string;
}

function newSlot(): ChoiceSlot {
  return { content: '', reasoning: '', signature: '' };
}

/**
 * Folds raw chunks into per-choice accumulators plus envelope fields
 * (last non-empty wins, matching the anchor). Also records each choice's
 * last snapshot for server-cumulative streams.
 */
export class ChatAggregator {
  #slots = new Map<number, ChoiceSlot>();
  #last = new Map<number, StreamChoice>();
  #requestId: string | undefined;
  #model: string | undefined;
  #usage: Usage | undefined;
  #searchInfo: SearchInfo | undefined;

  push(chunk: ChatCompletionChunk): void {
    if (chunk.requestId) this.#requestId = chunk.requestId;
    if (chunk.model) this.#model = chunk.model;
    if (chunk.usage !== undefined) this.#usage = chunk.usage;
    if (chunk.searchInfo !== undefined) this.#searchInfo = chunk.searchInfo;
    for (const choice of chunk.choices) {
      this.#last.set(choice.index, choice);
      let slot = this.#slots.get(choice.index);
      if (slot === undefined) {
        slot = newSlot();
        this.#slots.set(choice.index, slot);
      }
      const delta = choice.delta;
      if (delta.role) slot.role = delta.role;
      if (delta.content) slot.content += delta.content;
      if (delta.reasoningContent) slot.reasoning += delta.reasoningContent;
      if (delta.reasoningSignature) slot.signature += delta.reasoningSignature;
      // Generated media arrives as whole payloads; keep the latest.
      if (delta.contentParts !== undefined) slot.contentParts = delta.contentParts;
      if (delta.reasoningBlocks !== undefined) {
        slot.reasoningBlocks = delta.reasoningBlocks;
      }
      if (delta.toolCalls && delta.toolCalls.length > 0) {
        slot.toolCalls = mergeToolCalls(slot.toolCalls, delta.toolCalls);
      }
      if (choice.finishReason) slot.finishReason = choice.finishReason;
    }
  }

  /** Cumulative snapshot of one frame's choices (merge mode yielding). */
  cumulativeChoices(chunk: ChatCompletionChunk): StreamChoice[] {
    return chunk.choices.map((choice) => {
      const slot = this.#slots.get(choice.index) ?? newSlot();
      const delta: Delta = {};
      if (slot.role !== undefined) delta.role = slot.role;
      delta.content = slot.content === '' ? null : slot.content;
      if (slot.reasoning !== '') delta.reasoningContent = slot.reasoning;
      if (slot.signature !== '') delta.reasoningSignature = slot.signature;
      if (slot.contentParts !== undefined) delta.contentParts = slot.contentParts;
      if (slot.reasoningBlocks !== undefined) {
        delta.reasoningBlocks = slot.reasoningBlocks;
      }
      if (slot.toolCalls !== undefined) delta.toolCalls = slot.toolCalls;
      const snapshot: StreamChoice = { index: choice.index, delta };
      if (choice.finishReason !== undefined) {
        snapshot.finishReason = choice.finishReason;
      }
      return snapshot;
    });
  }

  /** The aggregated completion; call only after the stream drained. */
  final(serverCumulative: boolean): ChatCompletion {
    const choices: Choice[] = serverCumulative
      ? this.#finalFromSnapshots()
      : this.#finalFromDeltas();
    const completion: ChatCompletion = { choices };
    if (this.#requestId !== undefined) completion.requestId = this.#requestId;
    if (this.#model !== undefined) completion.model = this.#model;
    if (this.#usage !== undefined) completion.usage = this.#usage;
    if (this.#searchInfo !== undefined) completion.searchInfo = this.#searchInfo;
    return completion;
  }

  #finalFromDeltas(): Choice[] {
    const choices: Choice[] = [];
    for (const index of [...this.#slots.keys()].sort((a, b) => a - b)) {
      const slot = this.#slots.get(index)!;
      const message: ChatCompletionMessage = {
        role: slot.role ?? 'assistant',
        content: slot.content === '' ? null : slot.content,
      };
      if (slot.reasoning !== '') message.reasoningContent = slot.reasoning;
      if (slot.signature !== '') message.reasoningSignature = slot.signature;
      if (slot.contentParts !== undefined) message.contentParts = slot.contentParts;
      if (slot.reasoningBlocks !== undefined) {
        message.reasoningBlocks = slot.reasoningBlocks;
      }
      if (slot.toolCalls !== undefined) message.toolCalls = slot.toolCalls;
      const choice: Choice = { index, message };
      if (slot.finishReason !== undefined) choice.finishReason = slot.finishReason;
      choices.push(choice);
    }
    return choices;
  }

  /** Server-cumulative streams: each choice's last snapshot, verbatim. */
  #finalFromSnapshots(): Choice[] {
    const choices: Choice[] = [];
    for (const index of [...this.#last.keys()].sort((a, b) => a - b)) {
      const snapshot = this.#last.get(index)!;
      const delta = snapshot.delta;
      const message: ChatCompletionMessage = {
        role: delta.role ?? 'assistant',
      };
      if (delta.content !== undefined) message.content = delta.content;
      if (delta.reasoningContent !== undefined) {
        message.reasoningContent = delta.reasoningContent;
      }
      if (delta.reasoningSignature !== undefined) {
        message.reasoningSignature = delta.reasoningSignature;
      }
      if (delta.contentParts !== undefined) message.contentParts = delta.contentParts;
      if (delta.reasoningBlocks !== undefined) {
        message.reasoningBlocks = delta.reasoningBlocks;
      }
      if (delta.toolCalls !== undefined) message.toolCalls = delta.toolCalls;
      const choice: Choice = { index, message };
      if (snapshot.finishReason !== undefined) {
        choice.finishReason = snapshot.finishReason;
      }
      choices.push(choice);
    }
    return choices;
  }
}