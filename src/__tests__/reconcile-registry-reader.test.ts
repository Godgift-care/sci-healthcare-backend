import { describe, expect, it, vi } from 'vitest';

const { readContract } = vi.hoisted(() => ({
  readContract: vi.fn(async () => ({ mocked: true })),
}));

vi.mock('../stellar/client.js', () => ({ readContract }));

import { registryReader } from '../stellar/reconcile-registry.js';
import { env } from '../env.js';

describe('registryReader', () => {
  it('reads providers and services through the registry contract', async () => {
    const address = 'GDOOCNK2HL6TB2Y7FDYNNMG4GTM2PNPY4XCTWG2INFPYYVA66FCPZKBK';

    await expect(registryReader.provider(address)).resolves.toEqual({ mocked: true });
    expect(readContract).toHaveBeenLastCalledWith(env.REGISTRY_CONTRACT_ID, 'get_provider', [
      expect.any(Object),
    ]);

    await registryReader.services(address, [7, 9]);
    expect(readContract).toHaveBeenLastCalledWith(env.REGISTRY_CONTRACT_ID, 'get_services', [
      expect.any(Object),
      expect.any(Object),
    ]);

    await registryReader.service(address, 7);
    expect(readContract).toHaveBeenLastCalledWith(env.REGISTRY_CONTRACT_ID, 'get_service', [
      expect.any(Object),
      expect.any(Object),
    ]);
  });
});
