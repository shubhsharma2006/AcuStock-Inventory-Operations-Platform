import test from 'node:test';
import assert from 'node:assert/strict';
import { remainingBatchStock, resolveMedicineScan } from '../src/lib/resolve-medicine-scan.ts';

test('scan selects the first dispensable FEFO pack and advances when the cart uses it', () => {
  const batch = { expiryDate: '2040-01-01', unitsPerPack: 10, looseUnitsAvailable: 0, availablePacks: 1 };
  const item = { _id: 'medicine', activeLots: [
    { ...batch, _id: 'expired', expiryDate: '2020-01-01' },
    { ...batch, _id: 'loose', availablePacks: 0 },
    { ...batch, _id: 'first' }, { ...batch, _id: 'next', expiryDate: '2041-01-01' },
  ] };
  const result = { exactProductId: item._id, items: [item] };
  assert.equal(resolveMedicineScan(result, []).lot._id, 'first');
  for (const dispenseMode of ['PACK', 'LOOSE']) {
    const cart = [{ lotId: 'first', dispenseMode, quantity: 1 }];
    assert.equal(resolveMedicineScan(result, cart).lot._id, 'next');
  }
  assert.equal(resolveMedicineScan({ exactProductId: null, items: [item, item] }, []).lot, undefined);
  assert.equal(resolveMedicineScan({ exactProductId: null, items: [item] }, []).lot, undefined);
  assert.equal(resolveMedicineScan({ exactProductId: null, items: [] }, []).lot, undefined);
});

test('manual and scanned quantities share the same opened strip balance', () => {
  const batch = { _id: 'first', expiryDate: '2040-01-01', unitsPerPack: 10, looseUnitsAvailable: 2, availablePacks: 2 };
  const cart = [
    { lotId: 'first', dispenseMode: 'PACK', quantity: 1 },
    { lotId: 'first', dispenseMode: 'LOOSE', quantity: 2 },
  ];
  assert.deepEqual(remainingBatchStock(batch, cart), { packs: 1, loose: 0, units: 10 });
  cart[1].quantity = 3;
  assert.deepEqual(remainingBatchStock(batch, cart), { packs: 0, loose: 9, units: 9 });
  const item = { _id: 'med', activeLots: [batch, { ...batch, _id: 'second' }] };
  assert.equal(resolveMedicineScan({ items: [item], exactProductId: 'med' }, cart).lot._id, 'second');
  cart[1].quantity = 12;
  assert.deepEqual(remainingBatchStock(batch, cart), { packs: 0, loose: 0, units: 0 });
});
