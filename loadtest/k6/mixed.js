/* global __ENV */
import { sleep } from 'k6';

import {
  THINK_MAX_SECONDS,
  THINK_MIN_SECONDS,
  buildTargets,
  discoverTargets,
  hit,
  pickWeighted,
} from './lib/traffic.js';

/**
 * Realistic mixed read traffic for the main API (#459).
 *
 *   k6 run loadtest/k6/mixed.js
 *   BASE_URL=https://api.example.com API_KEY=... k6 run loadtest/k6/mixed.js
 *   VUS=50 DURATION=5m k6 run loadtest/k6/mixed.js
 *
 * Step-up then step-down load: a quiet baseline, a busy clinic-hours plateau,
 * a smaller second wave, then cool-down. Each virtual user samples endpoints
 * by realistic weights and pauses between requests.
 */
const vus = Number(__ENV.VUS || 20);
const duration = __ENV.DURATION || '2m';

export const options = {
  scenarios: {
    mixed_browsing: {
      executor: 'ramping-vus',
      exec: 'browsing',
      startVUs: 0,
      stages: [
        { duration: '20s', target: Math.max(1, Math.round(vus * 0.25)) },
        { duration: '30s', target: vus },
        { duration, target: vus },
        { duration: '20s', target: Math.max(1, Math.round(vus * 0.4)) },
        { duration: '20s', target: 0 },
      ],
      gracefulRampDown: '30s',
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],
    http_req_duration: ['p(50)<150', 'p(95)<500', 'p(99)<1500'],
    endpoint_errors: ['rate<0.01'],
    'http_req_duration{endpoint:providers}': ['p(95)<500'],
    'http_req_duration{endpoint:vouchers}': ['p(95)<500'],
    'http_req_duration{endpoint:provider_availability}': ['p(95)<500'],
  },
  tags: { suite: 'mixed' },
};

export function setup() {
  return { ids: discoverTargets() };
}

export function browsing(data) {
  const targets = buildTargets(data.ids);
  hit(pickWeighted(targets));
  sleep(Math.random() * (THINK_MAX_SECONDS - THINK_MIN_SECONDS) + THINK_MIN_SECONDS);
}
