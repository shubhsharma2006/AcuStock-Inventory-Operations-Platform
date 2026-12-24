'use strict';
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const Redis = require('ioredis');
const { commitSupplierInvoiceImport } = require('../src/services/pharmacyImportService');
const Tenant = require('../src/models/Tenant');
const User = require('../src/models/User');
const Company = require('../src/models/Company');
const Warehouse = require('../src/models/Warehouse');
const Item = require('../src/models/Item');
const InventoryLot = require('../src/models/InventoryLot');
const { buildTenantEntitlements } = require('../src/config/businessProfiles');
const { once } = require('node:events');
const secret = randomUUID();
const db = 'load_' + randomUUID().replaceAll('-', '');
const port = Number(process.env.POS_MONGO_PORT);
assert(Number.isInteger(port) && port > 0);
const uri = 'mongodb://127.0.0.1:' + port + '/' + db + '?replicaSet=rs0';
const redisUrl = 'redis://127.0.0.1:6394/13';
const base = 'http://127.0.0.1:5301/api/';
const smoke = process.argv.includes('--smoke');
const simultaneous = process.argv.includes('--simultaneous');
const rounds = simultaneous ? 1 : smoke ? 2 : 180;
const packs = rounds * 3 + 3;
const served = { a: 0, b: 0 };
const errors = {};
const times = [];
let replayed = 0;

async function post(token, path, payload, key = randomUUID()) {
  for (let retry = 0; ; retry++) {
    try {
      const res = await fetch(base + 'pharmacy/' + path, {
        method: 'POST', signal: AbortSignal.timeout(20000),
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'idempotency-key': key },
        body: JSON.stringify(payload)
      });
      const server = res.headers.get('x-test-replica');
      const raw = await res.text();
      if (!res.ok) throw Object.assign(new Error(path + ' ' + raw.slice(0, 220)), { status: res.status });
      assert(Object.hasOwn(served, server));
      served[server]++;
      return JSON.parse(raw);
    } catch (e) {
      if (!errors[e.status || e.name]) console.warn("First failed attempt", e.message);
      errors[e.status || e.name] = (errors[e.status || e.name] || 0) + 1;
      if (retry >= 12 || e.status < 500 || path.startsWith('shifts/')) throw e;
      await delay(Math.min(1500, 200 * (retry + 1)));
    }
  }
}

async function seed(store) {
  const ent = buildTenantEntitlements('PHARMACY_HYBRID');
  const tenant = await Tenant.create({
    name: 'Live Test Hybrid Pharmacy',
    slug: `live-hybrid-${store}`,
    businessProfile: 'PHARMACY_HYBRID',
    entitlements: ent,
    complianceProfile: {
      drugLicenseNo: 'MH-20B-999',
      drugLicenseExpiry: new Date(Date.now() + 365 * 86400000),
    },
  });

  const pharmacist = await User.create({
    name: 'Dr. Live Pharmacist',
    email: `pharm-${store}@test.local`,
    password: randomUUID(),
    role: 'ADMIN',
    tenantId: tenant._id,
    pharmacyCredentials: {
      isPharmacist: true,
      registrationNumber: 'PCI-LIVE-001',
      registrationExpiry: new Date(Date.now() + 365 * 86400000),
    },
  });

  const centralWh = await Warehouse.create({
    name: 'Central Depot',
    code: 'CENTRAL',
    type: 'CENTRAL',
    tenantId: tenant._id,
    createdBy: pharmacist._id,
  });
  const supplier = await Company.create({
    name: 'Cipla Distributors Live',
    type: 'SUPPLIER',
    industry: 'Healthcare',
    email: 'cipla-live@example.test',
    phone: '+919800000001',
    address: {
      street: 'Plot 12, MIDC',
      city: 'Mumbai',
      state: 'Maharashtra',
      zipCode: '400001',
    },
    tenantId: tenant._id,
    createdBy: pharmacist._id,
  });
  const item = await Item.create({
    name: 'Synthetic pack',
    sku: `AMOX-${store}`,
    uom: 'STRIP',
    purchasePrice: 80,
    salesPrice: 85,
    taxRate: 12,
    mrp: 100,
    mrpPaise: 10000,
    sellingPricePaise: 8500,
    verticalData: {
      saltComposition: 'Amoxicillin 500mg',
      dosageForm: 'CAPSULE',
      strength: '500 mg',
      scheduleClass: 'OTC',
      storageCondition: 'ROOM_TEMP',
      unitsPerPack: 10,
      packsPerBox: 10,
      allowSplitDispensing: true,
      defaultDiscountPercent: 10,
    },
    tenantId: tenant._id,
    createdBy: pharmacist._id,
  });
  const tenantId = tenant._id;
  const warehouseId = centralWh._id;
  const productId = item._id;
  await commitSupplierInvoiceImport({ tenantId, userId: pharmacist._id, userRole: pharmacist.role, payload: {
    supplierId: supplier._id, warehouseId, vendorInvoiceNumber: 'MULTI',
    rows: [{ productId, batchNumber: 'MULTI', paidPacks: packs, physicalPacksReceived: packs,
      unitsPerPack: 10, packsPerBox: 10, rateExGstPaisePerPack: 8000, mrpPaise: 10000,
      gstRatePercent: 12, expiryDate: new Date(Date.now() + 180 * 86400000) }],
  } });
  const lot = await InventoryLot.findOne({ tenantId, warehouseId, lotNumber: 'MULTI' });
  const users = [pharmacist];
  for (const n of [1,2]) users.push(await User.create({
    tenantId, name: 'Test ' + n, role: 'ADMIN', password: randomUUID(),
    email: 'staff-' + store + '-' + n + '@example.test'
  }));
  return Promise.all(users.map(async (user, n) => {
    const token = jwt.sign({ _id: user._id, tenantId }, secret, { expiresIn: '3h' });
    const { shift } = await post(token, 'shifts/open', { warehouseId, counterCode: 'REG' + n, openingFloatPaise: 100000 });
    return { token, tenantId, shiftId: shift._id, lotId: lot._id, productId, ids: [] };
  }));
}

