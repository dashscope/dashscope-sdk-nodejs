/**
 * `client.audio.asr`: batch file transcription (transcribe + jobs over
 * HTTP) and realtime recognition (duplex websocket session), anchor
 * resources/audio/asr.py Asr. recognizeFile drives a local file to
 * completion in one session, the 1.x Recognition.call(file) equivalent.
 */
import { statSync } from 'node:fs';
import { open } from 'node:fs/promises';
import type { RequestPort } from '../../../core/request.js';
import type { RequestOptions } from '../../../config/options.js';
import type { WsEvent, WsPort } from '../../../core/ws.js';
import { invalidRequest } from '../../../core/validate.js';
import type { JobsClock, WaitOptions } from '../../../runtime/jobs/index.js';
import type { Job } from '../../../runtime/jobs/codec.js';
import { TranscriptionJobs } from './jobs.js';
import { Recognition, type RecognizeInput } from './session.js';

/** Local-file chunk size, mirroring 1.x Recognition.call (12800 bytes). */
const FILE_CHUNK_SIZE = 12800;

/** Default batch model (anchor Asr.transcribe). */
const DEFAULT_TRANSCRIBE_MODEL = 'qwen-audio-3.1-asr-flash-filetrans';

export interface TranscribeInput {
  /** Defaults to 'qwen-audio-3.1-asr-flash-filetrans'. */
  model?: string;
  parameters?: Record<string, unknown>;
  phraseId?: string;
  /** Whole-wait budget in milliseconds; the submit keeps options.timeoutMs. */
  timeoutMs?: number;
  pollIntervalMs?: number;
  maxIntervalMs?: number;
}

/** recognizeFile takes no input bag / phrase id / headers (anchor parity). */
export type RecognizeFileInput = Omit<RecognizeInput, 'input' | 'phraseId' | 'headers'>;

export class Asr {
  readonly jobs: TranscriptionJobs;
  #ws: WsPort;

  constructor(port: RequestPort, ws: WsPort, clock?: JobsClock) {
    this.jobs = new TranscriptionJobs(port, clock);
    this.#ws = ws;
  }

  /**
   * Submit and wait; output.results carries per-file transcripts.
   * `input.timeoutMs` is the wait budget (anchor timeout); `options`
   * caps only the submit request (anchor submit_timeout). The signal
   * rides along on both the submit and every poll.
   */
  async transcribe(
    fileUrls: string[],
    input: TranscribeInput = {},
    options?: RequestOptions,
  ): Promise<Job> {
    const job = await this.jobs.create(
      {
        model: input.model ?? DEFAULT_TRANSCRIBE_MODEL,
        fileUrls,
        parameters: input.parameters,
        phraseId: input.phraseId,
      },
      options,
    );
    const waitOptions: WaitOptions = {
      pollIntervalMs: input.pollIntervalMs,
      maxIntervalMs: input.maxIntervalMs,
      timeoutMs: input.timeoutMs,
      signal: options?.signal,
    };
    return this.jobs.wait(job, waitOptions);
  }

  /** Open a started recognition session; the caller owns close(). */
  recognize(input: RecognizeInput): Promise<Recognition> {
    return Recognition.start(this.#ws, input);
  }

  /**
   * Recognize a local audio file, yielding the same events as
   * Recognition.events(). Validation happens eagerly; the session
   * itself opens on first iteration. Early break still closes it.
   */
  recognizeFile(path: string, input: RecognizeFileInput): AsyncGenerator<WsEvent, void, undefined> {
    let size: number;
    try {
      const stat = statSync(path);
      if (!stat.isFile()) throw new Error('not a file');
      size = stat.size;
    } catch {
      throw invalidRequest(`audio file not found: ${path}`);
    }
    if (size === 0) throw invalidRequest(`audio file is empty: ${path}`);
    return this.#streamFileFrames(path, input);
  }

  async *#streamFileFrames(
    path: string,
    input: RecognizeFileInput,
  ): AsyncGenerator<WsEvent, void, undefined> {
    const recognition = await this.recognize(input);
    try {
      const file = await open(path, 'r');
      try {
        for (;;) {
          // A fresh buffer per read: the sent view must not be
          // overwritten by the next chunk while still in flight.
          const chunk = Buffer.alloc(FILE_CHUNK_SIZE);
          const { bytesRead } = await file.read(chunk, 0, FILE_CHUNK_SIZE, null);
          if (bytesRead === 0) break;
          await recognition.sendAudioFrame(chunk.subarray(0, bytesRead));
        }
      } finally {
        await file.close();
      }
      await recognition.stop();
      yield* recognition.events();
    } finally {
      recognition.close();
    }
  }
}