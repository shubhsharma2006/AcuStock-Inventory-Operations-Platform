'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const mongoose = require('mongoose');
const { diagnostics, handleError, Failure } = require('../src/core/monitoring/diagnostics');
const ops = require('../src/routes/ops');
const metrics = require('../src/services/metrics.service');

test('support reference resolves a safe error and incident across authenticated roles', {
  skip: !process.env.PHARMACY_LIVE_MONGO_URI,
}, async t => {
  const dbName = 'acustock_diagnostics_' + new mongoose.Types.ObjectId();
  await mongoose.connect(process.env.PHARMACY_LIVE_MONGO_URI, { dbName, monitorCommands: true });
  t.after(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });
  await Failure.init();
  require('../src/core/monitoring/database').observe(mongoose.connection.getClient());
  const app = express();
  app.use(diagnostics, express.json());
  app.post('/api/pharmacy/counter-bills', async (req, res, next) => {
    await Failure.exists({ requestId: req.requestId });
    next(new Error('SyntheticPatient secret-password RX-345'));
  });
  const actor = new mongoose.Types.ObjectId();
  app.use('/api/ops', (req, res, next) => {
    req.user = { _id: actor, role: 'SUPER_ADMIN', isSuperAdmin: req.get('test-role') === 'platform' };
    next();
  }, ops);
  app.use(handleError);
  const server = app.listen(0, '127.0.0.1');
  await require('node:events').once(server, 'listening');
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.address().port + '/api';
  const sale = await fetch(base + '/pharmacy/counter-bills?token=secret-password', {
    method: 'POST', headers: { 'x-error-format': 'v2', 'x-request-id': 'untrusted', 'content-type': 'application/json' },
    body: JSON.stringify({ patientName: 'SyntheticPatient', password: 'secret-password' }),
  });
  const { error } = await sale.json();
  assert.equal(sale.status, 500);
  assert.equal(error.requestId, sale.headers.get('x-request-id'));
  assert.notEqual(error.requestId, 'untrusted');
  const url = base + '/ops/errors?requestId=' + error.requestId;
  assert.equal((await fetch(url)).status, 403);
  const headers = { 'test-role': 'platform', 'content-type': 'application/json' };
  let groups = [];
  for (let i = 0; i < 20 && !groups.length; i++) {
    groups = (await (await fetch(url, { headers })).json()).groups;
    if (!groups.length) await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(groups.length, 1);
  const { latest, _id } = groups[0];
  assert.equal(latest.module, 'pharmacy');
  assert.equal(latest.spans[0].operation, 'find');
  assert.match(latest.frames[0], /diagnostics.test.js:\d+:\d+/);
  assert.doesNotMatch(JSON.stringify([groups, error]), /SyntheticPatient|secret-password|RX-345/);
  const update = await fetch(base + '/ops/errors/' + _id, { method: 'PATCH', headers,
    body: JSON.stringify({ status: 'investigating', severity: 'high', assignee: 'ops', note: 'Reproduced locally' }) });
  assert.equal(update.status, 200);
  const detail = await (await fetch(base + '/ops/errors/' + _id, { headers })).json();
  assert.equal(detail.incident.history[0].actor, String(actor));
  assert.equal(detail.events[0].requestId, error.requestId);
  const { SaleEvent, ShiftSales, enqueueSale, processSale } = require('../src/core/events/sales');
  await Promise.all([SaleEvent.init(), ShiftSales.init()]);
  const saleData = { tenantId: actor, invoiceId: new mongoose.Types.ObjectId(), shiftId: actor, amountPaise: 1200 };
  await assert.rejects(mongoose.connection.transaction(async session => {
    await enqueueSale(saleData, session);
    throw new Error('synthetic abort');
  }), /synthetic abort/);
  assert.equal(await SaleEvent.countDocuments({ invoiceId: saleData.invoiceId }), 0);
  await mongoose.connection.transaction(session => enqueueSale(saleData, session));
  const fault = t.mock.method(ShiftSales, 'updateOne', async () => { throw new Error('projection unavailable'); });
  try {
    await processSale({ invoiceId: saleData.invoiceId });
  } finally { fault.mock.restore(); }
  const queued = await SaleEvent.findOne({ invoiceId: saleData.invoiceId });
  assert.equal(queued.state, 'pending');
  assert.equal(queued.attempts, 1);
  assert.equal(queued.completedAt, undefined);
  await SaleEvent.updateOne({ _id: queued._id }, { $set: { due: new Date(0) } });
  await processSale({ invoiceId: saleData.invoiceId });
  assert.equal((await ShiftSales.findOne({ tenantId: actor })).grossPaise, 1200);
  const { resolveEffectiveModuleAccess, resolveAllModulesForUser } = require('../src/middleware/requireModuleAccess');
  const policy = { enabledModules: ['counter-billing'] };
  const identity = { tenantId: actor, userId: actor };
  await require('../src/models/permission').collection.insertOne({
    tenantId: actor, role: 'USER', moduleAccess: { 'counter-billing': 'HIDDEN' }, disableExport: true,
  });
  await require('../src/models/UserPermission').collection.insertOne({
    ...identity, moduleOverrides: { 'counter-billing': { access: 'FULL_ACCESS' } }, disableExport: false,
  });
  const access = await resolveEffectiveModuleAccess(actor, actor, 'USER', 'counter-billing', policy);
  assert.equal(access.access, 'HIDDEN');
  assert.equal(access.disableExport, true);
  assert.equal((await resolveAllModulesForUser(actor, actor, 'USER', policy)).modules['counter-billing'], access.access);
  const failed = await SaleEvent.create({ tenantId: actor, invoiceId: actor, shiftId: actor, amountPaise: 500, state: 'failed' });
  const retry = base + '/ops/jobs/' + failed.id + '/retry';
  assert.equal((await fetch(retry, { method: 'POST' })).status, 403);
  assert.equal((await fetch(retry, { method: 'POST', headers })).status, 200);
  assert.equal((await fetch(retry, { method: 'POST', headers })).status, 409);
  assert.equal(String((await SaleEvent.findById(failed.id)).retries[0].by), String(actor));
  assert.match(metrics.getPrometheusMetrics(), /duration_ms_bucket.*le="\+Inf"/);
});
