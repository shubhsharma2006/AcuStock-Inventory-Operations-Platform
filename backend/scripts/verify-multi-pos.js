'use strict';
// Local only. Run from backend with POS_MONGO_PORT and POS_REDIS_PORT.
// Uses a new database on the local replica set and Redis DB 14 for the two APIs.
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

async function run() {
  const mongoPort = Number(process.env.POS_MONGO_PORT);
  const redisPort = Number(process.env.POS_REDIS_PORT);
  assert(mongoPort && redisPort, 'Provide local Mongo and Redis ports');
  const dbName = 'pos_check_' + randomUUID().replaceAll('-', '');
  const uri = 'mongodb://127.0.0.1:' + mongoPort + '/' + dbName + '?replicaSet=rs0';
  const redisUrl = 'redis://127.0.0.1:' + redisPort + '/14';
  const redis = new Redis(redisUrl, { maxRetriesPerRequest: 1 });
  const secret = randomUUID();
  const children = [];
  try {
    assert.equal(await redis.ping(), 'PONG');
    console.log("Redis ready");
    await mongoose.connect(uri);
    console.log("Replica set connected");
    const ports = [5211, 5212];
    for (const port of ports) {
      const child = spawn(process.execPath, ['index.js'], {
        env: { ...process.env, NODE_ENV: 'test', PORT: String(port), JWT_SECRET: secret,
          HOSTNAME: dbName + port, MONGODB_URI: uri, REDIS_URL: redisUrl },
        stdio: 'inherit',
      });
      children.push(child);
      for (let i = 0; ; i++) {
        await delay(250);
        assert(child.exitCode === null && i < 80, 'API startup failed ' + port);
        const health = await fetch('http://127.0.0.1:' + port + '/api/health').then(r => r.json()).catch(() => null);
        if (health?.redis === 'connected' && health.database === 'connected') break;
      }
    }
    let leader;
    for (let attempt = 0; attempt < 80 && !leader; attempt++) {
      await delay(250);
      leader = await redis.get('acustock:leader:crons');
    }
    assert(ports.some(port => leader?.startsWith(dbName + port + '-')), 'Expected a leader from this run');
    await Promise.all(Object.values(mongoose.models).map(model => model.init()));
    const ent = buildTenantEntitlements('PHARMACY_HYBRID');
    const tenant = await Tenant.create({
      name: 'Live Test Hybrid Pharmacy',
      slug: `live-hybrid-${Date.now()}`,
      businessProfile: 'PHARMACY_HYBRID',
      entitlements: ent,
      complianceProfile: {
        drugLicenseNo: 'MH-20B-999',
        drugLicenseExpiry: new Date(Date.now() + 365 * 86400000),
      },
    });

    const pharmacist = await User.create({
      name: 'Dr. Live Pharmacist',
      email: `pharm-${Date.now()}@test.local`,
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
      email: 'cipla-live@example.com',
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
      sku: `AMOX-${Date.now()}`,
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
    const token = jwt.sign({ _id: pharmacist._id, tenantId }, secret, { expiresIn: '5m' });
    async function post(index, path, payload, key = randomUUID()) {
      const response = await fetch('http://127.0.0.1:' + ports[index] + '/api/pharmacy/' + path, {
        method: 'POST', headers: { authorization: 'Bearer ' + token,
          'content-type': 'application/json', 'idempotency-key': key },
        body: JSON.stringify(payload), signal: AbortSignal.timeout(15000),
      });
      const data = await response.json();
      if (!response.ok) throw Object.assign(new Error(path + ' ' + JSON.stringify(data)), { status: response.status, code: data.code });
      return data;
    }
    const packs = 12;
    await commitSupplierInvoiceImport({ tenantId, userId: pharmacist._id, userRole: pharmacist.role, payload: {
      supplierId: supplier._id, warehouseId, vendorInvoiceNumber: 'MULTI',
      rows: [{ productId, batchNumber: 'MULTI', paidPacks: packs, physicalPacksReceived: packs,
        unitsPerPack: 10, packsPerBox: 10, rateExGstPaisePerPack: 8000, mrpPaise: 10000,
        gstRatePercent: 12, expiryDate: new Date(Date.now() + 180 * 86400000) }],
    } });
    const lot = await InventoryLot.findOne({ tenantId, warehouseId, lotNumber: 'MULTI' });
    assert.equal(lot.remainingQty, 120);
    const { shift: { _id: shiftId } } = await post(0, 'shifts/open', {
      counterCode: 'MULTI', openingFloatPaise: 100000, warehouseId,
    });
    const sell = (index, key) => post(index, 'counter-bills', { shiftId, paymentMethod: 'CASH',
      lines: [{ productId, lotId: lot._id, dispenseMode: 'PACK', quantity: 1, discountPercentOverride: 0 }],
    }, key);
    const bills = [];
    for (let n = 0; n < packs - 1; n++) {
      const key = randomUUID();
      const pair = await Promise.all([sell(0, key), sell(1, key)]);
      assert.equal(pair[0].invoice._id, pair[1].invoice._id);
      assert.equal(pair.filter(r => r.idempotentReplay).length, 1);
      bills.push(pair[0].invoice);
    }
    const race = await Promise.allSettled([sell(0), sell(1)]);
    assert.equal(race.filter(r => r.status === 'fulfilled').length, 1);
    const conflict = race.find(r => r.status === 'rejected').reason;
    assert.equal(conflict.status, 409, conflict.message);
    assert.equal(conflict.code, 'INVENTORY_INSUFFICIENT_STOCK');
    bills.push(race.find(r => r.status === 'fulfilled').value.invoice);
    assert.equal((await InventoryLot.findById(lot._id)).remainingQty, 0);
    const bill = bills[0];
    const { creditNote } = await post(1, 'returns', { invoiceId: bill._id, packagingIntact: false,
      coldChainMaintained: true, lines: [{ invoiceItemId: bill.items[0]._id, dispenseMode: 'PACK',
        returnQty: 1, requestedDisposition: 'QUARANTINE' }] });
    const payout = 'credit-notes/' + creditNote._id + '/payout';
    const refundKey = randomUUID();
    for (const i of [0, 1]) await post(i, payout, { shiftId, refundMethod: 'CASH' }, refundKey);
    const { shift } = await post(1, 'shifts/' + shiftId + '/close', { countedCashPaise: 210000 });
    assert.equal(shift.variancePaise, 0);
    assert.equal(shift.expectedCashPaise, 210000);
    assert.equal(shift.counterBillCount, packs);
    const writes = await redis.get(`acustock:rl:write:user:${pharmacist._id}`);
    assert.equal(Number(writes), 29, "Both replicas must share one write counter");
    const invoices = await mongoose.connection.db.collection('invoices').find({ tenantId }).toArray();
    assert.equal(invoices.length, packs);
    assert.equal(new Set(invoices.map(x => x.invoiceNumber)).size, packs);
    assert.deepEqual(invoices.map(x => String(x._id)).sort(), bills.map(x => x._id).sort());
    const after = await InventoryLot.findById(lot._id);
    assert.equal(after.remainingQty, 0);
    assert.equal(after.quarantinedQty, 10);
    const ledger = await mongoose.model('StockLedger').find({ tenantId, 'lotAllocations.lotId': lot._id });
    assert.equal(ledger.length, packs + 2);
    assert.equal(ledger.filter(x => x.type === 'OUT' && x.quantity === 10).length, packs);
    assert.equal(ledger.filter(x => x.type === 'ADJUSTMENT_IN' && x.quantity === 10).length, 1);
    assert.equal(ledger.filter(x => x.type === 'IN' && x.quantity === 120).length, 1);
    console.log('PASS', { ports, invoices: invoices.length, replays: 11, lastPackConflicts: 1,
      remaining: after.remainingQty, quarantined: after.quarantinedQty, ledger: ledger.length,
      expectedCashPaise: shift.expectedCashPaise, variancePaise: shift.variancePaise });
  } finally {
    await Promise.all(children.map(child => new Promise(resolve => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      child.once('exit', resolve);
      child.kill('SIGTERM');
    })));
    const owner = await redis.get('acustock:leader:crons').catch(() => undefined);
    redis.disconnect();
    if (mongoose.connection.name === dbName) await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
    assert(!owner?.startsWith(dbName), "Leader lease survived shutdown");
  }
}
run().catch(err => { console.error(err); process.exitCode = 1; });
