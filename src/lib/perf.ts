/**
 * Performance regression calculation utilities (#309, #493).
 *
 * The CI gate compares p99 latency against the baseline from the main branch
 * (#493). `p95` remains supported because older baselines and existing tests
 * use it; when a route declares `p99`, that is the metric evaluated unless the
 * baseline explicitly selects `metric: "p95"`.
 */

export function computeMedian(arr: number[]): number {
  if (!arr || arr.length === 0) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/** Nearest-rank percentile for a sample array (0–100), used for p99 checks. */
export function computePercentile(values: number[], percentile: number): number {
  if (!values || values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((Math.min(100, Math.max(0, percentile)) / 100) * sorted.length);
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return sorted[index]!;
}

export function computeP99(values: number[]): number {
  return computePercentile(values, 99);
}

export interface RouteTarget {
  name?: string;
  p95?: number;
  p99?: number;
}

export interface BaselineConfig {
  tolerance?: number;
  runs?: number;
  metric?: 'p95' | 'p99';
  routes: Record<string, RouteTarget>;
}

export interface RegressionDetail {
  route: string;
  name?: string | undefined;
  metric: 'p95' | 'p99';
  runs: number[];
  median: number;
  baseline: number;
  threshold: number;
  regressed: boolean;
}

export interface RegressionEvaluation {
  passed: boolean;
  details: RegressionDetail[];
}

export function evaluateRegression(
  resultsByRoute: Record<string, number[]>,
  baselineConfig: BaselineConfig,
): RegressionEvaluation {
  const tolerance = baselineConfig.tolerance ?? 0.5;
  const configuredMetric = baselineConfig.metric ?? 'p99';
  const details: RegressionDetail[] = [];
  let allPassed = true;

  for (const [routePattern, target] of Object.entries(baselineConfig.routes)) {
    const runs = resultsByRoute[routePattern] ?? [];
    const med = computeMedian(runs);
    // Prefer p99 when the baseline carries it; fall back to p95 for older
    // baseline files so existing thresholds keep working.
    const useP99 = configuredMetric !== 'p95' && typeof target.p99 === 'number';
    const metric: 'p95' | 'p99' = useP99 ? 'p99' : 'p95';
    const base = useP99 ? (target.p99 as number) : (target.p95 ?? target.p99 ?? 0);
    const threshold = Number((base * (1 + tolerance)).toFixed(2));
    const regressed = med > threshold;
    if (regressed) allPassed = false;
    details.push({
      route: routePattern,
      name: target.name,
      metric,
      runs,
      median: med,
      baseline: base,
      threshold,
      regressed,
    });
  }

  return { passed: allPassed, details };
}
