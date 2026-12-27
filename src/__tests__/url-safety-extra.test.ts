import { describe, expect, it } from 'vitest';

import { assertSafeDestination, isPrivateAddress } from '../lib/url-safety.js';

describe('isPrivateAddress edge cases', () => {
  it('handles malformed and mixed IPv6 literals safely', () => {
    for (const address of [
      '::ffff:999.1.1.1',
      '1:2:3:4:5:6:7:8:9',
      '1::2::3',
      '1:2:3:4:5:6:7',
      '12345::',
      'not-an-ip',
    ]) {
      expect(isPrivateAddress(address), address).toBe(true);
    }
  });

  it('recognises zoned, mapped, compatible and reserved ranges', () => {
    for (const address of [
      'fe80::1%eth0',
      '::',
      '::1',
      '::127.0.0.1',
      '0:0:0:0:0:0:127.0.0.1',
      '::8.8.8.8',
      '::ffff:10.0.0.1',
      'fc00::1',
      'fe80::1',
      'ff02::1',
      '192.0.0.1',
      '192.0.2.1',
      '198.18.0.1',
      '198.51.100.1',
      '203.0.113.1',
      '100.64.0.1',
      '224.0.0.1',
    ]) {
      expect(isPrivateAddress(address), address).toBe(true);
    }

    for (const address of [
      '1:2:3:4:5:6:7:8',
      '0:0:0:0:0:0:8.8.8.8',
      '::ffff:8.8.8.8',
      '2001:db8::1',
      '192.0.3.1',
      '198.51.101.1',
      '203.0.114.1',
      '8.8.8.8',
      '172.15.0.1',
    ]) {
      expect(isPrivateAddress(address), address).toBe(false);
    }
  });

  it('allows public IPv6 URLs through the destination check', async () => {
    await expect(
      assertSafeDestination('https://[2001:db8::1]/hook', {
        resolve: async () => [{ address: '2001:db8::1', family: 6 }],
      }),
    ).resolves.toBeUndefined();
  });
});
