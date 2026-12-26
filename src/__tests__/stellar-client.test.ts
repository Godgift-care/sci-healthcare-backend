import { Address } from '@stellar/stellar-sdk';
import { describe, expect, it, vi } from 'vitest';

import { addressToScVal, latestLedger, server } from '../stellar/client.js';
import { FailoverRpcServer, RpcPool } from '../stellar/rpc-pool.js';

const RPC = 'https://rpc.example.org';

describe('stellar client helpers', () => {
  it('encodes a Stellar address as an ScVal', () => {
    const address = 'GDOOCNK2HL6TB2Y7FDYNNMG4GTM2PNPY4XCTWG2INFPYYVA66FCPZKBK';
    expect(addressToScVal(address).toXDR('base64')).toBe(
      Address.fromString(address).toScVal().toXDR('base64'),
    );
  });

  it('reads the latest ledger from the active server', async () => {
    const spy = vi.spyOn(server, 'getLatestLedger').mockResolvedValue({ sequence: 321 } as never);
    try {
      expect(await latestLedger()).toBe(321);
    } finally {
      spy.mockRestore();
    }
  });

  it('forwards simulation and contract-instance calls through failover', async () => {
    const fake = {
      simulateTransaction: vi.fn(async () => ({ ok: 'sim' })),
      getContractInstance: vi.fn(async () => ({ ok: 'instance' })),
    };
    const failover = new FailoverRpcServer(
      new RpcPool([RPC], {
        maxFailures: 1,
        factory: () => fake as never,
      }),
    );
    await expect(failover.simulateTransaction({} as never)).resolves.toEqual({ ok: 'sim' });
    await expect(failover.getContractInstance('C'.repeat(56))).resolves.toEqual({
      ok: 'instance',
    });
  });

  it('uses the silent default logger when no pool logger is given', async () => {
    let calls = 0;
    const flaky = {
      getLatestLedger: vi.fn(async () => {
        calls += 1;
        if (calls === 1) throw new Error('blip');
        return { sequence: 1 };
      }),
    };
    const single = new RpcPool([RPC], { maxFailures: 2, factory: () => flaky as never });
    await expect(single.run((s) => s.getLatestLedger())).rejects.toThrow('blip');
    await expect(single.run((s) => s.getLatestLedger())).resolves.toEqual({ sequence: 1 });

    let first = true;
    const byUrl: Record<string, unknown> = {
      'https://rpc-a.example.org': {
        getLatestLedger: vi.fn(async () => {
          if (first) {
            first = false;
            throw new Error('down');
          }
          return { sequence: 2 };
        }),
      },
      'https://rpc-b.example.org': {
        getLatestLedger: vi.fn(async () => ({ sequence: 3 })),
      },
    };
    const rotating = new RpcPool(['https://rpc-a.example.org', 'https://rpc-b.example.org'], {
      maxFailures: 1,
      factory: (url) => byUrl[url] as never,
    });
    await expect(rotating.run((s) => s.getLatestLedger())).resolves.toEqual({ sequence: 3 });
  });
});
