/* global __ENV, __VU */
import http from 'k6/http';
import { check } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';

/**
 * Shared traffic helpers for the k6 load-test suite (#459).
 *
 * The API is read-only, so every request is a GET. Each virtual user gets its
 * own documentation-range X-Forwarded-For address so the per-IP rate limiter
 * does not treat a load test from one machine as one abusive client. Set
 * API_KEY to also exercise the higher per-key rate limit.
 */

export const BASE_URL = (__ENV.BASE_URL || 'http://127.0.0.1:8080').replace(/\/+$/, '');
export const API_KEY = __ENV.API_KEY || '';
export const THINK_MIN_SECONDS = Number(__ENV.THINK_MIN_SECONDS || 0.5);
export const THINK_MAX_SECONDS = Number(__ENV.THINK_MAX_SECONDS || 2.5);

export const endpointErrors = new Rate('endpoint_errors');
export const endpointRequests = new Counter('endpoint_requests');
export const endpointDuration = new Trend('endpoint_duration', true);

/** One synthetic client address per VU, from 198.51.0.0/16 (RFC 5737). */
function clientAddress() {
  const vu = typeof __VU === 'number' && __VU > 0 ? __VU : 1;
  const third = 1 + (Math.floor(vu / 256) % 254);
  const fourth = 1 + ((vu * 37) % 254);
  return `198.51.${third}.${fourth}`;
}

export function requestHeaders() {
  const headers = {
    Accept: 'application/json',
    'X-Forwarded-For': clientAddress(),
  };
  if (API_KEY !== '') headers['X-API-Key'] = API_KEY;
  return headers;
}

/** A target is a name plus a function that builds its URL from discovered ids. */
export function discoverTargets() {
  const headers = requestHeaders();
  const getList = (path, fallback) => {
    const res = http.get(`${BASE_URL}${path}`, { headers, tags: { endpoint: 'setup' } });
    if (res.status !== 200) return fallback;
    try {
      return res.json();
    } catch {
      return fallback;
    }
  };

  const providers = getList('/v1/providers?limit=1', { providers: [] });
  const vouchers = getList('/v1/vouchers?limit=1', { vouchers: [] });
  const services = getList('/v1/services', { services: [] });

  const provider = providers.providers && providers.providers[0];
  const voucher = vouchers.vouchers && vouchers.vouchers[0];
  const service = services.services && services.services[0];

  return {
    providerAddress: provider ? provider.address : null,
    voucherId: voucher ? voucher.id : null,
    serviceCode: service ? service.code : null,
  };
}

/**
 * Main API endpoints with realistic traffic weights.
 *
 * Weighted roughly like a clinic directory dashboard: lists and stats are
 * common; detail pages follow a click from a list; health probes are a small
 * share from load balancers and monitors.
 */
export function buildTargets(ids) {
  const targets = [
    { name: 'health', weight: 6, path: '/v1/health' },
    { name: 'ready', weight: 2, path: '/v1/ready' },
    { name: 'stats', weight: 10, path: '/v1/stats' },
    { name: 'stats_daily', weight: 4, path: '/v1/stats/daily' },
    { name: 'providers', weight: 16, path: '/v1/providers?limit=20&status=Active' },
    { name: 'providers_near', weight: 4, path: '/v1/providers?limit=10&country=NG' },
    { name: 'services', weight: 10, path: '/v1/services' },
    { name: 'vouchers', weight: 16, path: '/v1/vouchers?limit=20' },
    { name: 'vouchers_settled', weight: 8, path: '/v1/vouchers?limit=20&status=Settled' },
    { name: 'receipts', weight: 7, path: '/v1/receipts?limit=20' },
    { name: 'governance', weight: 2, path: '/v1/governance' },
    { name: 'countries', weight: 3, path: '/v1/countries' },
  ];

  if (ids.providerAddress) {
    const address = encodeURIComponent(ids.providerAddress);
    targets.push(
      { name: 'provider_detail', weight: 10, path: `/v1/providers/${address}` },
      { name: 'provider_services', weight: 7, path: `/v1/providers/${address}/services` },
      { name: 'provider_availability', weight: 6, path: `/v1/providers/${address}/availability` },
    );
  }
  if (ids.voucherId) {
    targets.push({
      name: 'voucher_detail',
      weight: 8,
      path: `/v1/vouchers/${encodeURIComponent(ids.voucherId)}`,
    });
  }
  if (ids.serviceCode !== null && ids.serviceCode !== undefined) {
    targets.push({
      name: 'service_detail',
      weight: 5,
      path: `/v1/services/${encodeURIComponent(String(ids.serviceCode))}`,
    });
  }
  return targets;
}

export function pickWeighted(targets) {
  const total = targets.reduce((sum, target) => sum + target.weight, 0);
  let roll = Math.random() * total;
  for (const target of targets) {
    roll -= target.weight;
    if (roll <= 0) return target;
  }
  return targets[targets.length - 1];
}

/** Executes one weighted request, records per-endpoint metrics and checks status. */
export function hit(target) {
  const res = http.get(`${BASE_URL}${target.path}`, {
    headers: requestHeaders(),
    tags: { endpoint: target.name },
  });
  const ok = check(res, {
    [`${target.name} status is expected`]: (r) =>
      r.status === 200 ||
      ((target.name === 'ready' || target.name === 'health') && r.status === 503),
  });
  endpointRequests.add(1, { endpoint: target.name });
  endpointDuration.add(res.timings.duration, { endpoint: target.name });
  endpointErrors.add(!ok, { endpoint: target.name });
  return res;
}

/** Failed HTTP requests as a ratio; used by the real thresholds. */
export function isSuccessfulStatus(status) {
  return status === 200 || status === 304 || status === 503;
}
