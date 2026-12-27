/**
 * Request body size and JSON nesting depth limits.
 *
 * Fastify defaults to a 1 MiB body limit and parses JSON with no depth cap,
 * allowing deeply nested payloads to exhaust the V8 call stack before route
 * validation runs. This module enforces a tighter byte cap across every
 * content type and scans JSON payloads incrementally as chunks arrive so
 * oversized or deeply nested bodies are rejected before parsing completes.
 */

import type { IncomingMessage } from 'node:http';

import type {
  FastifyBodyParser,
  FastifyContentTypeParser,
  FastifyInstance,
  FastifyRequest,
} from 'fastify';

import { ApiError } from './errors.js';

/** Default maximum request body size in bytes (64 KiB). */
export const DEFAULT_MAX_BODY_BYTES = 64 * 1024;

/** Default maximum nesting depth for JSON objects and arrays. */
export const DEFAULT_MAX_JSON_DEPTH = 32;

const QUOTE = 0x22; // "
const BACKSLASH = 0x5c; // \
const OPEN_BRACE = 0x7b; // {
const CLOSE_BRACE = 0x7d; // }
const OPEN_BRACKET = 0x5b; // [
const CLOSE_BRACKET = 0x5d; // ]

export type BodyLimitOptions = {
  maxBodyBytes?: number;
  maxJsonDepth?: number;
};

type PayloadWithEncodedLength = IncomingMessage & {
  receivedEncodedLength?: number;
};

export function assertPositiveInteger(value: number, name: string): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive integer`);
  }
}

export function payloadTooLargeError(maxBodyBytes: number): ApiError {
  return new ApiError(
    413,
    'payload_too_large',
    `Request body exceeds maximum size of ${maxBodyBytes} bytes`,
  );
}

export function payloadTooDeepError(maxJsonDepth: number): ApiError {
  return new ApiError(
    400,
    'payload_too_deep',
    `JSON nesting depth exceeds maximum of ${maxJsonDepth}`,
  );
}

/**
 * Stateful single-pass JSON nesting depth scanner.
 *
 * Operates on either raw UTF-8 byte chunks (`Uint8Array`) or strings. Because
 * every JSON structural character (`"`, `\`, `{`, `}`, `[`, `]`) is ASCII
 * (< 0x80), UTF-8 multi-byte sequences can never collide with them, so raw
 * byte chunks can be scanned safely across arbitrary chunk boundaries before
 * the payload is decoded or handed to `JSON.parse`.
 */
export class JsonDepthScanner {
  readonly maxDepth: number;
  private depth = 0;
  private inString = false;
  private escaped = false;
  private exceeded = false;

  constructor(maxDepth: number = DEFAULT_MAX_JSON_DEPTH) {
    assertPositiveInteger(maxDepth, 'maxJsonDepth');
    this.maxDepth = maxDepth;
  }

  /**
   * Scans the next chunk. Returns `false` as soon as nesting depth exceeds
   * `maxDepth`, stopping immediately without scanning the rest of the chunk.
   */
  feed(chunk: Uint8Array | string): boolean {
    if (this.exceeded) return false;
    if (typeof chunk === 'string') {
      for (let i = 0; i < chunk.length; i += 1) {
        if (!this.step(chunk.charCodeAt(i))) return false;
      }
      return true;
    }
    for (let i = 0; i < chunk.length; i += 1) {
      if (!this.step(chunk[i]!)) return false;
    }
    return true;
  }

  private step(code: number): boolean {
    if (this.inString) {
      if (this.escaped) {
        this.escaped = false;
      } else if (code === BACKSLASH) {
        this.escaped = true;
      } else if (code === QUOTE) {
        this.inString = false;
      }
      return true;
    }

    if (code === QUOTE) {
      this.inString = true;
    } else if (code === OPEN_BRACE || code === OPEN_BRACKET) {
      this.depth += 1;
      if (this.depth > this.maxDepth) {
        this.exceeded = true;
        return false;
      }
    } else if (code === CLOSE_BRACE || code === CLOSE_BRACKET) {
      // Clamp at 0 so malformed leading closing delimiters cannot create
      // negative depth that would allow deeper nesting later in the input.
      if (this.depth > 0) this.depth -= 1;
    }
    return true;
  }
}

/**
 * Throws `ApiError(400, 'payload_too_deep')` if raw JSON text or UTF-8 bytes
 * exceed `maxDepth` nesting levels.
 */
export function assertJsonMaxDepth(
  input: Uint8Array | string,
  maxDepth: number = DEFAULT_MAX_JSON_DEPTH,
): void {
  const scanner = new JsonDepthScanner(maxDepth);
  if (!scanner.feed(input)) {
    throw payloadTooDeepError(maxDepth);
  }
}