async function sale(c, replay) {
  const start = performance.now();
  const key = randomUUID();
  const send = () => post(c.token, 'counter-bills', { shiftId: c.shiftId, paymentMethod: 'CASH',
    lines: [{ productId: c.productId, lotId: c.lotId, dispenseMode: 'PACK', quantity: 1, discountPercentOverride: 0 }]
  }, key);
  const result = await Promise.all(replay ? [send(), send()] : [send()]);
  const bill = result[0].invoice;
  assert.equal(bill.totalsPaise.grandTotalPaise, 10000);
  if (replay) {
    assert.equal(result[1].invoice._id, bill._id);
    assert(result.some(r => r.idempotentReplay));
    replayed++;
  }
  c.ids.push(bill._id);
  c.bill ||= bill;
  times.push(Math.round(performance.now() - start));
}

async function close(c) {
  const { token, shiftId, bill } = c;
  const { creditNote } = await post(token, 'returns', { invoiceId: bill._id, packagingIntact: false,
    coldChainMaintained: true, lines: [{ invoiceItemId: bill.items[0]._id, dispenseMode: 'PACK',
      returnQty: 1, requestedDisposition: 'QUARANTINE' }] });
  const key = randomUUID();
  for (let n = 0; n < 2; n++) await post(token, 'credit-notes/' + creditNote._id + '/payout', { shiftId, refundMethod: 'CASH' }, key);
  const cash = 100000 + 10000 * (rounds - 1);
  const { shift } = await post(token, 'shifts/' + shiftId + '/close', { countedCashPaise: cash });
  assert.equal(shift.variancePaise, 0);
  assert.equal(shift.expectedCashPaise, cash);
  assert.equal(shift.counterBillCount, rounds);
}

async function failover() {
  const sentinel = new Redis(26395, '127.0.0.1', { maxRetriesPerRequest: 1 });
  const writer = new Redis(redisUrl, { maxRetriesPerRequest: 1 });
  try {
    const current = async () => (await sentinel.sentinel('get-master-addr-by-name', 'pos'))[1];
    const before = await current();
    assert(['6395','6396'].includes(before));
    assert.match(await writer.info('replication'), /connected_slaves:[1-9]/);
    const start = Date.now();
    await sentinel.sentinel('failover', 'pos');
    for (let n = 0; n < 100; n++) {
      await delay(300);
      const after = await current();
      if (after === before) continue;
      const info = await writer.info().catch(() => '');
      if (!info.includes('tcp_port:' + after) || !info.includes('role:master')) continue;
      assert.equal(await writer.set(db, 'ok', 'EX', 60), 'OK');
      console.log('PROMOTED', before, after, Date.now() - start, 'ms');
      return;
    }
    throw new Error('No writable promoted primary');
  } finally {
    writer.disconnect();
    sentinel.disconnect();
  }
}

