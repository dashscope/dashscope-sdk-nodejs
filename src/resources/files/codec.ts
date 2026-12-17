/**
 * Files catalog codec: native `/files` (multipart upload, paginated
 * list, by-id get/delete). Aligned with the anchor's resources/files.py
 * `_parse_upload` / `_parse_list` / `_parse_file` / `_parse_delete`.
 *
 * The page bag is `data` only (the native files endpoint does not nest
 * under `output`). Upload answers with a one-item `uploaded_files` list
 * even though a single file went up. Drifted item lists degrade to an
 * empty page; drifted key fields raise `protocol`.
 */
import { DashScopeError } from '../../core/errors.js';
import { isRecord, optString, optNumber } from '../../core/json.js';
import { assertNoBusinessError } from '../../core/businessError.js';
import { Page, type PageFactsInit } from '../../runtime/page.js';
import {
  pythonTruthy,
  wrapProtocolErrors,
  envelopeRequestId,
  pageFacts,
} from '../../core/pageEnvelope.js';

export const FILES_PATH = '/files';

export interface File {
  fileId?: string;
  name?: string;
  purpose?: string;
  size?: number;
  /** Wire spells it `uploaded_at`; `upload_time` stays accepted. */
  uploadedAt?: string;
  requestId?: string;
  /** Unknown wire keys pass through verbatim. */
  [wireKey: string]: unknown;
}

export interface FileListInit extends PageFactsInit {
  files: File[];
  requestId?: string;
}

export class FileList extends Page<File> {
  requestId?: string;
  files: File[];

  constructor(init: FileListInit) {
    super(init);
    this.files = init.files;
    if (init.requestId !== undefined) this.requestId = init.requestId;
  }

  get items(): File[] {
    return this.files;
  }
}

export interface DeletionStatus {
  deleted: boolean;
  requestId?: string;
}

function protocolError(message: string): DashScopeError {
  return new DashScopeError(message, { kind: 'protocol' });
}

/** `data` only, truthy pick (anchor `body.get("data") or {}`). */
function dataBag(body: Record<string, unknown>): unknown {
  const data = body['data'];
  return pythonTruthy(data) ? data : {};
}

function parseFileEntry(raw: unknown): File {
  if (!isRecord(raw)) {
    throw protocolError('each file entry must be an object');
  }
  const file: File = {};
  const fileId = optString(raw, 'file_id');
  if (fileId !== undefined) file.fileId = fileId;
  const name = optString(raw, 'name');
  if (name !== undefined) file.name = name;
  const purpose = optString(raw, 'purpose');
  if (purpose !== undefined) file.purpose = purpose;
  const size = optNumber(raw, 'size');
  if (size !== undefined) file.size = size;
  const uploadedAt = optString(raw, 'uploaded_at') ?? optString(raw, 'upload_time');
  if (uploadedAt !== undefined) file.uploadedAt = uploadedAt;
  for (const [key, value] of Object.entries(raw)) {
    if (
      key !== 'file_id' &&
      key !== 'name' &&
      key !== 'purpose' &&
      key !== 'size' &&
      key !== 'uploaded_at' &&
      key !== 'upload_time' &&
      // Envelope facts are reported once per response, not per item.
      key !== 'request_id' &&
      // "__proto__" would replace the prototype; keys already on the
      // object/prototype must not be shadowed (H3 passthrough guard parity).
      key !== '__proto__' &&
      !(key in file)
    ) {
      file[key] = value;
    }
  }
  return file;
}

/** Standalone file with envelope facts merged over entry-owned keys. */
function withEnvelope(file: File, payload: unknown, requestId?: string): File {
  const rid = envelopeRequestId(payload, requestId);
  if (rid !== undefined) file.requestId = rid;
  return file;
}

export function parseFileList(payload: unknown, requestId?: string): FileList {
  if (!isRecord(payload)) {
    throw protocolError('files body must be an object');
  }
  assertNoBusinessError(payload, requestId);
  return wrapProtocolErrors(() => {
    const { entries, pageNo, pageSize, totalCount } = pageFacts(dataBag(payload), 'files');
    const init: FileListInit = {
      pageNo,
      pageSize,
      totalCount,
      files: entries.map(parseFileEntry),
    };
    const rid = envelopeRequestId(payload, requestId);
    if (rid !== undefined) init.requestId = rid;
    return new FileList(init);
  });
}

/** `get` response: `data` dict merged with the envelope, else envelope only. */
export function parseFile(payload: unknown, requestId?: string): File {
  if (!isRecord(payload)) {
    throw protocolError('files body must be an object');
  }
  assertNoBusinessError(payload, requestId);
  return wrapProtocolErrors(() => {
    const data = payload['data'];
    const file = isRecord(data) ? parseFileEntry(data) : {};
    return withEnvelope(file, payload, requestId);
  });
}

/** Upload response: first of `data.uploaded_files`, else envelope only. */
export function parseFileUpload(payload: unknown, requestId?: string): File {
  if (!isRecord(payload)) {
    throw protocolError('files body must be an object');
  }
  assertNoBusinessError(payload, requestId);
  return wrapProtocolErrors(() => {
    const data = dataBag(payload);
    let entry: unknown = data;
    if (isRecord(data) && 'uploaded_files' in data) {
      // The endpoint always answers with a list even for one file.
      const uploaded = data['uploaded_files'];
      if (pythonTruthy(uploaded) && !Array.isArray(uploaded)) {
        throw protocolError('uploaded_files must be an array');
      }
      entry = Array.isArray(uploaded) && uploaded.length > 0 ? uploaded[0] : {};
    }
    const file = isRecord(entry) ? parseFileEntry(entry) : {};
    return withEnvelope(file, payload, requestId);
  });
}

/** Delete response: `data.deleted` when present, else true. */
export function parseDeletion(payload: unknown, requestId?: string): DeletionStatus {
  if (!isRecord(payload)) {
    throw protocolError('files body must be an object');
  }
  assertNoBusinessError(payload, requestId);
  return wrapProtocolErrors(() => {
    const data = payload['data'];
    const deleted = isRecord(data) && 'deleted' in data ? Boolean(data['deleted']) : true;
    const status: DeletionStatus = { deleted };
    const rid = envelopeRequestId(payload, requestId);
    if (rid !== undefined) status.requestId = rid;
    return status;
  });
}