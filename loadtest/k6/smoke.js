/* global __ENV */
import { sleep } from 'k6';

import {
  BASE_URL,
  buildTargets,
  discoverTargets,
  hit,
  pickWeighted,
  requestHeaders,
} from './lib/traffic.js';
import http from 'k6/http';

/**
 * Quick smoke check for the k6 harness (#459).
 *
 *   k6 run loadtest/k6/smoke.js
 *   BASE_URL=https://api.example.com k6 run loadtest/k6/smoke.js
 *
 * It calls every discovered endpoint once per virtual user, so it verifies the
 * harness and target data before a longer mixed or spike run.
 */
export const options = {
  vus: Number(__ENV.VUS || 1),
  iterations: Number(__ENV.ITERATIONS || 6),
  thresholds: {
    http_req_failed: ['rate<0.02'],
    http_req_duration: ['p(95)<1500'],
    endpoint_errors: ['rate<0.02'],
  },
  tags: { suite: 'smoke' },
};

export function setup() {
  const ids = discoverTargets();
  const health = http.get(`${BASE_URL}/v1/health`, { headers: requestHeaders() });
  return { ids, healthStatus: health.status };
}

export default function (data) {
  const targets = buildTargets(data.ids);
  // Smoke covers every target in sequence, then uses the weighted sampler once.
  for (const target of targets) {
    hit(target);
  }
  hit(pickWeighted(targets));
  sleep(0.2);
}
