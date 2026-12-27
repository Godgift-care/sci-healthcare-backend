import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { computeMedian, computeP99, computePercentile, evaluateRegression } from '../lib/perf.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

describe('Performance regression detection (#309)', () => {
  it('computes correct median across odd and even sample sizes', () => {
    expect(computeMedian([10, 20, 30])).toBe(20);
    expect(computeMedian([30, 10, 20])).toBe(20);
    expect(computeMedian([10, 20, 30, 40])).toBe(25);
    expect(computeMedian([15])).toBe(15);
    expect(computeMedian([])).toBe(0);
  });

  it('filters out noise using 3-run median so transient spikes do not fail the job', () => {
    const baselineConfig = {
      tolerance: 0.5,
      routes: {
        '/v1/vouchers?status=Funded&limit=20': { p95: 20 },
      },
    };

    // Run 1: 18ms, Run 2: 75ms (noisy spike!), Run 3: 19ms
    // Median is 19ms, which is well within 20 * 1.5 = 30ms threshold.
    const results = {
      '/v1/vouchers?status=Funded&limit=20': [18, 75, 19],
    };

    const evaluation = evaluateRegression(results, baselineConfig);
    expect(evaluation.passed).toBe(true);
    expect(evaluation.details[0]?.median).toBe(19);
    expect(evaluation.details[0]?.threshold).toBe(30);
    expect(evaluation.details[0]?.regressed).toBe(false);
  });

  it('deliberate N+1 regression consistently exceeding tolerance fails the job', () => {
    const baselineConfig = {
      tolerance: 0.5,
      routes: {
        '/v1/vouchers?status=Funded&limit=20': { p95: 20 },
      },
    };

    // Deliberate N+1 query regression causes all runs to spike significantly:
    // Run 1: 55ms, Run 2: 60ms, Run 3: 58ms
    // Median is 58ms, which breaches the 30ms threshold.
    const results = {
      '/v1/vouchers?status=Funded&limit=20': [55, 60, 58],
    };

    const evaluation = evaluateRegression(results, baselineConfig);
    expect(evaluation.passed).toBe(false);
    expect(evaluation.details[0]?.median).toBe(58);
    expect(evaluation.details[0]?.threshold).toBe(30);
    expect(evaluation.details[0]?.regressed).toBe(true);
  });

  it('verifies committed baseline file structure and validity', () => {
    const baselinePath = path.join(ROOT, 'scripts', 'perf-baseline.json');
    const content = JSON.parse(readFileSync(baselinePath, 'utf8'));

    expect(content.tolerance).toBeGreaterThan(0);
    expect(content.tolerance).toBeLessThanOrEqual(1.0);
    expect(content.runs).toBeGreaterThanOrEqual(3);
    expect(content.metric).toBe('p99');
    expect(content.routes).toBeDefined();

    const routeKeys = Object.keys(content.routes);
    expect(routeKeys.length).toBeGreaterThanOrEqual(3);

    for (const key of routeKeys) {
      expect(key.startsWith('/v1/')).toBe(true);
      expect(content.routes[key].p95).toBeGreaterThan(0);
      expect(content.routes[key].p99).toBeGreaterThan(0);
    }
  });
});

describe('p99 latency regression gate (#493)', () => {
  it('computes nearest-rank percentiles with bounds and empty input handling', () => {
    expect(computePercentile([], 99)).toBe(0);
    expect(computePercentile([10, 20, 30, 40, 50], 50)).toBe(30);
    expect(computePercentile([50, 10, 40, 20, 30], 99)).toBe(50);
    expect(computePercentile([5, 1, 3], 0)).toBe(1);
    expect(computePercentile([5, 1, 3], 100)).toBe(5);
    expect(computePercentile([5, 1, 3], 150)).toBe(5);
    expect(computeP99([100, 100, 100, 100, 500])).toBe(500);
  });

  it('evaluates the p99 baseline when the route declares one', () => {
    const evaluation = evaluateRegression(
      { '/v1/stats': [40, 50] },
      { routes: { '/v1/stats': { p95: 30, p99: 60 } } },
    );

    expect(evaluation.passed).toBe(true);
    expect(evaluation.details[0]).toMatchObject({
      metric: 'p99',
      baseline: 60,
      threshold: 90,
      regressed: false,
    });
  });

  it('falls back to p95 when p99 is absent from an older baseline', () => {
    const evaluation = evaluateRegression(
      { '/v1/stats': [40, 50] },
      { routes: { '/v1/stats': { p95: 30 } } },
    );

    expect(evaluation.passed).toBe(true);
    expect(evaluation.details[0]).toMatchObject({
      metric: 'p95',
      baseline: 30,
      threshold: 45,
    });
  });

  it('uses p95 when the baseline explicitly selects the p95 metric', () => {
    const evaluation = evaluateRegression(
      { '/v1/stats': [70] },
      { metric: 'p95', routes: { '/v1/stats': { p95: 30, p99: 60 } } },
    );

    expect(evaluation.passed).toBe(false);
    expect(evaluation.details[0]).toMatchObject({ metric: 'p95', baseline: 30 });
  });

  it('handles missing results and routes without a p95 baseline', () => {
    const evaluation = evaluateRegression(
      {},
      { tolerance: 0, routes: { '/v1/missing': { p99: 20 }, '/v1/empty': {} } },
    );

    expect(evaluation.passed).toBe(true);
    expect(evaluation.details[0]).toMatchObject({ runs: [], median: 0, baseline: 20 });
    expect(evaluation.details[1]).toMatchObject({ metric: 'p95', baseline: 0 });
  });
});
