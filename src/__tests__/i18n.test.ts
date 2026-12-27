import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../app.js';
import { errorEnvelope, ApiError } from '../lib/errors.js';
import {
  DEFAULT_LANGUAGE,
  errorMessage,
  filtersFrom,
  languageHeaders,
  negotiateLanguage,
  SUPPORTED_LANGUAGES,
  translatedCodes,
} from '../lib/i18n.js';

describe('negotiateLanguage', () => {
  it('is English with no header, an empty header, or only wildcards', () => {
    expect(negotiateLanguage(undefined)).toBe('en');
    expect(negotiateLanguage(null)).toBe('en');
    expect(negotiateLanguage('')).toBe('en');
    expect(negotiateLanguage('*')).toBe('en');
    expect(negotiateLanguage('de, *;q=0.5')).toBe('en');
  });

  it('picks a supported language, ignoring the region subtag', () => {
    expect(negotiateLanguage('fr')).toBe('fr');
    expect(negotiateLanguage('fr-CA')).toBe('fr');
    expect(negotiateLanguage('sw-KE')).toBe('sw');
    expect(negotiateLanguage('SW')).toBe('sw');
    expect(negotiateLanguage('pt')).toBe('pt');
    expect(negotiateLanguage('pt-BR')).toBe('pt');
    expect(negotiateLanguage('PT-PT')).toBe('pt');
    expect(negotiateLanguage('ha')).toBe('ha');
    expect(negotiateLanguage('yo-NG')).toBe('yo');
    expect(negotiateLanguage('ig')).toBe('ig');
    expect(negotiateLanguage('ar-SA')).toBe('ar');
    expect(negotiateLanguage('AR')).toBe('ar');
  });

  it('falls back to English when nothing supported is offered', () => {
    expect(negotiateLanguage('de-DE,es;q=0.8')).toBe('en');
  });

  it('honours q-weights and prefers the highest one', () => {
    expect(negotiateLanguage('en;q=0.5, sw;q=0.9, fr;q=0.8')).toBe('sw');
    expect(negotiateLanguage('fr;q=0, sw')).toBe('sw');
    // A q=0 "not acceptable" for French is honoured even if listed first.
    expect(negotiateLanguage('fr;q=0, en')).toBe('en');
  });

  it('keeps header order for equal weights', () => {
    expect(negotiateLanguage('fr, sw')).toBe('fr');
    expect(negotiateLanguage('sw, fr')).toBe('sw');
  });

  it('treats a header arriving as an array like a comma list', () => {
    expect(negotiateLanguage(['en;q=0.2', 'sw'])).toBe('sw');
  });

  it('treats a malformed weight as unacceptable and falls back', () => {
    // `q=high` parses to NaN, which is treated as q=0: nothing acceptable
    // was offered, so the default applies.
    expect(negotiateLanguage('sw;q=high')).toBe('en');
    expect(negotiateLanguage('sw;q=high, fr')).toBe('fr');
  });
});

