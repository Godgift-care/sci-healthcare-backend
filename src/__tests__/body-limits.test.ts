import { EventEmitter } from 'node:events';
import http, { type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';

import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  assertJsonMaxDepth,
  assertPositiveInteger,
  createBoundedJsonParser,
  DEFAULT_MAX_BODY_BYTES,
  DEFAULT_MAX_JSON_DEPTH,
  installBodyLimits,
  JsonDepthScanner,
} from '../lib/body-limits.js';
import { ApiError, errorEnvelope } from '../lib/errors.js';

function nestedObject(depth: number): string {
  return '{"a":'.repeat(depth) + '1' + '}'.repeat(depth);
}

function nestedArray(depth: number): string {
  return '['.repeat(depth) + '1' + ']'.repeat(depth);
}

function createBoundedTestApp(
  opts: { bodyLimit?: number; maxJsonDepth?: number } = {},
): FastifyInstance {
  const bodyLimit = opts.bodyLimit ?? DEFAULT_MAX_BODY_BYTES;
  const maxJsonDepth = opts.maxJsonDepth ?? DEFAULT_MAX_JSON_DEPTH;

  const app = Fastify({ logger: false, bodyLimit });
  installBodyLimits(app, { maxBodyBytes: bodyLimit, maxJsonDepth });

  app.setErrorHandler((err, req, reply) => {
    const { statusCode, body, headers } = errorEnvelope(err, req.headers['accept-language']);
    for (const [name, value] of Object.entries(headers ?? {})) reply.header(name, value);
    reply.code(statusCode).send(body);
  });

  app.post('/echo', async (req) => ({ body: req.body }));
  app.put('/echo', async (req) => ({ body: req.body }));
  app.patch('/echo', async (req) => ({ body: req.body }));
  app.delete('/echo', async (req) => ({ body: req.body }));
  app.post('/tight', { bodyLimit: 64 }, async (req) => ({ body: req.body }));

  app.register(
    async (v1) => {
      v1.post('/scoped', async (req) => ({ body: req.body }));
    },
    { prefix: '/v1' },
  );

  return app;
}

