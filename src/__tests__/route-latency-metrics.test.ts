import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { buildApp } from '../app.js';

describe('per-route latency histograms (#422)', () => {
  it('exposes buckets labelled by route pattern at /metrics', async () => {
    const app = await buildApp({ logger: false });
    await app.inject({ method: 'GET', url: '/v1/providers/GSOMEADDRESS' });
    const { body } = await app.inject({ method: 'GET', url: '/metrics' });
    await app.close();

    expect(body).toMatch(
      /http_request_duration_seconds_bucket\{[^}]*route="\/v1\/providers\/:address"/,
    );
    expect(body).not.toContain('route="/v1/providers/GSOMEADDRESS"');
  });

  it('charts p50, p95 and p99 by route', () => {
    const dashboard = readFileSync(
      new URL('../../ops/grafana-dashboard.json', import.meta.url),
      'utf8',
    );
    for (const quantile of ['0.50', '0.95', '0.99']) {
      expect(dashboard).toContain(
        `histogram_quantile(${quantile}, sum by (le, route) (rate(http_request_duration_seconds_bucket[$__rate_interval])))`,
      );
    }
  });
});