describe('errorMessage', () => {
  it('returns the fallback verbatim for English, even with a catalogue entry', () => {
    expect(errorMessage('voucher_not_found', 'en', 'Voucher not found')).toBe('Voucher not found');
  });

  it('translates a catalogued code for French and Swahili', () => {
    expect(errorMessage('voucher_not_found', 'fr', 'Voucher not found')).toBe(
      'Bon de soins introuvable',
    );
    expect(errorMessage('voucher_not_found', 'sw', 'Voucher not found')).toBe('Cheti haipatikani');
  });

  it('falls back to the thrown message for a code with no entry', () => {
    expect(errorMessage('custom_code', 'fr', 'Something specific')).toBe('Something specific');
  });

  it('substitutes placeholders, and leaves unknown ones alone', () => {
    expect(
      errorMessage('route_not_found', 'fr', 'Route GET /x not found', {
        method: 'GET',
        url: '/x',
      }),
    ).toBe('Route GET /x introuvable');
    expect(errorMessage('route_not_found', 'sw', 'fallback', { method: 'POST' })).toBe(
      'Njia POST {url} haipatikani',
    );
  });

  it('exposes English as the default language and supports en, fr, sw, pt, ha, yo, ig and ar', () => {
    expect(DEFAULT_LANGUAGE).toBe('en');
    expect([...SUPPORTED_LANGUAGES]).toEqual(['en', 'fr', 'sw', 'pt', 'ha', 'yo', 'ig', 'ar']);
  });

  it('translates a catalogued code for Portuguese', () => {
    expect(errorMessage('voucher_not_found', 'pt', 'Voucher not found')).toBe(
      'Vale de saúde não encontrado',
    );
    expect(errorMessage('rate_limited', 'pt', 'Too many requests')).toBe('Demasiadas pedidos');
    expect(errorMessage('invalid_query', 'pt', 'Invalid query parameters')).toBe(
      'Parâmetros de consulta inválidos',
    );
  });

  it('translates a catalogued code for Hausa, Yoruba, Igbo and Arabic', () => {
    expect(errorMessage('voucher_not_found', 'ha', 'Voucher not found')).toBe(
      'Takardar izini ba ta samu ba',
    );
    expect(errorMessage('voucher_not_found', 'yo', 'Voucher not found')).toBe(
      'Àmì ìdánilójú kò sí',
    );
    expect(errorMessage('voucher_not_found', 'ig', 'Voucher not found')).toBe(
      'Akwụkwọ nkwenye adịghị',
    );
    expect(errorMessage('voucher_not_found', 'ar', 'Voucher not found')).toBe('القسيمة غير موجودة');
  });

  it('wraps LTR placeholder values in bidi isolates for Arabic', () => {
    // LRI (U+2066) and PDI (U+2069) wrap method/url so RTL text renders correctly.
    const result = errorMessage('route_not_found', 'ar', 'Route GET /x not found', {
      method: 'GET',
      url: '/x',
    });
    expect(result).toBe('المسار \u2066GET\u2069 \u2066/x\u2069 غير موجود');
  });

  it('does not add bidi marks for non-RTL languages', () => {
    const result = errorMessage('route_not_found', 'ha', 'Route GET /x not found', {
      method: 'GET',
      url: '/x',
    });
    expect(result).toBe('Hanya GET /x ba ta samu ba');
  });
});

describe('filtersFrom', () => {
  it('takes the filter list after the colon', () => {
    expect(filtersFrom('Provide at least one of: funder, provider')).toBe('funder, provider');
  });

  it('returns the whole message when there is no colon', () => {
    expect(filtersFrom('nothing to split')).toBe('nothing to split');
  });
});

describe('errorEnvelope localisation', () => {
  it('keeps English byte-identical for an ApiError', () => {
    const { statusCode, body } = errorEnvelope(
      new ApiError(404, 'voucher_not_found', 'Voucher not found'),
    );
    expect(statusCode).toBe(404);
    expect(body).toMatchObject({ error: 'voucher_not_found', message: 'Voucher not found' });
  });

  it('localises an ApiError message without touching the code or details', () => {
    const { body } = errorEnvelope(
      new ApiError(400, 'invalid_query', 'Invalid query parameters', [{ path: ['limit'] }]),
      'fr-FR',
    );
    expect(body).toMatchObject({
      error: 'invalid_query',
      message: 'Paramètres de requête invalides',
      details: [{ path: ['limit'] }],
    });
  });

  it('keeps the route’s own filter list in the localised message', () => {
    const { body } = errorEnvelope(
      new ApiError(400, 'filter_required', 'Provide at least one of: funder, status'),
      'sw',
    );
    expect(body.message).toBe('Toa angalau moja kati ya: funder, status');
  });

  it('localises the rate-limit and internal-error envelopes', () => {
    expect(errorEnvelope({ statusCode: 429 }, 'fr').body).toMatchObject({
      error: 'rate_limited',
      message: 'Trop de requêtes',
    });
    expect(errorEnvelope(new Error('boom'), 'sw').body).toMatchObject({
      error: 'internal_error',
      message: 'Hitilafuo ya ndani ya seva',
    });
  });

  it('keeps Fastify’s own 4xx message and falls back to the localised one', () => {
    expect(
      errorEnvelope({ statusCode: 400, message: 'body must match schema' }, 'fr').body,
    ).toMatchObject({ error: 'bad_request', message: 'body must match schema' });
    expect(errorEnvelope({ statusCode: 400, message: '' }, 'fr').body.message).toBe(
      'Requête invalide',
    );
  });

  it('never localises an unknown code away from its thrown message', () => {
    const { body } = errorEnvelope(new ApiError(418, 'teapot', 'I am a teapot'), 'sw');
    expect(body).toMatchObject({ error: 'teapot', message: 'I am a teapot' });
  });
});

