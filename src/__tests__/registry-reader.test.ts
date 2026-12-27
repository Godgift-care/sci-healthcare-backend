import { describe, expect, it, vi } from 'vitest';

vi.mock('../stellar/client.js', () => ({
  readContract: vi.fn(async () => ({ mocked: true })),
  ContractReadError: class ContractReadError extends Error {},
}));

import { env } from '../env.js';
import { readContract } from '../stellar/client.js';
import { registryReader } from '../stellar/reconcile-registry.js';

const ADDRESS = 'GDOOCNK2HL6TB2Y7FDYNNMG4GTM2PNPY4XCTWG2INFPYYVA66FCPZKBK';

describe('live registry reader', () => {
  it('calls the registry contract for providers, service batches and single services', async () => {
    await registryReader.provider(ADDRESS);
    expect(vi.mocked(readContract)).toHaveBeenLastCalledWith(
      env.REGISTRY_CONTRACT_ID,
      'get_provider',
      expect.arrayContaining([expect.anything()]),
    );

    await registryReader.services(ADDRESS, [7, 8]);
    expect(vi.mocked(readContract)).toHaveBeenLastCalledWith(
      env.REGISTRY_CONTRACT_ID,
      'get_services',
      [expect.anything(), expect.anything()],
    );

    await registryReader.service(ADDRESS, 7);
    expect(vi.mocked(readContract)).toHaveBeenLastCalledWith(
      env.REGISTRY_CONTRACT_ID,
      'get_service',
      [expect.anything(), expect.anything()],
    );
  });
});
