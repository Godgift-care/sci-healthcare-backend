import { nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';

import {
  asAddress,
  asAmount,
  asBoolean,
  asHex,
  asId,
  asNumber,
  asTimestamp,
  decodeEvent,
  providerStatusName,
  serialiseEventData,
  voucherStatusName,
} from '../stellar/events.js';

describe('event value helpers', () => {
  it('normalizes amounts, ids, numbers, booleans and hex bytes', () => {
    expect(asAmount(1n)).toBe('1');
    expect(asAmount('2')).toBe('2');
    expect(asAmount(3)).toBe('3');
    expect(() => asAmount(1.5)).toThrow(TypeError);
    expect(() => asAmount({})).toThrow(TypeError);

    expect(asId(1n)).toBe('1');
    expect(asId(2)).toBe('2');
    expect(asId('3')).toBe('3');
    expect(() => asId(null)).toThrow(TypeError);

    expect(asNumber(1n)).toBe(1);
    expect(asNumber(2)).toBe(2);
    expect(() => asNumber('3')).toThrow(TypeError);

    expect(asBoolean(true)).toBe(true);
    expect(asBoolean(false)).toBe(false);
    expect(asBoolean(1n)).toBe(true);
    expect(asBoolean(0n)).toBe(false);
    expect(asBoolean(1)).toBe(true);
    expect(asBoolean(0)).toBe(false);
    expect(asBoolean('true')).toBe(true);
    expect(asBoolean('false')).toBe(false);
    expect(() => asBoolean('yes')).toThrow(TypeError);

    expect(asHex(new Uint8Array([0, 255]))).toBe('00ff');
    expect(asHex(Buffer.from([1, 2]))).toBe('0102');
    expect(asHex('abcd')).toBe('abcd');
    expect(() => asHex(1)).toThrow(TypeError);
  });

  it('formats addresses, timestamps and status names', () => {
    const address = 'GDOOCNK2HL6TB2Y7FDYNNMG4GTM2PNPY4XCTWG2INFPYYVA66FCPZKBK';
    expect(asAddress(address)).toBe(address);
    expect(() => asAddress('short')).toThrow(TypeError);
    expect(() => asAddress(1)).toThrow(TypeError);

    expect(asTimestamp(10n).getTime()).toBe(10_000);
    expect(providerStatusName('Active')).toBe('Active');
    expect(providerStatusName(1)).toBe('Active');
    expect(providerStatusName(99)).toBe('Unknown');
    expect(voucherStatusName('Settled')).toBe('Settled');
    expect(voucherStatusName(3)).toBe('Settled');
    expect(voucherStatusName(99)).toBe('Unknown');
  });

  it('serializes event data safely and decodes arrays or unknown values', () => {
    expect(
      JSON.parse(
        serialiseEventData({
          amount: 10n,
          bytes: new Uint8Array([1, 2]),
          when: new Date('2026-01-01T00:00:00Z'),
          nested: { big: 2n },
        }),
      ),
    ).toEqual({
      amount: '10',
      bytes: '0102',
      when: '2026-01-01T00:00:00.000Z',
      nested: { big: '2' },
    });

    const decoded = decodeEvent({
      id: 'e1',
      contractId: 'CC',
      ledger: 1,
      ledgerClosedAt: '2026-01-01T00:00:00Z',
      topic: [nativeToScVal('provider_registered', { type: 'symbol' })],
      value: nativeToScVal([1, 2]),
    });
    expect(decoded?.fields).toEqual({ provider: undefined });
    expect(decoded?.txHash).toBe('');

    expect(
      decodeEvent({
        id: 'e2',
        contractId: 'CC',
        txHash: 'abc',
        ledger: 1,
        ledgerClosedAt: '2026-01-01T00:00:00Z',
        topic: ['not-valid-xdr'],
        value: xdr.ScVal.scvVoid(),
      }),
    ).toBeNull();
  });
});
