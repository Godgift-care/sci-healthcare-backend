import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * Issue #230: `render.yaml` carries contract ids that are copied by hand from
 * the contracts repository. A stale id makes the deployed indexer follow a
 * dead contract without an error, so the blueprint is checked against a
 * checked-in copy of `deployments/testnet.env`. Refresh that copy in one
 * command as documented in `docs/RUNBOOK.md`.
 */
const renderYaml = readFileSync(new URL('../../render.yaml', import.meta.url), 'utf8');
const testnetEnv = readFileSync(new URL('../../deployments/testnet.env', import.meta.url), 'utf8');

function stripQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/** Parse `KEY=value` lines, ignoring comments and blank lines. */
function parseEnvFile(text: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const separator = trimmed.indexOf('=');
    if (separator <= 0) continue;
    values.set(trimmed.slice(0, separator).trim(), stripQuotes(trimmed.slice(separator + 1)));
  }
  return values;
}

/**
 * Parse the active (uncommented) `envVars` in render.yaml. Each entry is a
 * `- key: NAME` followed by a sibling `value: ...`; keys that use `sync: false`
 * or `fromDatabase` have no literal value and are skipped.
 */
function parseRenderEnv(text: string): Map<string, string> {
  const values = new Map<string, string>();
  let currentKey: string | null = null;
  for (const line of text.split('\n')) {
    if (/^\s*#/.test(line)) continue;
    const keyMatch = /^\s*- key:\s*(\S+)\s*$/.exec(line);
    if (keyMatch?.[1] !== undefined) {
      currentKey = keyMatch[1];
      continue;
    }
    const valueMatch = /^\s+value:\s*(.+?)\s*$/.exec(line);
    if (valueMatch?.[1] !== undefined && currentKey !== null) {
      values.set(currentKey, stripQuotes(valueMatch[1]));
      currentKey = null;
    }
  }
  return values;
}

const published = parseEnvFile(testnetEnv);
const rendered = parseRenderEnv(renderYaml);

const contractKeys = [...published.keys()].filter((key) => key.endsWith('_CONTRACT_ID')).sort();

describe('render.yaml matches the published testnet deployment (#230)', () => {
  it('reads the checked-in deployment copy (canary for the assertions below)', () => {
    expect(contractKeys).toEqual([
      'FAUCET_CONTRACT_ID',
      'RECEIPT_CONTRACT_ID',
      'REGISTRY_CONTRACT_ID',
      'USDC_CONTRACT_ID',
      'VOUCHER_CONTRACT_ID',
    ]);
    expect(rendered.get('REGISTRY_CONTRACT_ID')).toBeDefined();
  });

  it('does not point render.yaml at an empty or placeholder contract id', () => {
    for (const key of contractKeys) {
      const value = rendered.get(key);
      expect(value, `render.yaml ${key}`).toBeDefined();
      expect(value, `render.yaml ${key}`).not.toBe('');
      expect(value, `render.yaml ${key}`).not.toMatch(/[<>]/);
    }
  });

  it('carries the same contract id as deployments/testnet.env for every role', () => {
    for (const key of contractKeys) {
      expect(rendered.get(key), `render.yaml ${key} must match deployments/testnet.env`).toBe(
        published.get(key),
      );
    }
  });

  it('keeps the network name in step with the published deployment', () => {
    expect(rendered.get('STELLAR_NETWORK')).toBe(published.get('STELLAR_NETWORK'));
  });
});