describe('routes answer errors in the request’s language (#157)', () => {
  let app: FastifyInstance;
  let testClientId = 0;

  const get = async (url: string, acceptLanguage?: string) => {
    const res = await app.inject({
      method: 'GET',
      url,
      // A fresh client per request, so the shared rate-limit budget in the
      // suite can never turn a localisation assertion into a 429.
      headers: {
        'x-forwarded-for': `10.250.${(testClientId >>> 8) & 255}.${++testClientId & 255}`,
        ...(acceptLanguage ? { 'accept-language': acceptLanguage } : {}),
      },
    });
    return { status: res.statusCode, body: res.json() as { error: string; message: string } };
  };

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it('serves the not-found envelope in French, keeping the method and URL', () => {
    return get('/v1/definitely-not-a-route', 'fr-CA, en;q=0.5').then(({ status, body }) => {
      expect(status).toBe(404);
      expect(body.error).toBe('route_not_found');
      expect(body.message).toBe('Route GET /v1/definitely-not-a-route introuvable');
    });
  });

  it('serves a missing-resource error in Swahili with the same code', () => {
    return get('/v1/vouchers/999999', 'sw').then(({ status, body }) => {
      expect(status).toBe(404);
      expect(body).toMatchObject({ error: 'voucher_not_found', message: 'Cheti haipatikani' });
    });
  });

  it('serves a validation error in French', () => {
    return get('/v1/providers?status=Verified', 'fr').then(({ status, body }) => {
      expect(status).toBe(400);
      expect(body.error).toBe('invalid_query');
      expect(body.message).toBe('Paramètres de requête invalides');
    });
  });

  it('keeps the route’s filter list in the French filter_required message', () => {
    return get('/v1/vouchers', 'fr').then(({ status, body }) => {
      expect(status).toBe(400);
      expect(body.error).toBe('filter_required');
      expect(body.message).toBe(
        'Fournissez au moins l’un des éléments suivants : ' +
          'funder, provider, beneficiaryRef, ids, serviceCode, status, createdFrom, createdTo, ' +
          'minAmount, maxAmount, attester, disputeOutcome, disputeReason, updatedSince',
      );
    });
  });

  it('falls back to English for an unsupported language', () => {
    return get('/v1/vouchers/999999', 'de-DE, es;q=0.8').then(({ status, body }) => {
      expect(status).toBe(404);
      expect(body).toMatchObject({ error: 'voucher_not_found', message: 'Voucher not found' });
    });
  });

  it('answers in English when no Accept-Language is sent', () => {
    return get('/v1/vouchers/999999').then(({ body }) => {
      expect(body).toMatchObject({ error: 'voucher_not_found', message: 'Voucher not found' });
    });
  });

  it('localises the legacy unversioned alias the same way', () => {
    return get('/vouchers/999999', 'sw').then(({ status, body }) => {
      expect(status).toBe(404);
      expect(body).toMatchObject({ error: 'voucher_not_found', message: 'Cheti haipatikani' });
    });
  });
});

/** Every `.ts` file under `src/` that is not a test. */
function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return name === '__tests__' ? [] : sourceFiles(full);
    return name.endsWith('.ts') ? [full] : [];
  });
}

