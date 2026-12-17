/**
 * Multipart form encoding for buffered uploads. Pure bytes-in/bytes-out:
 * the transport rebuilds the body per attempt with a fresh boundary, so
 * retries re-send the full payload rather than a drained handle.
 */
import { randomBytes } from 'node:crypto';
import type { MultipartForm } from '../../core/request.js';

export function mintBoundary(): string {
  return `----dashscope-${randomBytes(16).toString('hex')}`;
}

/**
 * Quoted-string safety for content-disposition parameters: CR/LF would
 * inject part headers and a bare quote would break the parameter.
 */
function quotedSafe(value: string): string {
  return value.replace(/["\r\n]/g, '_');
}

export function encodeMultipart(form: MultipartForm, boundary: string): Buffer {
  const parts: Buffer[] = [];
  for (const [name, value] of Object.entries(form.fields ?? {})) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\n` +
          `content-disposition: form-data; name="${quotedSafe(name)}"\r\n\r\n` +
          `${value}\r\n`,
        'utf8',
      ),
    );
  }
  const file = form.file;
  // CR/LF in a caller-supplied content type would inject part headers.
  const contentType = (file.contentType ?? 'application/octet-stream').replace(/[\r\n]/g, '_');
  parts.push(
    Buffer.from(
      `--${boundary}\r\n` +
        `content-disposition: form-data; name="${quotedSafe(file.field)}"; filename="${quotedSafe(file.filename)}"\r\n` +
        `content-type: ${contentType}\r\n\r\n`,
      'utf8',
    ),
  );
  // Zero-copy view: concat alone materializes the body (large training
  // files must not be copied twice per attempt).
  parts.push(Buffer.from(file.content.buffer, file.content.byteOffset, file.content.byteLength));
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'));
  return Buffer.concat(parts);
}