describe('JsonDepthScanner and assertJsonMaxDepth', () => {
  it('accepts root JSON primitives at depth 0', () => {
    for (const primitive of ['null', 'true', 'false', '42', '"hello"']) {
      expect(() => assertJsonMaxDepth(primitive, 1)).not.toThrow();
    }
  });

  it('enforces exact object and array depth boundaries', () => {
    expect(() => assertJsonMaxDepth(nestedObject(4), 4)).not.toThrow();
    expect(() => assertJsonMaxDepth(nestedArray(4), 4)).not.toThrow();

    expect(() => assertJsonMaxDepth(nestedObject(5), 4)).toThrow(ApiError);
    expect(() => assertJsonMaxDepth(nestedArray(5), 4)).toThrow(ApiError);

    try {
      assertJsonMaxDepth(nestedObject(5), 4);
      expect.unreachable('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).statusCode).toBe(400);
      expect((err as ApiError).code).toBe('payload_too_deep');
      expect((err as ApiError).message).toBe('JSON nesting depth exceeds maximum of 4');
    }
  });

  it('tracks mixed object and array nesting accurately', () => {
    const payload = '{"a":[{"b":[{"c":1}]}]}'; // depth 5
    expect(() => assertJsonMaxDepth(payload, 5)).not.toThrow();
    expect(() => assertJsonMaxDepth(payload, 4)).toThrow(ApiError);
  });

  it('allows wide sibling structures whose depth stays within limit', () => {
    const siblings = Array.from({ length: 200 }, (_, i) => ({ id: i, tags: ['a', 'b'] }));
    // depth 3: root array -> object -> tags array
    expect(() => assertJsonMaxDepth(JSON.stringify(siblings), 3)).not.toThrow();
    expect(() => assertJsonMaxDepth(JSON.stringify(siblings), 2)).toThrow(ApiError);
  });

  it('ignores braces and brackets inside string literals and handles escapes', () => {
    const withBraces = JSON.stringify({
      text: '{{{{{{[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[',
      escapedQuote: '\\"{{{[[[',
      trailingBackslash: '\\',
      nestedAfterBackslash: { ok: true },
    });
    expect(() => assertJsonMaxDepth(withBraces, 2)).not.toThrow();

    // Even number of backslashes before closing quote ends the string, so the
    // nested structure after it IS counted.
    const realNestingAfterBackslash = '{"a":"\\\\","b":{"c":{"d":1}}}'; // depth 3
    expect(() => assertJsonMaxDepth(realNestingAfterBackslash, 3)).not.toThrow();
    expect(() => assertJsonMaxDepth(realNestingAfterBackslash, 2)).toThrow(ApiError);

    // Odd number of backslashes before quote escapes the quote, keeping braces
    // inside the string.
    const escapedQuoteBeforeBraces = '{"a":"\\\\\\"{{{{{{{{{{{{{{{"}'; // depth 1
    expect(() => assertJsonMaxDepth(escapedQuoteBeforeBraces, 1)).not.toThrow();
  });

  it('handles escape sequences and UTF-8 multi-byte characters split across chunks', () => {
    const scanner = new JsonDepthScanner(2);
    // Split `\"` across two Buffer chunks so chunk 1 ends with `\`.
    expect(scanner.feed(Buffer.from('{"msg":"🏥\\', 'utf8'))).toBe(true);
    expect(scanner.feed(Buffer.from('"{{{{{{{{"}', 'utf8'))).toBe(true);

    // Split a 4-byte emoji across chunks before a nested object that exceeds depth.
    const emoji = Buffer.from('{"a":"🏥","b":{"c":1}}', 'utf8');
    const splitScanner = new JsonDepthScanner(1);
    const first = emoji.subarray(0, 8); // splits inside the 4-byte emoji
    const second = emoji.subarray(8);
    expect(splitScanner.feed(first)).toBe(true);
    expect(splitScanner.feed(second)).toBe(false);
    // Once exceeded, subsequent chunks short-circuit immediately.
    expect(splitScanner.feed(Buffer.from('{}'))).toBe(false);
  });

  it('never underflows depth on leading closing delimiters', () => {
    // Malformed leading `}}}` must not grant negative depth credit.
    expect(() => assertJsonMaxDepth('}}}}{{{', 2)).toThrow(ApiError);
  });

  it('rejects non-positive or non-integer limits', () => {
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => assertPositiveInteger(bad, 'limit')).toThrow(RangeError);
      expect(() => new JsonDepthScanner(bad)).toThrow(RangeError);
    }
  });
});

