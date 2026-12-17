/**
 * Hot-phrase codec (anchor resources/audio/phrases.py Phrase /
 * PhraseList). A phrase set is a compile job in disguise: the resource
 * ID prefers `phrase_id`, then the compiled `finetuned_output`, then
 * the legacy `job_id`; the latter two also pass through verbatim.
 * Unlike the catalog pages, a missing total reads as 0, not len(items).
 */
import { DashScopeError } from '../../../core/errors.js';
import { isRecord, optString, optNumber } from '../../../core/json.js';
import { flattenEnvelope, wrapProtocolErrors } from '../../../core/pageEnvelope.js';
import { Page, type PageFactsInit } from '../../../runtime/page.js';
import { audioRequestId, assertAudioBusinessError } from '../shared.js';

export interface Phrase {
  /** Wire aliases: `phrase_id` / `finetuned_output` / `job_id`. */
  phraseId?: string;
  status?: string;
  requestId?: string;
  [wireKey: string]: unknown;
}

/** Only the aliased id and status are consumed; job ids pass through. */
const PHRASE_CONSUMED: ReadonlySet<string> = new Set([
  'phrase_id', 'status', 'request_id',
]);

/** Typed camelCase fields; a wire key never shadows them, set or not
 * (requestId lands after the passthrough loop, so `in` alone is not enough). */
const PHRASE_TYPED: ReadonlySet<string> = new Set(['phraseId', 'requestId']);

function phraseFromFlat(flat: Record<string, unknown>): Phrase {
  const result: Phrase = {};
  for (const alias of ['phrase_id', 'finetuned_output', 'job_id']) {
    const value = optString(flat, alias);
    if (value !== undefined) {
      result.phraseId = value;
      break;
    }
  }
  const status = optString(flat, 'status');
  if (status !== undefined) result.status = status;
  for (const [key, value] of Object.entries(flat)) {
    // A wire camelCase key must not overwrite a mapped field or block
    // the resolved requestId (the anchor keeps extras in a separate bag).
    if (
      !PHRASE_CONSUMED.has(key) && !PHRASE_TYPED.has(key) &&
      key !== '__proto__' && !(key in result)
    ) {
      result[key] = value;
    }
  }
  return result;
}

function phraseFlat(
  payload: unknown,
  headerId?: string,
): { flat: Record<string, unknown>; requestId?: string } {
  if (!isRecord(payload)) {
    throw new DashScopeError('phrase body must be an object', { kind: 'protocol' });
  }
  const requestId = audioRequestId(payload, undefined, headerId);
  assertAudioBusinessError(payload, requestId);
  return { flat: flattenEnvelope(payload), requestId };
}

export function parsePhrase(payload: unknown, headerId?: string): Phrase {
  return wrapProtocolErrors(() => {
    const { flat, requestId } = phraseFlat(payload, headerId);
    const result = phraseFromFlat(flat);
    if (result.requestId === undefined && requestId !== undefined) {
      result.requestId = requestId;
    }
    return result;
  });
}

export interface PhraseListInit extends PageFactsInit {
  phrases: Phrase[];
  requestId?: string;
}

export class PhraseList extends Page<Phrase> {
  requestId?: string;
  phrases: Phrase[];

  constructor(init: PhraseListInit) {
    super(init);
    this.phrases = init.phrases;
    if (init.requestId !== undefined) this.requestId = init.requestId;
  }

  get items(): Phrase[] {
    return this.phrases;
  }
}

/** First array among the wire aliases; a drifted list reads as empty. */
function phraseEntries(flat: Record<string, unknown>): Phrase[] {
  for (const key of ['phrases', 'jobs', 'outputs', 'finetuned_outputs']) {
    const value = flat[key];
    if (Array.isArray(value)) return value.filter(isRecord).map(phraseFromFlat);
  }
  return [];
}

export function parsePhraseList(payload: unknown, headerId?: string): PhraseList {
  return wrapProtocolErrors(() => {
    const { flat, requestId } = phraseFlat(payload, headerId);
    const init: PhraseListInit = {
      pageNo: optNumber(flat, 'page_no') ?? 1,
      pageSize: optNumber(flat, 'page_size') ?? 10,
      // The anchor defaults to 0 here, not the item count.
      totalCount: optNumber(flat, 'total_count') ?? optNumber(flat, 'total') ?? 0,
      phrases: phraseEntries(flat),
    };
    if (requestId !== undefined) init.requestId = requestId;
    return new PhraseList(init);
  });
}