async function reconcile(counters) {
  const raw = mongoose.connection.db;
  const closing = 100000 + (rounds - 1) * 10000;
  const drawers = await raw.collection('cashshifts').find({}).toArray();
  assert.equal(drawers.length, counters.length);
  assert.equal(new Set(drawers.map(d => String(d.openedBy))).size, counters.length);
  for (const d of drawers) {
    assert.equal(d.status, 'CLOSED');
    assert.equal(d.countedCashPaise, closing);
    assert.equal(d.expectedCashPaise, closing);
    assert.equal(d.variancePaise, 0);
  }
  const refunds = raw.collection('creditnotes');
  assert.equal(await refunds.countDocuments(), counters.length);
  assert.equal(await refunds.countDocuments({
    refundMethod: 'CASH', refundStatus: 'REFUNDED', payoutPaise: 10000
  }), counters.length);
  const expected = new Map(counters.map(c => [c.shiftId, new Set(c.ids)]));
  const numbers = new Set();
  for await (const bill of raw.collection('invoices').find({}, { projection: { tenantId:1, shiftId:1, invoiceNumber:1 } })) {
    assert(expected.get(String(bill.shiftId))?.delete(String(bill._id)));
    numbers.add(bill.tenantId + ':' + bill.invoiceNumber);
  }
  assert.equal(numbers.size, counters.length * rounds);
  assert([...expected.values()].every(s => !s.size));
  const balances = new Map();
  for await (const row of mongoose.model('StockLedger').collection.find({})) {
    const id = String(row.lotAllocations[0].lotId);
    if (!balances.has(id)) balances.set(id, { IN:0, OUT:0, ADJUSTMENT_IN:0 });
    balances.get(id)[row.type] += row.quantity;
  }
  const lots = new Set(counters.map(c => String(c.lotId)));
  assert.equal(lots.size, 100);
  assert.equal(balances.size, lots.size);
  for (const id of lots) {
    const lot = await InventoryLot.findById(id);
    assert.equal(lot.remainingQty, 30);
    assert.equal(lot.quarantinedQty, 30);
    assert.deepEqual(balances.get(id), { IN: packs*10, OUT: rounds*30, ADJUSTMENT_IN:30 });
  }
  assert(served.a && served.b);
  console.log('PASS', { served, errors, replayed, drawers: counters.length, invoices: numbers.size,
    closingPaise: 100000 + (rounds-1)*10000, variance:0 });
}

async function run() {
  const children = [];
  try {
    await mongoose.connect(uri);
    for (const p of [5211,5212]) {
      const child = spawn(process.execPath, ['index.js'], { stdio:'inherit',
        env: { ...process.env, NODE_ENV:'test', POS_LOAD_TEST:'1', PORT:String(p),
          JWT_SECRET:secret, REDIS_URL:redisUrl, MONGODB_URI:uri } });
      children.push(child);
      for (let i = 0; i < 120; i++) {
        await delay(250);
        assert(child.exitCode === null && i < 119, 'startup');
        const h = await fetch('http://127.0.0.1:' + p + '/api/health').then(r => r.json()).catch(() => null);
        if (h?.database === 'connected' && h.redis === 'connected') break;
      }
    }
    await delay(3500);
    await Promise.all(Object.values(mongoose.models).map(m => m.init()));
    console.log('SEED', db);
    const counters = [];
    for (let i = 0; i < 100; i += 5) {
      const group = await Promise.all(Array.from({length:5}, (_,j) => seed(i+j)));
      counters.push(...group.flat());
    }
    assert.equal(new Set(counters.map(c => c.shiftId)).size, 300);
    console.log('OPEN', counters.length, new Date());
    if (simultaneous) {
      const start = performance.now();
      await Promise.all(counters.map(c => sale(c, false)));
      console.log('SIMULTANEOUS', counters.length, 'ms', Math.round(performance.now() - start));
    }
    const phases = smoke ? [[2,30]] : [[120,10],[60,30]];
    for (const [count,rate] of (simultaneous ? [] : phases)) {
      const start = performance.now();
      let maxDispatchLag = 0;
      times.length = 0;
      const tasks = counters.map(async (c,i) => {
        for (let n = 0; n < count; n++) {
          const due = start + (n*300+i)*1000/rate;
          await delay(Math.max(0, due - performance.now()));
          maxDispatchLag = Math.max(maxDispatchLag, performance.now() - due);
          await sale(c, n % 10 === 0);
          if (!i && n % 5 === 0) console.log('progress', new Date(), times.length, errors);
        }
      });
      if (rate === 30) tasks.push(delay(smoke ? 5000 : 60000).then(failover));
      await Promise.all(tasks);
      times.sort((a,b) => a-b);
      console.log('PHASE', rate, times.length, 'ms', Math.round(performance.now()-start), 'p95', times[Math.ceil(times.length*.95)-1],
        'maxDispatchLagMs', Math.round(maxDispatchLag), 'worstMs', times.at(-1));
      if (maxDispatchLag > 1000) console.warn('Schedule interrupted. Do not certify sustained load.');
    }
    for (let n = 0; n < 300; n += 6) await Promise.all(counters.slice(n,n+6).map(close));
    await reconcile(counters);
  } finally {
    await Promise.all(children.map(async child => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const done = once(child, 'exit');
      child.kill('SIGTERM');
      await done;
    }));
    if (mongoose.connection.name === db) await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
}
run().catch(err => { console.error('FAILED', err); process.exitCode = 1; });