describe('Fastify request body size and JSON nesting depth limits', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = createBoundedTestApp({ bodyLimit: 512, maxJsonDepth: 5 });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it('accepts valid JSON within size and depth limits across body methods and scoped plugins', async () => {
    const payload = nestedObject(5);
    for (const [method, url] of [
      ['POST', '/echo'],
      ['PUT', '/echo'],
      ['PATCH', '/echo'],
      ['DELETE', '/echo'],
      ['POST', '/v1/scoped'],
    ] as const) {
      const res = await app.inject({
        method,
        url,
        headers: { 'content-type': 'application/json; charset=utf-8' },
        payload,
      });
      expect(res.statusCode, `${method} ${url}`).toBe(200);
      expect(res.json()).toEqual({ body: JSON.parse(payload) });
    }
  });

  it('accepts a payload at exact byte limit and rejects one byte over', async () => {
    const prefix = '{"d":"';
    const suffix = '"}';
    const exact = prefix + 'x'.repeat(512 - prefix.length - suffix.length) + suffix;
    expect(Buffer.byteLength(exact, 'utf8')).toBe(512);

    const ok = await app.inject({
      method: 'POST',
      url: '/echo',
      headers: { 'content-type': 'application/json' },
      payload: exact,
    });
    expect(ok.statusCode).toBe(200);

    const over = prefix + 'x'.repeat(513 - prefix.length - suffix.length) + suffix;
    expect(Buffer.byteLength(over, 'utf8')).toBe(513);

    const fail = await app.inject({
      method: 'POST',
      url: '/echo',
      headers: { 'content-type': 'application/json' },
      payload: over,
    });
    expect(fail.statusCode).toBe(413);
    expect(fail.json()).toMatchObject({
      error: 'payload_too_large',
      message: 'Request body exceeds maximum size of 512 bytes',
    });
  });

  it('counts UTF-8 bytes rather than UTF-16 code units', async () => {
    // Each `é` is 1 UTF-16 code unit but 2 UTF-8 bytes: 260 × 2 = 520 > 512.
    const multiByte = `{"s":"${'é'.repeat(260)}"}`;
    expect(multiByte.length).toBeLessThan(512);
    expect(Buffer.byteLength(multiByte, 'utf8')).toBeGreaterThan(512);

    const res = await app.inject({
      method: 'POST',
      url: '/echo',
      headers: { 'content-type': 'application/json' },
      payload: multiByte,
    });
    expect(res.statusCode).toBe(413);
    expect(res.json().error).toBe('payload_too_large');
  });

  it('rejects deeply nested JSON without invoking JSON.parse', async () => {
    const parseSpy = vi.spyOn(JSON, 'parse');
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/echo',
        headers: { 'content-type': 'application/json' },
        payload: nestedObject(6),
      });
      expect(res.statusCode).toBe(400);
      expect(parseSpy).not.toHaveBeenCalled();
      parseSpy.mockRestore();
      expect(res.json()).toMatchObject({
        error: 'payload_too_deep',
        message: 'JSON nesting depth exceeds maximum of 5',
      });
    } finally {
      parseSpy.mockRestore();
    }
  });

  it('rejects a stack-overflowing payload cleanly with 400 instead of 500', async () => {
    const hugeApp = createBoundedTestApp({ bodyLimit: 128 * 1024, maxJsonDepth: 32 });
    await hugeApp.ready();
    try {
      const deep = '['.repeat(50_000) + ']'.repeat(50_000);
      const res = await hugeApp.inject({
        method: 'POST',
        url: '/echo',
        headers: { 'content-type': 'application/json' },
        payload: deep,
      });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({
        error: 'payload_too_deep',
        message: 'JSON nesting depth exceeds maximum of 32',
      });
    } finally {
      await hugeApp.close();
    }
  });

  it('respects tighter per-route bodyLimit overrides', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/tight',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ data: 'x'.repeat(80) }),
    });
    expect(res.statusCode).toBe(413);
    expect(res.json()).toMatchObject({
      error: 'payload_too_large',
      message: 'Request body exceeds maximum size of 64 bytes',
    });
  });

  it('enforces bodyLimit on non-JSON content types such as text/plain', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/echo',
      headers: { 'content-type': 'text/plain' },
      payload: 'a'.repeat(513),
    });
    expect(res.statusCode).toBe(413);
    expect(res.json().error).toBe('payload_too_large');
  });

  it('preserves prototype poisoning protection and invalid/empty JSON errors', async () => {
    const proto = await app.inject({
      method: 'POST',
      url: '/echo',
      headers: { 'content-type': 'application/json' },
      payload: '{"__proto__":{"polluted":true}}',
    });
    expect(proto.statusCode).toBe(400);
    expect(proto.json().error).toBe('bad_request');

    const invalid = await app.inject({
      method: 'POST',
      url: '/echo',
      headers: { 'content-type': 'application/json' },
      payload: '{broken',
    });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error).toBe('bad_request');

    const empty = await app.inject({
      method: 'POST',
      url: '/echo',
      headers: { 'content-type': 'application/json' },
      payload: '',
    });
    expect(empty.statusCode).toBe(400);
    expect(empty.json().error).toBe('bad_request');
  });

  it('localises payload_too_large and payload_too_deep errors via Accept-Language', async () => {
    const tooLarge = await app.inject({
      method: 'POST',
      url: '/echo',
      headers: { 'content-type': 'application/json', 'accept-language': 'fr' },
      payload: JSON.stringify({ x: 'a'.repeat(600) }),
    });
    expect(tooLarge.statusCode).toBe(413);
    expect(tooLarge.json()).toMatchObject({
      error: 'payload_too_large',
      message: 'Le corps de la requête est trop volumineux',
    });

    const tooDeep = await app.inject({
      method: 'POST',
      url: '/echo',
      headers: { 'content-type': 'application/json', 'accept-language': 'fr' },
      payload: nestedArray(6),
    });
    expect(tooDeep.statusCode).toBe(400);
    expect(tooDeep.json()).toMatchObject({
      error: 'payload_too_deep',
      message: 'La profondeur d’imbrication JSON dépasse la limite autorisée',
    });
  });

  it('rejects chunked deep and oversized payloads mid-stream before the request finishes', async () => {
    const liveApp = createBoundedTestApp({ bodyLimit: 256, maxJsonDepth: 4 });
    await liveApp.listen({ port: 0, host: '127.0.0.1' });
    const { port } = liveApp.server.address() as AddressInfo;

    const sendEarlyChunk = (chunk: string) =>
      new Promise<{ status: number; body: { error: string; message: string } }>(
        (resolve, reject) => {
          const req = http.request({
            host: '127.0.0.1',
            port,
            method: 'POST',
            path: '/echo',
            headers: {
              'content-type': 'application/json',
              'transfer-encoding': 'chunked',
            },
          });

          req.on('response', (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () => {
              req.destroy();
              resolve({
                status: res.statusCode ?? 0,
                body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
                  error: string;
                  message: string;
                },
              });
            });
          });
          req.on('error', (err: NodeJS.ErrnoException) => {
            // Connection reset after server sent early response is expected once resolved.
            if (err.code !== 'ECONNRESET' && err.code !== 'EPIPE') reject(err);
          });

          // Write a single offending chunk and deliberately keep the stream open
          // (no `req.end()`), proving rejection happens before reading/parsing completes.
          req.write(chunk);
        },
      );

    try {
      const deepRes = await sendEarlyChunk('['.repeat(5));
      expect(deepRes.status).toBe(400);
      expect(deepRes.body.error).toBe('payload_too_deep');

      const largeRes = await sendEarlyChunk(`{"a":"${'x'.repeat(300)}`);
      expect(largeRes.status).toBe(413);
      expect(largeRes.body.error).toBe('payload_too_large');
    } finally {
      await liveApp.close();
    }
  });
  it('enforces options.maxBodyBytes even when Fastify uses its default 1 MiB bodyLimit', async () => {
    const defaultFastify = Fastify({ logger: false });
    installBodyLimits(defaultFastify, { maxBodyBytes: 100, maxJsonDepth: 4 });
    defaultFastify.setErrorHandler((err, req, reply) => {
      const { statusCode, body } = errorEnvelope(err, req.headers['accept-language']);
      reply.code(statusCode).send(body);
    });
    defaultFastify.post('/test', async (req) => ({ body: req.body }));
    await defaultFastify.ready();
    try {
      const res = await defaultFastify.inject({
        method: 'POST',
        url: '/test',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({ data: 'x'.repeat(120) }),
      });
      expect(res.statusCode).toBe(413);
      expect(res.json().error).toBe('payload_too_large');
    } finally {
      await defaultFastify.close();
    }
  });

  it('rejects requests whose Content-Length header exceeds the limit before reading', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/echo',
      headers: {
        'content-type': 'application/json',
        'content-length': '999999',
      },
      payload: '{}',
    });
    expect(res.statusCode).toBe(413);
    expect(res.json()).toMatchObject({
      error: 'payload_too_large',
      message: 'Request body exceeds maximum size of 512 bytes',
    });
  });

  it('rejects negative and mismatched Content-Length headers and handles stream errors and async parsers', async () => {
    const mockReq = (headers: Record<string, string | string[] | undefined>, bodyLimit = 512) =>
      ({ headers, routeOptions: { bodyLimit } }) as unknown as FastifyRequest;

    const parser = createBoundedJsonParser(
      (_req, body, done) => {
        done(null, JSON.parse(body));
      },
      { maxBodyBytes: 512, maxJsonDepth: 5 },
    );

    const runParser = (
      p: ReturnType<typeof createBoundedJsonParser>,
      req: FastifyRequest,
      drive: (stream: EventEmitter & { resume: () => void }) => void,
    ) =>
      new Promise<{ err: Error | null; body: unknown }>((resolve) => {
        const stream = Object.assign(new EventEmitter(), {
          resume() {
            drive(stream);
          },
        });
        p(req, stream as unknown as IncomingMessage, (err, body) => resolve({ err, body }));
      });

    // Negative Content-Length
    const neg = await runParser(parser, mockReq({ 'content-length': '-1' }), () => {});
    expect(neg.err).toBeInstanceOf(ApiError);
    expect((neg.err as ApiError).statusCode).toBe(400);

    // Mismatched Content-Length (declared 20 bytes, received 2 bytes)
    const mismatch = await runParser(parser, mockReq({ 'content-length': ['20'] }), (s) => {
      s.emit('data', '{}');
      s.emit('end');
    });
    expect(mismatch.err).toBeInstanceOf(ApiError);
    expect((mismatch.err as ApiError).statusCode).toBe(400);

    // Stream emits an error
    const streamErr = await runParser(parser, mockReq({}), (s) => {
      s.emit('error', new Error('socket aborted'));
    });
    expect(streamErr.err).toBeInstanceOf(Error);
    expect((streamErr.err as Error & { statusCode?: number }).statusCode).toBe(400);

    // Async Promise-returning parser (resolve + reject)
    const asyncOkParser = createBoundedJsonParser(
      (async (_req: FastifyRequest, body: string) => JSON.parse(body) as unknown) as Parameters<
        typeof createBoundedJsonParser
      >[0],
      { maxBodyBytes: 512, maxJsonDepth: 5 },
    );
    const asyncOk = await runParser(asyncOkParser, mockReq({}), (s) => {
      s.emit('data', Buffer.from('{"a":'));
      s.emit('data', Buffer.from('1}'));
      s.emit('end');
    });
    expect(asyncOk.err).toBeNull();
    expect(asyncOk.body).toEqual({ a: 1 });

    const asyncFailParser = createBoundedJsonParser(
      async () => {
        throw new Error('async parse failure');
      },
      { maxBodyBytes: 512, maxJsonDepth: 5 },
    );
    const asyncFail = await runParser(asyncFailParser, mockReq({}), (s) => {
      s.emit('data', Buffer.from('{}'));
      s.emit('end');
    });
    expect(asyncFail.err?.message).toBe('async parse failure');
  });
});

describe('errorEnvelope 413 mapping', () => {
  it('maps Fastify FST_ERR_CTP_BODY_TOO_LARGE (413) to payload_too_large', () => {
    const { statusCode, body } = errorEnvelope({
      statusCode: 413,
      message: 'Request body is too large',
    });
    expect(statusCode).toBe(413);
    expect(body).toMatchObject({
      error: 'payload_too_large',
      message: 'Request body is too large',
    });

    const localised = errorEnvelope(
      { statusCode: 413, message: 'Request body is too large' },
      'sw',
    );
    expect(localised.statusCode).toBe(413);
    expect(localised.body).toMatchObject({
      error: 'payload_too_large',
      message: 'Ukubwa wa mwili wa ombi umezidi kikomo',
    });
  });
});
