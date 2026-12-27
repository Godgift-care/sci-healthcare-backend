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
 * Spike / flash-announcement traffic pattern (#459).
 *
 * Models a sudden arrival of clients after a campaign announcement: the
 * arrival rate jumps in seconds, holds while clients refresh, then drops.
 * Uses the constant-arrival-rate executor so the offered request rate is
 * independent of response latency.
 *
 *   k6 run loadtest/k6/spike.js
 *   BASE_URL=https://api.example.com PEAK_RPS=200 k6 run loadtest/k6/spike.js
 */
const peak = Number(__ENV.PEAK_RPS || 120);
const preAllocated = Number(__ENV.PRE_ALLOCATED_VUS || 30);
const maxVUs = Number(__ENV.MAX_VUS || 300);

export const options = {
  scenarios: {
    announcement_spike: {
      executor: 'ramping-arrival-rate',
      exec: 'spike',
      startRate: Math.max(1, Math.round(peak * 0.1)),
      timeUnit: '1s',
      preAllocatedVUs: preAllocated,
      maxVUs,
      stages: [
        { duration: '20s', target: Math.max(1, Math.round(peak * 0.15)) },
        { duration: '15s', target: peak },
        { duration: '45s', target: peak },
        { duration: '20s', target: Math.max(1, Math.round(peak * 0.2)) },
        { duration: '15s', target: 0 },
      ],
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.02'],
    http_req_duration: ['p(95)<1000', 'p(99)<2500'],
    endpoint_errors: ['rate<0.02'],
    dropped_iterations: ['count<100'],
  },
  tags: { suite: 'spike' },
};

export function setup() {
  return { ids: discoverTargets() };
}

export function spike(data) {
  const targets = buildTargets(data.ids);
  hit(pickWeighted(targets));
  sleep(Math.random() * (THINK_MAX_SECONDS - THINK_MIN_SECONDS) + THINK_MIN_SECONDS);
}