describe('catalogue coverage (#481)', () => {
  const SRC = path.resolve(fileURLToPath(import.meta.url), '../..');

  it('gives every language a wording for every code the others translate', () => {
    // English is the fallback, so it may omit a code whose English carries a
    // runtime value (`stream_full`); every other language must not.
    const expected = translatedCodes('fr');
    for (const language of SUPPORTED_LANGUAGES) {
      if (language === DEFAULT_LANGUAGE) continue;
      expect(translatedCodes(language), language).toEqual(expected);
    }
    expect(expected).toEqual([...new Set([...translatedCodes('en'), 'stream_full'])].sort());
  });

  it('translates every error code a route throws', () => {
    const thrown = new Set<string>();
    for (const file of sourceFiles(SRC)) {
      const text = readFileSync(file, 'utf8');
      for (const m of text.matchAll(/new ApiError\(\s*\d+,\s*'([a-z_]+)'/g)) thrown.add(m[1]!);
    }
    expect(thrown.size).toBeGreaterThan(5);
    const translated = new Set(translatedCodes('fr'));
    const missing = [...thrown].filter((code) => !translated.has(code)).sort();
    expect(missing).toEqual([]);
  });

  it('sends no bare error object that would skip the localised envelope', () => {
    // `reply.code(4xx).send({ error })` bypasses the error handler, so it
    // has no message in any language; routes throw ApiError instead. (The
    // not-found handler builds its own localised body, message included.)
    const bare = /\.code\(\s*4\d\d\s*\)\s*\.send\(\s*\{([^}]*)\}/g;
    const offenders = sourceFiles(SRC).filter((file) =>
      [...readFileSync(file, 'utf8').matchAll(bare)].some(
        (m) => /\berror:/.test(m[1]!) && !/\bmessage\b/.test(m[1]!),
      ),
    );
    expect(offenders.map((f) => path.relative(SRC, f))).toEqual([]);
  });

  it('fills the unknown-field list into the translated message', () => {
    const { body } = errorEnvelope(
      new ApiError(400, 'unknown_fields', 'Unknown fields for GET /vouchers: colour, size'),
      'pt',
    );
    expect(body).toMatchObject({
      error: 'unknown_fields',
      message: 'Campos desconhecidos: colour, size',
    });
  });
});

describe('languageHeaders', () => {
  it('names the language and varies on Accept-Language', () => {
    expect(languageHeaders('fr')).toEqual({ 'content-language': 'fr', vary: 'Accept-Language' });
  });

  it('adds to an existing Vary instead of replacing it', () => {
    expect(languageHeaders('sw', 'accept-encoding').vary).toBe('accept-encoding, Accept-Language');
    expect(languageHeaders('sw', ['Origin', 'accept-encoding']).vary).toBe(
      'Origin, accept-encoding, Accept-Language',
    );
  });

  it('does not repeat Accept-Language or widen a wildcard', () => {
    expect(languageHeaders('ar', 'Origin, accept-language').vary).toBe('Origin, accept-language');
    expect(languageHeaders('ar', '*').vary).toBe('*');
  });
});

describe('localised error responses carry their language (#481)', () => {
  let app: FastifyInstance;
  let client = 0;

  const get = (url: string, acceptLanguage?: string) =>
    app.inject({
      method: 'GET',
      url,
      headers: {
        'x-forwarded-for': `10.251.${(client >>> 8) & 255}.${++client & 255}`,
        ...(acceptLanguage ? { 'accept-language': acceptLanguage } : {}),
      },
    });

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it('labels a translated 404 with Content-Language and Vary', async () => {
    const res = await get('/v1/definitely-not-a-route', 'ha');
    expect(res.statusCode).toBe(404);
    expect(res.headers['content-language']).toBe('ha');
    expect(String(res.headers.vary)).toMatch(/accept-language/i);
  });

  it('labels the English fallback as English', async () => {
    const res = await get('/v1/vouchers/999999', 'de-DE');
    expect(res.statusCode).toBe(404);
    expect(res.headers['content-language']).toBe('en');
    expect(res.json()).toMatchObject({ error: 'voucher_not_found', message: 'Voucher not found' });
  });

  it('localises routes that used to answer with a bare code', async () => {
    const attester = await get('/v1/attesters/GDOESNOTEXIST', 'fr');
    expect(attester.statusCode).toBe(404);
    expect(attester.json()).toMatchObject({
      error: 'attester_not_found',
      message: 'Attestateur introuvable',
    });

    const events = await get('/v1/vouchers/999999/events', 'sw');
    expect(events.statusCode).toBe(404);
    expect(events.json()).toMatchObject({
      error: 'voucher_not_found',
      message: 'Cheti haipatikani',
    });

    const daily = await get('/v1/stats/daily?days=nope', 'pt');
    expect(daily.statusCode).toBe(400);
    expect(daily.json()).toMatchObject({
      error: 'invalid_query',
      message: 'Parâmetros de consulta inválidos',
    });
    expect(daily.json().details).toBeDefined();
  });

  it('labels a successful response with nothing it did not translate', async () => {
    const res = await get('/v1/health', 'fr');
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-language']).toBeUndefined();
  });
});
