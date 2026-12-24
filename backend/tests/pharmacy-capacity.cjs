'use strict';

const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const mongoose = require('mongoose');
const { executeCounterCheckout } = require('../src/services/checkoutService');
const { closeCashShift, completeCreditNoteRefundPayout } = require('../src/services/cashShiftService');
const { executeCounterReturn } = require('../src/services/returnService');
const { commitSupplierInvoiceImport } = require('../src/services/pharmacyImportService');
const { computeRequestHash } = require('../src/middleware/idempotency');

module.exports = async function exerciseCapacity(t, { tenantId, pharmacist, item, supplier }) {
  const { Warehouse, CashShift, Item, InventoryLot, Invoice } = mongoose.models;
  const catalog = require('../src/routes/pharmacy').stack.find(layer => layer.route?.path === '/catalog').route.stack.at(-1).handle;
  const scope = { tenantId, userId: pharmacist._id, userRole: 'MANAGER' };
  const expiryDate = new Date(Date.now() + 180 * 86400000);
  const stores = await Warehouse.insertMany(Array.from({ length: 100 }, (_, i) => ({
    tenantId, createdBy: pharmacist._id, name: 'Capacity store ' + i, code: 'CAP' + i, type: 'BRANCH',
  })));
  const shifts = await CashShift.insertMany(Array.from({ length: 300 }, (_, i) => ({
    tenantId, openedBy: pharmacist._id, shiftNumber: 'CAP' + i, counterCode: 'TILL' + i,
    warehouseId: stores[i % stores.length]._id, openingFloatPaise: 10000,
  })));
  const drugs = await Item.insertMany(Array.from({ length: 1000 }, (_, i) => ({
    tenantId, createdBy: pharmacist._id, name: 'Benchmark medicine ' + i, uom: 'STRIP', sku: 'CAP' + i, barcode: '010000' + i,
    verticalData: { ...item.verticalData }, mrpPaise: 10000, mrp: 100, taxRate: 12,
    salesPrice: 85, purchasePrice: 80,
  })));
  const lots = await InventoryLot.insertMany(shifts.map((shift, i) => ({
    tenantId, warehouseId: shift.warehouseId, productId: drugs[i]._id, lotNumber: 'BENCH' + i,
    remainingQty: 100, initialQty: 100, physicalOnHandQty: 100, unitsPerPack: 10, sealedPacks: 10,
    mrpPaise: 10000, costPaise: 8000, expiryDate,
  })));
  const receipts = [];
  for (const rate of [10, 30]) {
    const start = performance.now();
    const searches = [], saves = [];
    const tasks = shifts.map(async (shift, i) => {
      await delay(Math.max(0, start + i * 1000 / rate - performance.now()));
      const scanStart = performance.now();
      const result = await catalog({
        tenantId, user: pharmacist, query: { lookup: 'pos', search: drugs[i].barcode, shiftId: shift._id.toString() },
      }, { json: value => value });
      searches.push(performance.now() - scanStart);
      assert.equal(String(result.exactProductId), String(drugs[i]._id));
      assert.equal(String(result.items[0].activeLots[0]._id), String(lots[i]._id));
      const payload = { shiftId: shift._id, paymentMethod: 'CASH',
        lines: [{ productId: drugs[i]._id, lotId: lots[i]._id, dispenseMode: 'PACK', quantity: 1 }] };
      const saveStart = performance.now();
      const receipt = await executeCounterCheckout({ ...scope, payload, checkoutRequest: {
        endpoint: 'POST:/api/pharmacy/counter-bills', key: 'capacity-' + rate + '-' + i, requestHash: computeRequestHash(payload),
      } });
      saves.push(performance.now() - saveStart);
      assert.equal(receipt.totalsPaise.grandTotalPaise, 9000);
      if (rate === 10) receipts[i] = receipt;
    });
    if (rate === 30) {
      tasks.push(commitSupplierInvoiceImport({ ...scope, payload: {
        warehouseId: stores[0]._id, supplierId: supplier._id, vendorInvoiceNumber: 'CAPACITY-IMPORT',
        rows: drugs.slice(300, 800).map((drug, i) => ({
          productId: drug._id, batchNumber: 'IMPORT' + i, expiryDate, paidPacks: 1, physicalPacksReceived: 1,
          unitsPerPack: 10, packsPerBox: 1, mrpPaise: 10000, rateExGstPaisePerPack: 8000, gstRatePercent: 12,
        })),
      } }).then(imported => assert.equal(imported.lotIds.length, 500)));
      for (let i = 0; i < 3; i++) tasks.push((async () => {
        await delay(1000 * (i + 1));
        const { creditNote } = await executeCounterReturn({ ...scope, user: pharmacist, payload: {
          invoiceId: receipts[i]._id, packagingIntact: false, reason: 'DEFECTIVE_PRODUCT',
          lines: [{ invoiceItemId: receipts[i].items[0]._id, dispenseMode: 'LOOSE', requestedDisposition: 'QUARANTINE', returnQty: 1 }],
        } });
        await completeCreditNoteRefundPayout({ ...scope, creditNoteId: creditNote._id, shiftId: shifts[i]._id, refundMethod: 'CASH' });
      })());
    }
    const results = await Promise.allSettled(tasks);
    for (const result of results) if (result.status === 'rejected') throw result.reason;
    const p95 = values => Math.ceil(values.sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1]);
    t.diagnostic(`Offered ${rate}/s: ${saves.length} saves, p95 scan ${p95(searches)} ms, p95 save ${p95(saves)} ms`);
    assert.ok(p95(searches) <= 300 && p95(saves) <= 1500, 'Local latency target exceeded');
  }
  for (let i = 0; i < shifts.length; i++) {
    const stock = await InventoryLot.findById(lots[i]._id);
    assert.equal(stock.remainingQty, 80);
    assert.equal(stock.quarantinedQty, i < 3 ? 1 : 0);
    assert.equal(stock.physicalOnHandQty, 80 + stock.quarantinedQty);
    const { shift } = await closeCashShift({ ...scope, shiftId: shifts[i]._id, countedCashPaise: i < 3 ? 27100 : 28000 });
    assert.equal(shift.variancePaise, 0);
    assert.equal(shift.counterBillCount, 2);
  }
  const invoiceFilter = { tenantId, shiftId: { $in: shifts.map(shift => shift._id) } };
  assert.equal(await Invoice.countDocuments(invoiceFilter), 600);
  const numbers = (await Invoice.distinct('invoiceNumber', invoiceFilter)).sort();
  assert.equal(numbers.length, 600);
  const first = Number(numbers[0].slice(3));
  numbers.forEach((number, i) => assert.equal(number, 'CB-' + String(first + i).padStart(8, '0')));
};
