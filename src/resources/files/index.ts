/**
 * Files resource: `client.files.upload/list/get/delete`. Native `/files`
 * catalog; upload is a buffered multipart POST (retries re-send the full
 * body). Aligned with the anchor's resources/files.py.
 *
 * A missing file arrives as a 400-family `InvalidParameter` ("File not
 * found."), never a 404. The anchor reclassifies it to a NotFoundError
 * subclass; Node's unified kind contract keeps kind `http` with the
 * server's code/status/requestId/message preserved verbatim.
 */
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { isRecord, isString } from '../../core/json.js';
import type { RequestPort } from '../../core/request.js';
import type { RequestOptions } from '../../config/options.js';
import { invalidRequest, positiveInt } from '../../core/validate.js';
import {
  FILES_PATH,
  parseFileList,
  parseFile,
  parseFileUpload,
  parseDeletion,
  type File,
  type FileList,
  type DeletionStatus,
} from './codec.js';

export interface FileUploadInput {
  filePath: string;
  /** Local validation only; never sent on the wire. Default fine-tune. */
  purpose?: string;
  description?: string;
}

export interface FilesListInput {
  pageNo?: number;
  pageSize?: number;
}

/** An empty id would collapse the path onto the list endpoint. */
function requireFileId(fileId: string): void {
  if (!isString(fileId) || fileId.trim() === '') {
    throw invalidRequest('file_id must be a non-empty string');
  }
}

/** Every line must parse as JSON (anchor fine-tune jsonl gate). */
function assertJsonl(content: Uint8Array, filePath: string): void {
  let text: string;
  try {
    // Fatal decode: bad UTF-8 must not slip through as U+FFFD (the
    // anchor's text-mode read raises UnicodeDecodeError on it).
    text = new TextDecoder('utf-8', { fatal: true }).decode(content);
  } catch {
    throw invalidRequest(`file ${filePath} is not valid UTF-8`);
  }
  if (text === '') return;
  // Universal newlines, matching Python text-mode line iteration.
  const lines = text.split(/\r\n|\r|\n/);
  // A trailing newline terminates the last line; it is not a new line.
  if (lines[lines.length - 1] === '') lines.pop();
  for (const line of lines) {
    try {
      JSON.parse(line);
    } catch {
      throw invalidRequest(`file ${filePath} is not in valid jsonl format`);
    }
  }
}

function readUploadBytes(filePath: string): Buffer {
  try {
    return readFileSync(filePath);
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    if ((cause as NodeJS.ErrnoException)?.code === 'ENOENT') {
      throw invalidRequest(`file not found: ${filePath}`, 'sdk.IoError');
    }
    throw invalidRequest(`Local I/O failed: ${message}`, 'sdk.IoError');
  }
}

export class Files {
  #port: RequestPort;

  constructor(port: RequestPort) {
    this.#port = port;
  }

  async upload(input: FileUploadInput, options?: RequestOptions): Promise<File> {
    if (input === null || typeof input !== 'object' || !isString(input.filePath) || input.filePath === '') {
      throw invalidRequest('filePath must be a non-empty string');
    }
    const purpose = input.purpose ?? 'fine-tune';
    if (!isString(purpose)) {
      throw invalidRequest('purpose must be a string');
    }
    if (input.description !== undefined && !isString(input.description)) {
      throw invalidRequest('description must be a string');
    }
    const content = readUploadBytes(input.filePath);
    if (purpose === 'fine-tune' || purpose === 'fine_tune') {
      assertJsonl(content, input.filePath);
    }
    const response = await this.#port.json(
      {
        route: 'native',
        method: 'POST',
        path: FILES_PATH,
        multipart: {
          ...(input.description !== undefined
            ? { fields: { descriptions: input.description } }
            : {}),
          file: {
            field: 'files',
            filename: basename(input.filePath),
            content,
          },
        },
        responseMode: 'json',
        // Buffered bytes: the retry budget re-sends the full body.
        retryable: true,
        module: 'files',
      },
      options,
    );
    return parseFileUpload(response.body, response.requestId);
  }

  async list(input: FilesListInput = {}, options?: RequestOptions): Promise<FileList> {
    if (!isRecord(input)) {
      throw invalidRequest('list input must be an object');
    }
    const pageNo = input.pageNo === undefined ? 1 : positiveInt(input.pageNo, 'pageNo');
    const pageSize = input.pageSize === undefined ? 10 : positiveInt(input.pageSize, 'pageSize');
    const response = await this.#port.json(
      {
        route: 'native',
        method: 'GET',
        path: FILES_PATH,
        query: { page_no: String(pageNo), page_size: String(pageSize) },
        responseMode: 'json',
        retryable: true,
        module: 'files',
      },
      options,
    );
    return parseFileList(response.body, response.requestId).bindPagination(
      (nextNo, nextSize) => this.list({ pageNo: nextNo, pageSize: nextSize }, options),
      pageNo,
      pageSize,
    );
  }

  async get(fileId: string, options?: RequestOptions): Promise<File> {
    requireFileId(fileId);
    const response = await this.#port.json(
      {
        route: 'native',
        method: 'GET',
        path: `${FILES_PATH}/${encodeURIComponent(fileId)}`,
        responseMode: 'json',
        retryable: true,
        module: 'files',
      },
      options,
    );
    return parseFile(response.body, response.requestId);
  }

  async delete(fileId: string, options?: RequestOptions): Promise<DeletionStatus> {
    requireFileId(fileId);
    const response = await this.#port.json(
      {
        route: 'native',
        method: 'DELETE',
        path: `${FILES_PATH}/${encodeURIComponent(fileId)}`,
        responseMode: 'json',
        retryable: true,
        module: 'files',
      },
      options,
    );
    return parseDeletion(response.body, response.requestId);
  }
}