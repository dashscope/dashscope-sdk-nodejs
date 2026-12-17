/**
 * Deployments resource: `client.deployments.create/get/list/scale/
 * delete/streamEvents` (anchor resources/deployments.py). Wire contract
 * follows the 1.x REST surface; create spells the model `model_name`
 * and scale is a PUT carrying both the id and the new capacity.
 *
 * 1.x tags this API "finetune" (Deployments lives in dashscope.finetune);
 * the module tag stays `finetune` on the wire.
 */
import { isRecord, isString } from '../../core/json.js';
import type { RequestPort } from '../../core/request.js';
import type { RequestOptions } from '../../config/options.js';
import { invalidRequest, positiveInt } from '../../core/validate.js';
import { parseJobStatus, type JobStatus } from '../../core/jobStatus.js';
import { streamJobEvents } from '../jobEvents.js';
import {
  DEPLOYMENTS_PATH,
  parseDeployment,
  parseDeploymentList,
  type Deployment,
  type DeploymentList,
  type DeploymentEvent,
} from './codec.js';

export interface DeploymentCreateInput {
  /** Wire spells it `model_name`. */
  model: string;
  capacity: number;
  modelVersion?: string;
  suffix?: string;
  plan?: string;
  templateId?: string;
  /** MU deployments require both deploySpec and billingMethod. */
  deploySpec?: Record<string, unknown>;
  billingMethod?: string;
}

export interface DeploymentsListInput {
  pageNo?: number;
  pageSize?: number;
}

/** An empty id would collapse the path onto the list endpoint. */
function requireDeployedModel(deployedModel: string): void {
  if (!isString(deployedModel) || deployedModel.trim() === '') {
    throw invalidRequest('deployed_model must be a non-empty string');
  }
}

function deploymentPath(deployedModel: string): string {
  return `${DEPLOYMENTS_PATH}/${encodeURIComponent(deployedModel)}`;
}

export class Deployments {
  #port: RequestPort;

  constructor(port: RequestPort) {
    this.#port = port;
  }

  async create(input: DeploymentCreateInput, options?: RequestOptions): Promise<Deployment> {
    if (!isRecord(input) || !isString(input.model) || input.model === '') {
      throw invalidRequest('model must be a non-empty string');
    }
    const capacity = positiveInt(input.capacity, 'capacity');
    const optionalStrings: Array<[string, unknown]> = [
      ['model_version', input.modelVersion],
      ['suffix', input.suffix],
      ['plan', input.plan],
      ['template_id', input.templateId],
      ['billing_method', input.billingMethod],
    ];
    const extra: Record<string, string> = {};
    for (const [key, value] of optionalStrings) {
      if (value !== undefined && value !== null) {
        if (!isString(value)) {
          throw invalidRequest(`${key} must be a string`);
        }
        extra[key] = value;
      }
    }
    if (input.deploySpec !== undefined && input.deploySpec !== null && !isRecord(input.deploySpec)) {
      throw invalidRequest('deploySpec must be an object');
    }
    const response = await this.#port.json(
      {
        route: 'native',
        method: 'POST',
        path: DEPLOYMENTS_PATH,
        body: {
          model_name: input.model,
          capacity,
          ...extra,
          ...(input.deploySpec !== undefined && input.deploySpec !== null
            ? { deploy_spec: input.deploySpec }
            : {}),
        },
        responseMode: 'json',
        // Buffered JSON body: the retry budget may replay the submit.
        retryable: true,
        module: 'finetune',
      },
      options,
    );
    return parseDeployment(response.body, response.requestId);
  }

  async get(deployedModel: string, options?: RequestOptions): Promise<Deployment> {
    requireDeployedModel(deployedModel);
    const response = await this.#port.json(
      {
        route: 'native',
        method: 'GET',
        path: deploymentPath(deployedModel),
        responseMode: 'json',
        retryable: true,
        module: 'finetune',
      },
      options,
    );
    return parseDeployment(response.body, response.requestId);
  }

  async list(input: DeploymentsListInput = {}, options?: RequestOptions): Promise<DeploymentList> {
    if (!isRecord(input)) {
      throw invalidRequest('list input must be an object');
    }
    const pageNo = input.pageNo === undefined ? 1 : positiveInt(input.pageNo, 'pageNo');
    const pageSize = input.pageSize === undefined ? 10 : positiveInt(input.pageSize, 'pageSize');
    const response = await this.#port.json(
      {
        route: 'native',
        method: 'GET',
        path: DEPLOYMENTS_PATH,
        query: { page_no: String(pageNo), page_size: String(pageSize) },
        responseMode: 'json',
        retryable: true,
        module: 'finetune',
      },
      options,
    );
    return parseDeploymentList(response.body, response.requestId).bindPagination(
      (nextNo, nextSize) => this.list({ pageNo: nextNo, pageSize: nextSize }, options),
      pageNo,
      pageSize,
    );
  }

  /** Resize a deployment; the PUT body repeats the id alongside capacity. */
  async scale(deployedModel: string, capacity: number, options?: RequestOptions): Promise<Deployment> {
    requireDeployedModel(deployedModel);
    const size = positiveInt(capacity, 'capacity');
    const response = await this.#port.json(
      {
        route: 'native',
        method: 'PUT',
        path: `${deploymentPath(deployedModel)}/scale`,
        body: { deployed_model: deployedModel, capacity: size },
        responseMode: 'json',
        retryable: true,
        module: 'finetune',
      },
      options,
    );
    return parseDeployment(response.body, response.requestId);
  }

  /** Delete a deployment; the job status reports the teardown. */
  async delete(deployedModel: string, options?: RequestOptions): Promise<JobStatus> {
    requireDeployedModel(deployedModel);
    const response = await this.#port.json(
      {
        route: 'native',
        method: 'DELETE',
        path: deploymentPath(deployedModel),
        responseMode: 'json',
        retryable: true,
        module: 'finetune',
      },
      options,
    );
    return parseJobStatus(response.body, response.requestId);
  }

  /** SSE deployment events; an `event:error` frame raises and ends the stream. */
  streamEvents(deployedModel: string, options?: RequestOptions): AsyncGenerator<DeploymentEvent, void, undefined> {
    requireDeployedModel(deployedModel);
    return streamJobEvents(this.#port, `${deploymentPath(deployedModel)}/stream`, options);
  }
}