/**
 * Deployment codec (anchor resources/deployments.py Deployment /
 * DeploymentList / DeploymentEvent). One shape comes back from
 * create/get/scale and nests in list pages; the envelope is flattened
 * with envelope-wins / null-drop rules and a HTTP-200 business code
 * raises service.
 */
import { DashScopeError } from '../../core/errors.js';
import { isRecord, optString, optNumber } from '../../core/json.js';
import { assertNoBusinessError } from '../../core/businessError.js';
import {
  flattenEnvelope,
  wrapProtocolErrors,
  pageFacts,
} from '../../core/pageEnvelope.js';
import { Page, type PageFactsInit } from '../../runtime/page.js';
import type { JobEvent } from '../jobEvents.js';

export const DEPLOYMENTS_PATH = '/deployments';

/** One SSE frame of `/deployments/{id}/stream`; same shape as fine-tune events. */
export type DeploymentEvent = JobEvent;

export interface Deployment {
  deployedModel?: string;
  /** Wire spells it `model_name`; `model` stays accepted. */
  model?: string;
  baseModel?: string;
  status?: string;
  capacity?: number;
  baseCapacity?: number;
  readyCapacity?: number;
  workspaceId?: string;
  chargeType?: string;
  /** Wire aliases: `created_at` / `gmt_create`. */
  createdAt?: string;
  /** Wire aliases: `updated_at` / `gmt_modified`. */
  updatedAt?: string;
  modifier?: string;
  creator?: string;
  requestId?: string;
  /** Unknown wire keys pass through verbatim. */
  [wireKey: string]: unknown;
}

export interface DeploymentListInit extends PageFactsInit {
  deployments: Deployment[];
  requestId?: string;
}

export class DeploymentList extends Page<Deployment> {
  requestId?: string;
  deployments: Deployment[];

  constructor(init: DeploymentListInit) {
    super(init);
    this.deployments = init.deployments;
    if (init.requestId !== undefined) this.requestId = init.requestId;
  }

  get items(): Deployment[] {
    return this.deployments;
  }
}

function protocolError(message: string): DashScopeError {
  return new DashScopeError(message, { kind: 'protocol' });
}

/** Wire keys consumed by the typed fields; the rest pass through. */
const CONSUMED: ReadonlySet<string> = new Set([
  'deployed_model', 'model', 'model_name', 'base_model', 'status',
  'capacity', 'base_capacity', 'ready_capacity', 'workspace_id',
  'charge_type', 'created_at', 'gmt_create', 'updated_at', 'gmt_modified',
  'modifier', 'creator', 'request_id',
]);

function parseDeploymentEntry(flat: Record<string, unknown>): Deployment {
  const deployment: Deployment = {};
  const strings: Array<[keyof Deployment, string[]]> = [
    ['deployedModel', ['deployed_model']],
    ['model', ['model', 'model_name']],
    ['baseModel', ['base_model']],
    ['status', ['status']],
    ['workspaceId', ['workspace_id']],
    ['chargeType', ['charge_type']],
    ['createdAt', ['created_at', 'gmt_create']],
    ['updatedAt', ['updated_at', 'gmt_modified']],
    ['modifier', ['modifier']],
    ['creator', ['creator']],
  ];
  for (const [field, aliases] of strings) {
    for (const alias of aliases) {
      const value = optString(flat, alias);
      if (value !== undefined) {
        (deployment as Record<string, unknown>)[field] = value;
        break;
      }
    }
  }
  const numbers: Array<[keyof Deployment, string]> = [
    ['capacity', 'capacity'],
    ['baseCapacity', 'base_capacity'],
    ['readyCapacity', 'ready_capacity'],
  ];
  for (const [field, key] of numbers) {
    const value = optNumber(flat, key);
    if (value !== undefined) (deployment as Record<string, unknown>)[field] = value;
  }
  for (const [key, value] of Object.entries(flat)) {
    // "__proto__" would replace the prototype instead of passing through.
    if (!CONSUMED.has(key) && key !== '__proto__') deployment[key] = value;
  }
  return deployment;
}

/** create/get/scale snapshot. */
export function parseDeployment(payload: unknown, requestId?: string): Deployment {
  if (!isRecord(payload)) {
    throw protocolError('deployment body must be an object');
  }
  assertNoBusinessError(payload, requestId);
  return wrapProtocolErrors(() => {
    const flat = flattenEnvelope(payload);
    const deployment = parseDeploymentEntry(flat);
    const rid = optString(flat, 'request_id') ?? requestId;
    if (rid !== undefined) deployment.requestId = rid;
    return deployment;
  });
}

/** One page of deployments; non-object entries drop (J1 jobs list precedent). */
export function parseDeploymentList(payload: unknown, requestId?: string): DeploymentList {
  if (!isRecord(payload)) {
    throw protocolError('deployment list body must be an object');
  }
  assertNoBusinessError(payload, requestId);
  return wrapProtocolErrors(() => {
    const flat = flattenEnvelope(payload);
    const raw = flat['deployments'];
    const entries = Array.isArray(raw) ? raw.filter(isRecord) : [];
    const { pageNo, pageSize, totalCount } = pageFacts({ ...flat, deployments: entries }, 'deployments');
    const init: DeploymentListInit = {
      pageNo,
      pageSize,
      totalCount,
      deployments: entries.map(parseDeploymentEntry),
    };
    const rid = optString(flat, 'request_id') ?? requestId;
    if (rid !== undefined) init.requestId = rid;
    return new DeploymentList(init);
  });
}