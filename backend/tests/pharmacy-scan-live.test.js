'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const Item = require('../src/models/Item');
const InventoryLot = require('../src/models/InventoryLot');
const pharmacy = require('../src/routes/pharmacy');

test('POS catalog resolves exact identifiers independently of text results and orders sellable batches', {
  skip: !process.env.PHARMACY_LIVE_MONGO_URI,
}, async t => {
  await mongoose.connect(process.env.PHARMACY_LIVE_MONGO_URI, { dbName: 'acustock_scan_' + new mongoose.Types.ObjectId() });
  t.after(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });
  const tenantId = new mongoose.Types.ObjectId();
  const createMedicine = pharmacy.stack.find(layer => layer.route?.path === '/items').route.stack.at(-1).handle;
  let created;
  const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(data) { created = data; } };
  await createMedicine({
    tenantId, user: { _id: new mongoose.Types.ObjectId() },
    body: { name: 'Z tablet 10mg', sku: 'tab-10', barcode: '00078', uom: 'STRIP',
      salesPrice: 100, purchasePrice: 62.35, purchaseCostPaise: 6235,
      verticalData: { unitsPerPack: 10, dosageForm: 'TABLET' } },
  }, res);
  assert.equal(res.statusCode, 201, JSON.stringify(created));
  assert.equal(created.item.purchaseCostPaise, 6235);
  assert.equal(created.item.sku, 'TAB-10');
  assert.equal(created.item.barcode, '00078');
  const productId = created.item._id;
  const sample = { isActive: true, tenantId };
  await Item.collection.insertMany([
    ...Array.from({ length: 45 }, (_, i) => ({ ...sample, name: 'A code 00078 ' + i })),
    { ...sample, name: 'Z tablet 20mg', sku: 'TAB-20', barcode: 'DUP' },
    { ...sample, name: 'Different item', sku: 'DUP' },
    { ...sample, tenantId: new mongoose.Types.ObjectId(), name: 'Other tenant', barcode: '00078' },
    { ...sample, isActive: false, name: 'Inactive', barcode: '00078' },
  ]);
  const lot = { tenantId, productId, status: 'ACTIVE', unitsPerPack: 10, remainingQty: 10, sealedPacks: 1 };
  const future = days => new Date(Date.now() + days * 86400000);
  await InventoryLot.collection.insertMany([
    { ...lot, lotNumber: 'later', expiryDate: future(30) },
    { ...lot, lotNumber: 'earlier', expiryDate: future(10) },
    { ...lot, lotNumber: 'loose', expiryDate: future(1), remainingQty: 3, sealedPacks: 0, looseUnitsAvailable: 3 },
    { ...lot, lotNumber: 'expired', expiryDate: future(-1) },
    { ...lot, lotNumber: 'empty', expiryDate: future(2), remainingQty: 0 },
  ]);
  const endpoint = pharmacy.stack.find(layer => layer.route?.path === '/catalog').route.stack.at(-1).handle;
  async function lookup(search) {
    let result;
    await endpoint({ tenantId, query: { search, lookup: 'pos' } }, { json(data) { result = data; } });
    return result;
  }
  for (const term of ['00078', ' tab-10 ']) {
    const result = await lookup(term);
    assert.equal(String(result.exactProductId), String(productId));
    assert.deepEqual(result.items[0].activeLots.map(l => [l.lotNumber, l.availablePacks]),
      [['loose', 0], ['earlier', 1], ['later', 1]]);
  }
  for (const term of ['DUP', 'Z tablet']) {
    const result = await lookup(term);
    assert.equal(result.exactProductId, null);
    assert.equal(result.items.length, 2);
  }
  assert.deepEqual((await lookup('.*')).items, []);
});