function parseContentLength(header: string | string[] | undefined): number | null {
  const raw = Array.isArray(header) ? header[0] : header;
  if (raw === undefined || raw.trim() === '') return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Builds a streaming Fastify content-type parser for JSON that enforces both
 * byte size and nesting depth on every incoming chunk before delegating to
 * Fastify's default `secure-json-parse` parser.
 */
export function createBoundedJsonParser(
  defaultJsonParser: FastifyBodyParser<string>,
  options: BodyLimitOptions & { serverBodyLimit?: number } = {},
): FastifyContentTypeParser {
  const defaultMaxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const maxJsonDepth = options.maxJsonDepth ?? DEFAULT_MAX_JSON_DEPTH;
  const serverBodyLimit = options.serverBodyLimit;
  assertPositiveInteger(defaultMaxBodyBytes, 'maxBodyBytes');
  assertPositiveInteger(maxJsonDepth, 'maxJsonDepth');

  return function boundedJsonParser(
    req: FastifyRequest,
    payload: IncomingMessage,
    done: (err: Error | null, body?: unknown) => void,
  ): void {
    const routeLimit = req.routeOptions.bodyLimit;
    const limit =
      serverBodyLimit !== undefined && routeLimit !== serverBodyLimit
        ? routeLimit
        : defaultMaxBodyBytes;
    const contentLength = parseContentLength(req.headers['content-length']);

    if (contentLength !== null && contentLength < 0) {
      done(new ApiError(400, 'bad_request', 'Invalid Content-Length header'));
      return;
    }

    if (contentLength !== null && contentLength > limit) {
      done(payloadTooLargeError(limit));
      return;
    }

    const stream = payload as PayloadWithEncodedLength;
    const scanner = new JsonDepthScanner(maxJsonDepth);
    const chunks: Buffer[] = [];
    let receivedLength = 0;
    let finished = false;

    const cleanup = (): void => {
      stream.removeListener('data', onData);
      stream.removeListener('end', onEnd);
      stream.removeListener('error', onError);
    };

    const fail = (err: Error): void => {
      if (finished) return;
      finished = true;
      cleanup();
      chunks.length = 0;
      done(err);
    };

    const onData = (rawChunk: Buffer | string): void => {
      if (finished) return;
      const chunk = typeof rawChunk === 'string' ? Buffer.from(rawChunk) : rawChunk;
      receivedLength += chunk.length;
      const encodedLength = stream.receivedEncodedLength ?? 0;

      if (receivedLength > limit || encodedLength > limit) {
        fail(payloadTooLargeError(limit));
        return;
      }

      if (!scanner.feed(chunk)) {
        fail(payloadTooDeepError(maxJsonDepth));
        return;
      }

      chunks.push(chunk);
    };

    const onError = (err: Error & { statusCode?: number }): void => {
      if (finished) return;
      if (!(typeof err.statusCode === 'number' && err.statusCode >= 400)) {
        err.statusCode = 400;
      }
      fail(err);
    };

    const onEnd = (): void => {
      if (finished) return;
      finished = true;
      cleanup();

      const actualLength = stream.receivedEncodedLength || receivedLength;
      if (contentLength !== null && actualLength !== contentLength) {
        chunks.length = 0;
        done(new ApiError(400, 'bad_request', 'Request body size did not match Content-Length'));
        return;
      }

      const body =
        chunks.length === 0
          ? ''
          : chunks.length === 1
            ? chunks[0]!.toString('utf8')
            : Buffer.concat(chunks, receivedLength).toString('utf8');
      chunks.length = 0;

      const result = defaultJsonParser(req, body, done);
      if (result !== undefined && typeof (result as PromiseLike<unknown>).then === 'function') {
        void (result as Promise<unknown>).then(
          (parsed) => {
            done(null, parsed);
          },
          (err: unknown) => {
            done(err instanceof Error ? err : new Error(String(err)));
          },
        );
      }
    };

    stream.on('data', onData);
    stream.on('end', onEnd);
    stream.on('error', onError);
    stream.resume();
  };
}

/**
 * Installs the bounded streaming JSON parser on a Fastify instance so every
 * route in the instance and its child scopes rejects oversized or deeply
 * nested JSON bodies before parsing completes.
 */
export function installBodyLimits(app: FastifyInstance, options: BodyLimitOptions = {}): void {
  const defaultJsonParser = app.getDefaultJsonParser('error', 'error');
  const serverBodyLimit = app.initialConfig.bodyLimit;
  app.addContentTypeParser(
    'application/json',
    createBoundedJsonParser(defaultJsonParser, {
      ...options,
      ...(serverBodyLimit !== undefined ? { serverBodyLimit } : {}),
    }),
  );
}
