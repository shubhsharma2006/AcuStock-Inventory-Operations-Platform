'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { computeRequestHash } = require('../src/middleware/idempotency');
const IdempotencyRecord = require('../src/models/IdempotencyRecord');

const Tenant = require('../src/models/Tenant');
const User = require('../src/models/User');
const Company = require('../src/models/Company');
const Warehouse = require('../src/models/Warehouse');
const Item = require('../src/models/Item');
const InventoryLot = require('../src/models/InventoryLot');
const TradePriceRule = require('../src/models/TradePriceRule');
const CashShift = require('../src/models/CashShift');
const { buildTenantEntitlements } = require('../src/config/businessProfiles');
const { executeCounterCheckout } = require('../src/services/checkoutService');
const { executeCounterReturn } = require('../src/services/returnService');
const { commitSupplierInvoiceImport } = require('../src/services/pharmacyImportService');
const { openCashShift, closeCashShift, completeCreditNoteRefundPayout } = require('../src/services/cashShiftService');
const {
  createTradeOrderDraft,
  confirmTradeOrder,
  pickTradeOrderBatches,
  dispatchTradeOrder,
  cancelTradeOrder,
} = require('../src/services/wholesaleService');
const { shipLotTransferItem, receiveLotTransferItem } = require('../src/services/lotBucketService');

const { getExpiryRiskReport } = require('../src/services/pharmacyReportsService');

const uri = process.env.PHARMACY_LIVE_MONGO_URI;

test(
  'AcuStock Pharmacy Live MongoDB rs0 Transaction Suite (Phases 1, 2 & 3 End-to-End)',
  { skip: uri ? false : 'Set PHARMACY_LIVE_MONGO_URI to a MongoDB rs0 replica set' },
  async (t) => {
    const dbName = `acustock_pharma_live_${Date.now()}`;
    await mongoose.connect(uri, { dbName, serverSelectionTimeoutMS: 5000 });
    t.after(async () => {
      try {
        await mongoose.connection.db.dropDatabase();
      } finally {
        await mongoose.disconnect();
      }
    });

    await Promise.all([
      IdempotencyRecord.init(),
      Tenant.init(),
      User.init(),
      Company.init(),
      Warehouse.init(),
      Item.init(),
      InventoryLot.init(),
      TradePriceRule.init(),
      CashShift.init(),
    ]);

    await t.test('legacy lot index migrates twice without losing existing data', async () => {
      const { migrateWarehouseLotIndex } = require('../src/migrations/warehouseLotIndex');
      const collection = mongoose.connection.db.collection('legacy_lots');
      const original = { tenantId:new mongoose.Types.ObjectId(),lotNumber:'OLD',warehouseId:new mongoose.Types.ObjectId() };
      await collection.createIndex({tenantId:1,lotNumber:1},{unique:true});
      await collection.insertOne({...original});
      const second = {...original,warehouseId:new mongoose.Types.ObjectId()};
      await assert.rejects(collection.insertOne({...second}),{code:11000});
      await migrateWarehouseLotIndex(collection);
      await migrateWarehouseLotIndex(collection);
      await collection.insertOne({...second});
      await assert.rejects(collection.insertOne({...second}),{code:11000});
      assert.equal(await collection.countDocuments({}),2);
      assert.ok((await collection.indexes()).some(index=>index.name==='tenantId_1_lotNumber_1' && !index.unique));
    });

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
      password: 'TestPassword!123',
      role: 'MANAGER',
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

    const branchWh = await Warehouse.create({
      name: 'City Retail Branch',
      code: 'BRANCH1',
      type: 'BRANCH',
      tenantId: tenant._id,
      createdBy: pharmacist._id,
    });

    await t.test('counter opens only at an active location available to the cashier', async () => {
      const pharmacy = require('../src/routes/pharmacy');
      const handler = path => pharmacy.stack.find(layer => layer.route?.path === path).route.stack.at(-1).handle;
      const user = { _id: pharmacist._id, assignedWarehouseId: branchWh._id };
      const req = { user, tenantId: tenant._id, body: { counterCode: 'ASSIGNED', openingFloatPaise: 0 } };
      const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { return body; } };
      const open = handler('/shifts/open');
      const choices = await handler('/shifts/locations')(req, res);
      assert.deepEqual(choices.locations.map(location => String(location._id)), [String(branchWh._id)]);
      await open({ ...req, body: { ...req.body, warehouseId: centralWh._id } }, res);
      assert.equal(res.statusCode, 403);
      const { shift } = await open(req, res);
      assert.equal(res.statusCode, 201);
      assert.equal(String(shift.warehouseId), String(branchWh._id));
      user.assignedWarehouses = [branchWh._id, centralWh._id];
      await open(req, res);
      assert.equal(res.statusCode, 400);
      await closeCashShift({ tenantId: tenant._id, shiftId: shift._id, userId: pharmacist._id, countedCashPaise: 0 });
    });

    await t.test('authenticated location lookup enforces stored assignments and tenant membership', async subtest => {
      const express = require('express');
      const jwt = require('jsonwebtoken');
      const originalSecret = process.env.JWT_SECRET;
      process.env.JWT_SECRET = require('crypto').randomBytes(32).toString('hex');
      subtest.after(async () => {
        if (originalSecret === undefined) delete process.env.JWT_SECRET;
        else process.env.JWT_SECRET = originalSecret;
        await User.updateOne({ _id: pharmacist._id, tenantId: tenant._id }, { $set: { assignedWarehouses: [] } });
      });
      await User.updateOne({ _id: pharmacist._id, tenantId: tenant._id }, { $set: { assignedWarehouses: [branchWh._id] } });
      const app = express();
      app.use(express.json());
      const { requireAuth } = require('../src/middleware/auth');
      app.use(require('cookie-parser')());
      app.use('/api/auth', require('../src/routes/auth'));
      app.use('/api/pharmacy', requireAuth, require('../src/routes/pharmacy'));
      app.use('/api/permissions', requireAuth, require('../src/routes/permissions'));
      for (const name of ['crm','adjustments','stock-transfers']) app.use('/api/' + name, requireAuth, require('../src/routes/' + name));
      app.use('/api/superadmin/governance', requireAuth, require('../src/routes/governance'));
      const server = app.listen(0, '127.0.0.1');
      await require('node:events').once(server, 'listening');
      subtest.after(() => server.close());
      const base = 'http://127.0.0.1:' + server.address().port + '/api/pharmacy/shifts';
      const headersFor = tenantId => ({
        authorization: 'Bearer ' + jwt.sign({ _id: pharmacist._id, tenantId }, process.env.JWT_SECRET, { expiresIn: '1m' }),
        'content-type': 'application/json',
      });
      const headers = headersFor(tenant._id);
      const locations = await fetch(base + '/locations', { headers });
      const result = await locations.json();
      assert.equal(locations.status, 200, JSON.stringify(result));
      assert.deepEqual(result.locations.map(location => location._id), [String(branchWh._id)]);
      const invalid = await fetch(base + '/open', { method: 'POST', headers,
        body: JSON.stringify({ counterCode: 'RESTRICTED', openingFloatPaise: 0, warehouseId: centralWh._id }) });
      assert.equal(invalid.status, 403);
      const foreign = await fetch(base + '/locations', { headers: headersFor(new mongoose.Types.ObjectId()) });
      assert.equal(foreign.status, 401);
      const Permission = require('../src/models/permission');
      const root = base.slice(0, -'/shifts'.length);
      const api = root.slice(0, -'/pharmacy'.length);
      const governance = api + '/superadmin/governance';
      const admin = await User.create({
        name: 'Governance Test', email: 'governance@example.test', password: 'TestPassword!123',
        tenantId: tenant._id, role: 'SUPER_ADMIN', isSuperAdmin: true,
      });
      const adminHeaders = { ...headers, authorization: 'Bearer ' + jwt.sign({
        _id: admin._id, tenantId: tenant._id,
      }, process.env.JWT_SECRET, { expiresIn: '1m' }) };
      const access = async () => {
        const response = await fetch(api + '/permissions/my-modules', { headers });
        assert.equal(response.status, 200);
        return (await response.json()).actions;
      };
      assert.equal((await access())['pos.sale.create'], true);
      const deniedPosActions = ['pos.sale.create', 'pos.refund.approve', 'pos.shift.open'];
      const change = (auth, actions) => fetch(governance + '/role-policy', {
        method: 'PATCH', headers: auth, body: JSON.stringify({ role: 'MANAGER', deniedPosActions: actions }),
      });
      assert.equal((await change(headers, deniedPosActions)).status, 403);
      assert.equal((await change(adminHeaders, ['unknown'])).status, 400);
      const saved = await change(adminHeaders, deniedPosActions);
      const data = await saved.json();
      assert.equal(saved.status, 200, JSON.stringify(data));
      const policy = data.rolePolicy;
      subtest.after(() => Permission.deleteOne({ tenantId: tenant._id, _id: policy._id }));
      const matrix = await (await fetch(governance + '/matrix', { headers: adminHeaders })).json();
      assert.deepEqual(matrix.roles.MANAGER.deniedPosActions, deniedPosActions);
      assert.equal((await access())['pos.sale.create'], false);
      assert.equal(await mongoose.model('AuditLog').countDocuments({
        tenantId: tenant._id, entityId: policy._id, action: 'PERMISSION_UPDATED', performedBy: admin._id,
      }), 1);
      for (const path of ['/counter-bills', '/returns', '/credit-notes/' + new mongoose.Types.ObjectId() + '/payout', '/shifts/open']) {
        const denied = await fetch(root + path, { method: 'POST', headers,
          body: JSON.stringify({ completeRefundNow: true, warehouseId: branchWh._id, counterCode: 'BLOCKED', openingFloatPaise: 0 }) });
        assert.equal(denied.status, 403, path);
        assert.equal((await denied.json()).code, 'RBAC_ACCESS_DENIED', path);
      }
      assert.equal(await CashShift.countDocuments({ tenantId: tenant._id, counterCode: 'BLOCKED' }), 0);
      const rollback = await fetch(governance + '/rollback/' + data.snapshotId, { method: 'POST', headers: adminHeaders });
      assert.equal(rollback.status, 200);
      assert.equal((await access())['pos.sale.create'], true);
      const reopened = await fetch(base + '/open', { method: 'POST', headers,
        body: JSON.stringify({ counterCode: 'RESTORED', warehouseId: branchWh._id, openingFloatPaise: 100 }) });
      assert.equal(reopened.status, 201);
      const { shift } = await reopened.json();
      const closed = await fetch(base + '/' + shift._id + '/close', { method: 'POST', headers,
        body: JSON.stringify({ countedCashPaise: 100 }) });
      assert.equal(closed.status, 200);
      assert.equal((await closed.json()).shift.variancePaise, 0);
      const url = api + '/permissions/custom-roles';
      const saveRole = (body,auth=adminHeaders,id='') => fetch(url+id,{method:id?'PUT':'POST',headers:auth,body:JSON.stringify(body)});
      const credentialUrl = url + '/credentials/' + pharmacist.id;
      const verify = (auth,body) => fetch(credentialUrl,{headers:auth,method:'PUT',body:JSON.stringify(body)});
      const details = {registrationNumber:'TEST-ONLY',validUntil:new Date(Date.now()+86400000)};
      assert.equal((await verify(headers,details)).status,403);
      assert.equal((await verify(adminHeaders,{...details,validUntil:'2020-01-01'})).status,400);
      assert.equal((await verify(adminHeaders,details)).status,200);
      const verified = await User.findOne({_id:pharmacist._id,tenantId:tenant._id});
      assert.equal(String(verified.pharmacyCredentials.verifiedByAdminId),admin.id);
      assert.equal((await verify(adminHeaders,{revoke:true})).status,200);
      const ledger = mongoose.model('StockLedger');
      const beforeImport = await ledger.countDocuments({tenantId:tenant._id});
      const rows = Array.from({length:100}, () => ({warehouseId:branchWh.id}));
      rows[99].warehouseId = centralWh.id;
      const denied = await fetch(root+'/import/opening-stock', {
        method:'POST', headers:{...headers,'Idempotency-Key':'mixed-warehouse-import'},
        body:JSON.stringify({warehouseId:branchWh.id,rows}),
      });
      assert.equal(denied.status,403);
      assert.equal(await ledger.countDocuments({tenantId:tenant._id}),beforeImport);
      const productId = new mongoose.Types.ObjectId();
      const adjustment = await mongoose.model('InventoryAdjustment').create({
        tenantId:tenant._id, createdBy:pharmacist._id, adjustmentNumber:'RACE-1',
        warehouseId:branchWh._id, status:'PENDING_APPROVAL',
        items:[{productId, quantityBefore:0, adjustmentQty:1, quantityAfter:1, reasonCode:'FOUND'}],
      });
      const approve = () => fetch(api+'/adjustments/'+adjustment.id+'/approve',{method:'POST',headers:adminHeaders});
      const responses = await Promise.all([approve(),approve()]);
      assert.deepEqual(responses.map(r=>r.status).sort(),[200,409]);
      assert.equal(await ledger.countDocuments({tenantId:tenant._id,productId}),1);
      assert.equal(await mongoose.model('AuditLog').countDocuments({
        tenantId:tenant._id, entityId:adjustment._id, action:'INVENTORY_ADJUSTMENT_APPROVED_AND_POSTED',
      }),1);
      const otherTenant = await Tenant.create({
        name:'Second hybrid',slug:'second-'+Date.now(),businessProfile:'PHARMACY_HYBRID',entitlements:ent,
      });
      const otherWarehouses = await Promise.all(['A','B'].map(code=>Warehouse.create({
        name:'Second '+code, code, type:'BRANCH', tenantId:otherTenant._id,createdBy:pharmacist._id,
      })));
      await subtest.test('workspace role and branches survive rotation and respect revocation', async () => {
        const Membership = require('../src/models/UserTenantMembership');
        const membership = await Membership.create({userId:pharmacist._id,tenantId:otherTenant._id,
          role:'USER',assignedWarehouses:[otherWarehouses[0]._id]});
        const switched = await fetch(api+'/auth/switch-workspace',{method:'POST',headers,
          body:JSON.stringify({tenantId:otherTenant.id})});
        assert.equal(switched.status,200);
        const token = (await switched.json()).accessToken;
        const current = async access => fetch(api+'/auth/me',{headers:{authorization:'Bearer '+access}});
        const me = await (await current(token)).json();
        assert.equal(me.tenantId,otherTenant.id);
        assert.equal(me.role,'USER');
        const cookie = switched.headers.getSetCookie().find(value=>value.startsWith('refreshToken=')).split(';')[0];
        const refresh = () => fetch(api+'/auth/refresh',{method:'POST',headers:{cookie}});
        const rotated = await refresh();
        assert.equal(rotated.status,200);
        const access = (await rotated.json()).token;
        const locations = await fetch(base+'/locations',{headers:{authorization:'Bearer '+access}});
        assert.deepEqual((await locations.json()).locations.map(row=>row._id),[otherWarehouses[0].id]);
        await Membership.updateOne({_id:membership._id},{$set:{role:'MANAGER'}});
        assert.equal((await (await current(access)).json()).role,'MANAGER');
        await Membership.updateOne({_id:membership._id},{$set:{isActive:false}});
        assert.equal((await current(access)).status,401);
        assert.equal((await refresh()).status,401);
      });
      const customers = [];
      for (const site of [branchWh,centralWh,...otherWarehouses]) {
        customers.push(await Company.create({
          name:'Customer '+site.code,type:'CUSTOMER',email:site.id+'@example.test',phone:'+919800000001',
          industry:'Healthcare',address:{street:'Test',city:'Pune',state:'MH',zipCode:'411001'},
          warehouseId:site._id,tenantId:site.tenantId,createdBy:pharmacist._id,
        }));
      }
      const exportUrl = api+'/crm/customers/export';
      const queue = async () => {
        const response = await fetch(exportUrl,{method:'POST',headers});
        assert.equal(response.status,202);
        return (await response.json()).jobId;
      };
      const {processExport,ExportJob} = require('../src/services/customerExport');
      const jobId = await queue();
      await processExport();
      for (const url of [exportUrl,exportUrl+'?jobId='+jobId]) {
        const result = await (await fetch(url,{headers})).json();
        assert.deepEqual(result.customers,[{_id:customers[0].id,name:customers[0].name,
          email:customers[0].email,phone:customers[0].phone}]);
      }
      const history = api+'/crm/companies/'+customers[0].id;
      const read = () => fetch(history+'/customer-360?purpose=customer_service',{headers});
      assert.equal((await read()).status,403);
      for (const granted of [true,false]) {
        const consent = await fetch(history+'/history-consent',{method:'PUT',headers,
          body:JSON.stringify({purpose:'customer_service',granted})});
        assert.equal(consent.status,204);
        assert.equal((await read()).status,granted ? 200 : 403);
      }
      const pending = await queue();
      const staff = {name:'Till only',members:[pharmacist.id],actions:['pos.sale.create']};
      assert.equal((await saveRole(staff,headers)).status,403);
      assert.equal((await saveRole({...staff,members:[new mongoose.Types.ObjectId()]})).status,400);
      const created = await saveRole(staff);
      const savedRole = await created.json();
      assert.equal(created.status,200,JSON.stringify(savedRole));
      await processExport();
      assert.equal((await ExportJob.findById(pending)).state,'denied');
      assert.equal((await access())['inventory.transfer.dispatch'],false);
      assert.equal((await saveRole({...staff,name:'Second role'})).status,409);
      for (const [path,method] of [['/crm/customers/export','GET'],['/crm/deals','GET'],['/adjustments','POST'],
        ['/stock-transfers/'+policy._id+'/ship','PUT'],['/pharmacy/batches/'+policy._id+'/recall','POST'],
        ['/pharmacy/receive-batch','POST'],['/pharmacy/schedule-h1-register','GET']]) {
        const resp = await fetch(api+path,{method,headers});
        assert.equal(resp.status,403,path);
      }
      const edited = {...staff,version:savedRole.role.__v,actions:['crm.customer.read','crm.quotation.read']};
      assert.equal((await saveRole(edited,adminHeaders,'/'+savedRole.role._id)).status,200);
      assert.equal((await saveRole(edited,adminHeaders,'/'+savedRole.role._id)).status,409);
      assert.equal((await fetch(api+'/crm/customers/export',{headers})).status,403);
      assert.equal((await fetch(api+'/crm/deals/'+policy._id+'/generate-quote',{headers,method:'POST'})).status,403);
      assert.equal((await fetch(api+'/crm/companies/'+policy._id+'/credit-override',{headers,method:'POST'})).status,403);
      await mongoose.model('CustomRole').deleteOne({tenantId:tenant._id,_id:savedRole.role._id});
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

    const buyer = await Company.create({
      name: 'City Hospital Pharmacy',
      type: 'BUYER',
      industry: 'Healthcare',
      email: 'city-hospital@example.com',
      phone: '+919800000002',
      address: {
        street: '10 Hospital Road',
        city: 'Mumbai',
        state: 'Maharashtra',
        zipCode: '400002',
      },
      priceTier: 'HOSPITAL',
      creditLimit: 50000,
      creditDays: 30,
      outstandingBalance: 0,
      complianceProfile: {
        drugLicenseNo: 'DL-HOSP-888',
        drugLicenseExpiry: new Date(Date.now() + 180 * 86400000),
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

    // 1. Phase 2B Supplier Invoice Import with Free Bonus + Multi-Warehouse Lot Index
    const imp = await commitSupplierInvoiceImport({
      tenantId: tenant._id,
      userId: pharmacist._id,
      userRole: 'MANAGER',
      payload: {
        supplierId: supplier._id,
        vendorInvoiceNumber: 'SUP-LIVE-101',
        warehouseId: centralWh._id,
        fileName: 'supplier.csv',
        rows: [
          {
            externalSku: 'AMOX500',
            productId: item._id,
            batchNumber: 'LIVE-B1',
            expiryDate: new Date(Date.now() + 180 * 86400000),
            paidPacks: 12,
            freeBonusPacks: 2,
            physicalPacksReceived: 14,
            unitsPerPack: 10,
            packsPerBox: 10,
            rateExGstPaisePerPack: 8000,
            mrpPaise: 10000,
            gstRatePercent: 12,
          },
        ],
      },
    });
    assert.equal(imp.lotIds.length, 1);

    const centralLot = await InventoryLot.findById(imp.lotIds[0]);
    assert.equal(centralLot.remainingQty, 140); // 14 packs * 10 units

    // Duplicate supplier invoice rejected cleanly by unique index / service
    await assert.rejects(
      () =>
        commitSupplierInvoiceImport({
          tenantId: tenant._id,
          userId: pharmacist._id,
          userRole: 'MANAGER',
          payload: {
            supplierId: supplier._id,
            vendorInvoiceNumber: 'sup-live-101',
            warehouseId: centralWh._id,
            rows: [
              {
                productId: item._id,
                batchNumber: 'LIVE-B2',
                expiryDate: new Date(Date.now() + 180 * 86400000),
                paidPacks: 5,
                freeBonusPacks: 0,
                physicalPacksReceived: 5,
                unitsPerPack: 10,
                rateExGstPaisePerPack: 8000,
                mrpPaise: 10000,
                gstRatePercent: 12,
              },
            ],
          },
        }),
      (err) => err.statusCode === 409 && err.code === 'DUPLICATE_SUPPLIER_INVOICE'
    );

    // 2. Phase 3 Branch Transfer: Ship 4 packs from Central -> Receive at Branch (same lotNumber in 2 warehouses!)
    const trfLine = {
      product: item._id,
      lotId: centralLot._id,
      quantity: 40,
      packBreakdown: { sealedBoxes: 0, sealedPacks: 4, looseUnits: 0 },
    };
    const shipSession = await mongoose.startSession();
    await shipSession.withTransaction(async () => {
      await shipLotTransferItem({
        tenantId: tenant._id,
        fromWarehouse: centralWh._id,
        item: trfLine,
        session: shipSession,
      });
      await receiveLotTransferItem({
        tenantId: tenant._id,
        toWarehouse: branchWh._id,
        item: trfLine,
        receivedQty: 40,
        session: shipSession,
      });
    });
    await shipSession.endSession();

    await t.test('receipt rejects in-transit restrictions and conflicting destination metadata', async () => {
      const location = {tenantId:tenant._id,warehouseId:branchWh._id,lotNumber:trfLine.lotNumber};
      const destination = await InventoryLot.findOne(location);
      const receive = () => mongoose.connection.transaction(session => receiveLotTransferItem({
        tenantId:tenant._id,toWarehouse:branchWh._id,item:trfLine,receivedQty:10,session,
      }));
      for (const [lot, changes] of [
        [centralLot, {status:'RECALLED'}], [centralLot,{expiryDate:new Date(0)}],
        [centralLot, {unitsPerPack:5}], [destination,{status:'BLOCKED'}],
        [destination,{status:'RECALLED'}], [destination,{expiryDate:new Date(0)}],
        [destination,{expiryDate:new Date(Date.now()+86400000)}],
        [destination,{productId:new mongoose.Types.ObjectId()}], [destination,{packsPerBox:2}],
      ]) {
        const filter = {_id:lot._id,tenantId:tenant._id};
        const original = await InventoryLot.findOne(filter).lean();
        await InventoryLot.updateOne(filter,{$set:changes});
        await assert.rejects(receive(),{statusCode:409});
        const field = Object.keys(changes)[0];
        await InventoryLot.updateOne(filter,{$set:{[field]:original[field]}});
        assert.equal((await InventoryLot.findOne(location)).remainingQty,40);
      }
    });

    const updatedCentral = await InventoryLot.findById(centralLot._id);
    const branchLot = await InventoryLot.findOne({
      tenantId: tenant._id,
      warehouseId: branchWh._id,
      lotNumber: 'LIVE-B1',
    });
    assert.equal(updatedCentral.remainingQty, 100);
    assert.ok(branchLot, 'Destination branch lot created with same batch number across warehouses');
    assert.equal(branchLot.remainingQty, 40);
    assert.equal(branchLot.sealedPacks, 4);

    await t.test('drawer ownership, branch reassignment and independent variance review', async () => {
      const { recordShiftCashMovement, approveShiftVariance } = require('../src/services/cashShiftService');
      const scope = { tenantId: tenant._id, userId: pharmacist._id };
      const peer = new mongoose.Types.ObjectId();
      const drawer = await openCashShift({ ...scope, warehouseId: branchWh._id, counterCode: 'RBAC', openingFloatPaise: 0 });
      const fields = { ...scope, shiftId: drawer._id, type: 'DEPOSIT', amountPaise: 1500, countedCashPaise: 1400 };
      for (const operation of [recordShiftCashMovement, closeCashShift]) {
        await assert.rejects(operation({ ...fields, userId: peer }), { statusCode: 404 });
        await assert.rejects(operation({ ...fields, assignedWarehouseIds: [centralWh._id] }), { statusCode: 404 });
      }
      await recordShiftCashMovement(fields);
      const closed = await closeCashShift(fields);
      assert.equal(closed.shift.variancePaise, -100);
      await assert.rejects(approveShiftVariance({ ...fields, adminUserId: pharmacist._id }), { statusCode: 409 });
      await assert.rejects(approveShiftVariance({ ...fields, adminUserId: peer, assignedWarehouseIds: [centralWh._id] }), { statusCode: 409 });
      const review = () => approveShiftVariance({ ...fields, adminUserId: peer, assignedWarehouseIds: [branchWh._id] });
      const results = await Promise.allSettled([review(), review()]);
      assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
    });

    // 3. Phase 2D CashShift + Phase 1/2A Counter Billing + Phase 2C Return
    const shift = await openCashShift({
      tenantId: tenant._id,
      userId: pharmacist._id,
      warehouseId: branchWh._id,
      counterCode: 'LIVE-POS-1',
      openingFloatPaise: 75050,
    });
    assert.equal(shift.status, 'OPEN');

    const otherShift = await openCashShift({
      tenantId: tenant._id, userId: pharmacist._id, counterCode: 'LIVE-POS-2', openingFloatPaise: 12500,
    });
    const probe = (userId, shiftId, lotId = branchLot._id) => executeCounterCheckout({
      tenantId: tenant._id, userId, userRole: 'MANAGER',
      payload: { shiftId, lines: [{ productId: item._id, lotId, dispenseMode: 'PACK', quantity: 1 }] },
    });
    await assert.rejects(probe(pharmacist._id, null), { statusCode: 400 });
    await assert.rejects(probe(new mongoose.Types.ObjectId(), shift._id), { statusCode: 409 });

    await assert.rejects(probe(pharmacist._id, shift._id, centralLot._id), { statusCode: 409 });
    // Existing stock retains its received pack size when the catalogue changes.
    await Item.updateOne({ _id: item._id, tenantId: tenant._id }, { $set: { 'verticalData.unitsPerPack': 24 } });
    await InventoryLot.updateOne({ _id: centralLot._id, tenantId: tenant._id }, {
      $set: { expiryDate: new Date(Date.now() + 86400000) },
    });
    await Item.updateOne({_id:item._id,tenantId:tenant._id},{$set:{'verticalData.scheduleClass':'H1'}});
    const previous = process.env.PHARMACY_DISPENSING_APPROVED;
    t.after(() => {
      if (previous === undefined) delete process.env.PHARMACY_DISPENSING_APPROVED;
      else process.env.PHARMACY_DISPENSING_APPROVED = previous;
    });
    const meta = {patientName:'Test',doctorName:'Test doctor',prescriptionRef:'TEST123',verified:true};
    const check = (grant,customerMeta) => executeCounterCheckout({tenantId:tenant._id,userId:pharmacist._id,
      userRole:'MANAGER',mayVerifyPrescription:grant,payload:{shiftId:shift._id,customerMeta,
      lines:[{productId:item._id,quantity:1,dispenseMode:'PACK'}]}});
    process.env.PHARMACY_DISPENSING_APPROVED = 'false';
    await assert.rejects(check(true,meta),{statusCode:403});
    process.env.PHARMACY_DISPENSING_APPROVED = 'true';
    await assert.rejects(check(false,meta),{statusCode:403});
    await assert.rejects(check(true,{}),{statusCode:400});
    await assert.rejects(check(true,meta),{statusCode:403});
    await User.updateOne({_id:pharmacist._id,tenantId:tenant._id},{$set:{pharmacyCredentials:{
      registrationNumber:'TEST',isLicensedPharmacist:true,verifiedByAdminId:new mongoose.Types.ObjectId(),
      verifiedByAdminAt:new Date(),licenseValidUntil:new Date(Date.now()+86400000)}}});
    assert.equal((await InventoryLot.findById(branchLot._id)).remainingQty,40);
    const posInvoice = await executeCounterCheckout({
      mayVerifyPrescription:true,
      tenantId: tenant._id,
      userId: pharmacist._id,
      userRole: 'MANAGER',
      payload: {
        shiftId: shift._id,
        paymentBreakdown: [
          { method: 'CASH', amountPaise: 10000 },
          { method: 'UPI', amountPaise: 8000 },
        ],
        customerMeta: meta,
        lines: [
          {
            productId: item._id,
            dispenseMode: 'PACK',
            quantity: 2,
          },
        ],
      },
    });
    assert.equal(String(posInvoice.prescriptionVerification.verifiedBy),pharmacist.id);
    assert.equal(posInvoice.h1EntriesCount,1);
    await Item.updateOne({_id:item._id,tenantId:tenant._id},{$set:{'verticalData.scheduleClass':'OTC'}});
    assert.equal(posInvoice.invoiceNumber, 'CB-00000001');
    assert.equal(posInvoice.saleChannel, 'COUNTER');
    assert.equal(String(posInvoice.items[0].lotId), String(branchLot._id));
    assert.equal(posInvoice.items[0].baseUnitsDeducted, 20);
    const saleMovement = await mongoose.model('StockLedger').findOne({
      tenantId: tenant._id, type: 'OUT', 'lotAllocations.lotId': branchLot._id,
    });
    assert.equal(saleMovement.quantity, 20);
    assert.equal(saleMovement.lotAllocations[0].quantity, 20);

    assert.equal(posInvoice.totalsPaise.grandTotalPaise, 18000);
    assert.equal(String(posInvoice.shiftId), String(shift._id));
    assert.equal((await InventoryLot.findById(branchLot._id)).remainingQty, 20);

    const { creditNote } = await executeCounterReturn({
      tenantId: tenant._id,
      user: pharmacist,
      userRole: 'MANAGER',
      payload: {
        invoiceId: posInvoice._id,
        packagingIntact: false,
        reason: 'DEFECTIVE_PRODUCT',
        lines: [
          {
            invoiceItemId: posInvoice.items[0]._id,
            dispenseMode: 'LOOSE',
            requestedDisposition: 'QUARANTINE',
            returnQty: 5,
          },
        ],
      },
    });
    assert.equal(creditNote.totalsPaise.grandTotalPaise, 4500);
    const afterReturn = await InventoryLot.findById(branchLot._id);
    assert.equal(afterReturn.remainingQty, 20);
    assert.equal(afterReturn.quarantinedQty, 5);
    assert.equal(afterReturn.physicalOnHandQty, 25);
    const payout = { tenantId: tenant._id, creditNoteId: creditNote._id, userId: pharmacist._id, refundMethod: 'UPI' };
    await assert.rejects(completeCreditNoteRefundPayout({ ...payout, assignedWarehouseIds: [centralWh._id] }), { statusCode: 404 });
    const { getDailyReconciliationReport } = require('../src/services/pharmacyReportsService');
    for (const wh of [centralWh, branchWh]) {
      const report = await getDailyReconciliationReport({ tenantId: tenant._id, assignedWarehouseIds: [wh._id] });
      assert.equal(report.pendingCreditNotePayouts.count, wh === branchWh ? 1 : 0);
      assert.equal(report.supplierPayablesDue, null);
      assert.equal(report.dayCollectionsPaise.CASH, wh === branchWh ? 10000 : 0);
    }
    await completeCreditNoteRefundPayout({
      tenantId: tenant._id, creditNoteId: creditNote._id, userId: pharmacist._id,
      shiftId: shift._id, refundMethod: 'CASH',
    });

    await assert.rejects(completeCreditNoteRefundPayout(payout), { statusCode: 409 });
    const closed = await closeCashShift({
      tenantId: tenant._id,
      shiftId: shift._id,
      userId: pharmacist._id,
      countedCashPaise: 80550,
      varianceNotes: 'End of live test',
    });
    assert.equal(closed.summary.byMethodPaise.CASH, 10000);
    assert.equal(closed.summary.byMethodPaise.UPI, 8000);
    assert.equal(closed.summary.cashRefundsPaise, 4500);
    assert.equal(closed.shift.expectedCashPaise, 80550);
    assert.equal(closed.shift.variancePaise, 0);
    assert.equal(closed.shift.status, 'CLOSED');

    await assert.rejects(probe(pharmacist._id, shift._id), { statusCode: 409 });
    const otherClose = await closeCashShift({
      tenantId: tenant._id, shiftId: otherShift._id, userId: pharmacist._id, countedCashPaise: 12500,
    });
    assert.equal(otherClose.shift.expectedCashPaise, 12500);
    assert.equal(otherClose.summary.cashRefundsPaise, 0);
    assert.equal(otherClose.shift.variancePaise, 0);
    assert.equal((await InventoryLot.findById(branchLot._id)).physicalOnHandQty, 25);

    const cardShift = await openCashShift({
      tenantId: tenant._id, userId: pharmacist._id, counterCode: 'CARD-POS', openingFloatPaise: 12500,
    });
    const cardInvoice = await executeCounterCheckout({
      tenantId: tenant._id, userId: pharmacist._id, userRole: 'MANAGER',
      payload: {
        shiftId: cardShift._id, paymentMethod: 'SPLIT',
        paymentBreakdown: [{ method: 'CASH', amountPaise: 2050 }, { method: 'CARD', amountPaise: 6950 }],
        lines: [{ productId: item._id, lotId: branchLot._id, dispenseMode: 'PACK', quantity: 1 }],
      },
    });
    assert.equal(cardInvoice.totalsPaise.grandTotalPaise, 9000);
    const cardClose = await closeCashShift({
      tenantId: tenant._id, shiftId: cardShift._id, userId: pharmacist._id, countedCashPaise: 14550,
    });
    assert.equal(cardClose.summary.byMethodPaise.CARD, 6950);
    assert.equal(cardClose.summary.byMethodPaise.CASH, 2050);
    assert.equal(cardClose.shift.variancePaise, 0);
    assert.equal((await InventoryLot.findById(branchLot._id)).remainingQty, 10);

    await Item.updateOne({ _id: item._id, tenantId: tenant._id }, { $set: { 'verticalData.unitsPerPack': 10 } });

    // 4. Phase 3 Wholesale Trade Pricing + Confirm -> Cancel -> Confirm -> Pick -> Dispatch
    await TradePriceRule.create({
      name: 'Hospital Special Pack Rate',
      scope: 'BUYER',
      buyerId: buyer._id,
      productId: item._id,
      minPacks: 2,
      rateExGstPaisePerPack: 7500,
      createdBy: pharmacist._id,
      tenantId: tenant._id,
    });

    const cancelOrder = await createTradeOrderDraft({
      tenantId: tenant._id,
      userId: pharmacist._id,
      payload: {
        companyId: buyer._id,
        warehouseId: centralWh._id,
        paymentMode: 'CREDIT',
        lines: [{ productId: item._id, dispenseMode: 'PACK', quantity: 2 }],
      },
    });
    await t.test('my trade orders use the creator and assigned warehouse', async () => {
      const list = require('../src/routes/pharmacy').stack.find(layer =>
        layer.route?.path === '/trade-orders' && layer.route.methods.get).route.stack.at(-1).handle;
      const orders = async (userId, warehouseId) => {
        const result = await list({ tenantId: tenant._id, query: { mine: 'true' }, userRole: 'USER',
          user: { _id: userId, assignedWarehouses: [warehouseId] } }, { json: body => body });
        return result.orders.map(order => String(order._id));
      };
      assert.deepEqual(await orders(pharmacist._id, centralWh._id), [String(cancelOrder._id)]);
      assert.deepEqual(await orders(pharmacist._id, branchWh._id), []);
      assert.deepEqual(await orders(new mongoose.Types.ObjectId(), centralWh._id), []);
    });
    await t.test('disconnect during a trade draft and simultaneous retry commit one order', async subtest => {
      const { idempotency, commitMutation } = require('../src/middleware/idempotency');
      const express = require('express');
      const app = express();
      app.use(express.json(),(req,res,next)=>{
        req.tenantId = tenant._id;
        req.user = pharmacist;
        next();
      });
      const entered = Promise.withResolvers();
      const release = Promise.withResolvers();
      const retried = Promise.withResolvers();
      const committed = Promise.withResolvers();
      let attempts = 0;
      app.post('/draft',idempotency({required:true}),async (req,res) => {
        try {
          const first = ++attempts === 1;
          if (!first) retried.resolve();
          const order = await commitMutation(req,async args=>{
            const draft = await createTradeOrderDraft(args);
            if (first) {
              entered.resolve();
              await release.promise;
            }
            return draft;
          },{tenantId:tenant._id,userId:pharmacist._id,payload:req.body},201,'order');
          committed.resolve(order.id);
          res.status(201).json({success:true,order});
        } catch (error) {
          if (error.statusCode !== 409) entered.reject(error);
          res.sendStatus(error.statusCode || 500);
        }
      });
      const server = app.listen(0,'127.0.0.1');
      await require('node:events').once(server,'listening');
      subtest.after(()=>server.close());
      const submit = signal => fetch('http://127.0.0.1:'+server.address().port+'/draft',{
        method:'POST',signal,headers:{'content-type':'application/json','Idempotency-Key':'trade-disconnect'},
        body:JSON.stringify({companyId:buyer.id,warehouseId:centralWh.id,paymentMode:'CREDIT',
          lines:[{productId:item.id,dispenseMode:'PACK',quantity:2}]}),
      });
      const orders = mongoose.model('SalesOrder');
      const before = await orders.countDocuments({tenantId:tenant._id});
      const controller = new AbortController();
      const initial = submit(controller.signal);
      await entered.promise;
      controller.abort();
      await assert.rejects(initial,{name:'AbortError'});
      const retry = submit();
      await retried.promise;
      release.resolve();
      const id = await committed.promise;
      assert.equal((await retry).status,409);
      const replay = await (await submit()).json();
      assert.equal(replay.idempotentReplay,true);
      assert.equal(replay.order._id,id);
      assert.equal(await orders.countDocuments({tenantId:tenant._id}),before+1);
    });

    await confirmTradeOrder({ tenantId: tenant._id, orderId: cancelOrder._id, userId: pharmacist._id });
    await cancelTradeOrder({ tenantId: tenant._id, orderId: cancelOrder._id, reason: 'Live cancel test' });

    const centralAfterCancel = await InventoryLot.findById(centralLot._id);
    assert.equal(centralAfterCancel.remainingQty, 100);
    assert.equal(centralAfterCancel.reservedQty, 0);

    const dispatchOrder = await createTradeOrderDraft({
      tenantId: tenant._id,
      userId: pharmacist._id,
      payload: {
        companyId: buyer._id,
        warehouseId: centralWh._id,
        paymentMode: 'CREDIT',
        lines: [{ productId: item._id, dispenseMode: 'PACK', quantity: 6 }],
      },
    });
    await confirmTradeOrder({ tenantId: tenant._id, orderId: dispatchOrder._id, userId: pharmacist._id });
    const reservedLot = await InventoryLot.findById(centralLot._id);
    assert.equal(reservedLot.remainingQty, 40);
    assert.equal(reservedLot.reservedQty, 60);
    assert.equal(reservedLot.physicalOnHandQty, 100);

    const sharedCounter = await openCashShift({
      tenantId: tenant._id, userId: pharmacist._id, warehouseId: centralWh._id,
      counterCode: 'SHARED-STOCK', openingFloatPaise: 10000,
    });
    const sellPacks = (quantity, cashier = pharmacist._id) => {
      const payload = {
        shiftId: sharedCounter._id, paymentMethod: 'CASH',
        lines: [{ productId: item._id, dispenseMode: 'PACK', quantity }],
      };
      return executeCounterCheckout({
        tenantId: tenant._id, userId: cashier, userRole: 'MANAGER', payload,
        checkoutRequest: {
          endpoint: 'POST:/api/pharmacy/counter-bills', key: 'shared-sale', requestHash: computeRequestHash(payload),
        },
      });
    };
    await assert.rejects(sellPacks(5), { statusCode: 409 });
    const attempts = await Promise.all([sellPacks(4), sellPacks(4)]);
    const retailInvoice = attempts.find(invoice => !invoice.idempotentReplay);
    assert.ok(retailInvoice);
    assert.equal(attempts.filter(invoice => invoice.idempotentReplay).length, 1);
    assert.equal(String(attempts[0]._id), String(attempts[1]._id));
    await assert.rejects(sellPacks(3), { statusCode: 409 });
    await assert.rejects(sellPacks(4, new mongoose.Types.ObjectId()), { statusCode: 409 });
    assert.equal(String(retailInvoice.items[0].lotId), String(centralLot._id));
    assert.equal(retailInvoice.totalsPaise.grandTotalPaise, 36000);
    const soldLot = await InventoryLot.findById(centralLot._id);
    assert.equal(soldLot.remainingQty, 0);
    assert.equal(soldLot.reservedQty, 60);
    assert.equal(soldLot.physicalOnHandQty, 60);

    await pickTradeOrderBatches({ tenantId: tenant._id, orderId: dispatchOrder._id, userId: pharmacist._id });
    const { order: finalOrder, invoice: tradeInvoice } = await dispatchTradeOrder({
      tenantId: tenant._id,
      orderId: dispatchOrder._id,
      dispatchMeta: { lrNumber: 'LR-LIVE-1', vehicleNo: 'MH02LIVE1' },
      userId: pharmacist._id,
      userRole: 'MANAGER',
    });

    assert.equal(finalOrder.status, 'dispatched');
    assert.equal(tradeInvoice.invoiceNumber, 'TINV-00000001');
    assert.equal(tradeInvoice.saleChannel, 'TRADE');
    const updatedBuyer = await Company.findById(buyer._id);
    assert.equal(tradeInvoice.totalsPaise.grandTotalPaise, 50400);
    assert.equal(updatedBuyer.outstandingBalance, 504);
    assert.equal(tradeInvoice.financialSummary.amountDue, updatedBuyer.outstandingBalance);
    const depletedLot = await InventoryLot.findById(centralLot._id);
    assert.equal(depletedLot.remainingQty, 0);
    assert.equal(depletedLot.reservedQty, 0);
    assert.equal(depletedLot.physicalOnHandQty, 0);
    const sharedClose = await closeCashShift({
      tenantId: tenant._id, shiftId: sharedCounter._id, userId: pharmacist._id, countedCashPaise: 46000,
    });
    assert.equal(sharedClose.shift.counterBillCount, 1);
    assert.equal(sharedClose.shift.expectedCashPaise, 46000);
    assert.equal(sharedClose.shift.variancePaise, 0);
    const recovered = await sellPacks(4);
    assert.equal(recovered.idempotentReplay, true);
    assert.equal(String(recovered._id), String(retailInvoice._id));
    assert.equal(await mongoose.model('Invoice').countDocuments({ tenantId: tenant._id, shiftId: sharedCounter._id }), 1);

    await t.test('one remaining branch pack can be sold or reserved exactly once', async () => {
      const scope = { tenantId: tenant._id, userId: pharmacist._id };
      const lines = [{ productId: item._id, dispenseMode: 'PACK', quantity: 1 }];
      const counter = await openCashShift({
        ...scope, warehouseId: branchWh._id, counterCode: 'LAST-PACK', openingFloatPaise: 5000,
      });
      const order = await createTradeOrderDraft({
        ...scope, payload: { warehouseId: branchWh._id, companyId: buyer._id, paymentMode: 'CREDIT', lines },
      });
      const [sale, reservation] = await Promise.allSettled([
        executeCounterCheckout({
          ...scope, userRole: 'MANAGER', payload: { shiftId: counter._id, paymentMethod: 'CASH', lines },
        }),
        confirmTradeOrder({ ...scope, orderId: order._id }),
      ]);
      const sold = sale.status === 'fulfilled';
      assert.equal(reservation.status, sold ? 'rejected' : 'fulfilled');
      const rejected = sold ? reservation : sale;
      assert.equal(rejected.reason.statusCode, 409);
      assert.match(rejected.reason.message, /insufficient/i);

      const lot = await InventoryLot.findById(branchLot._id);
      assert.equal(lot.remainingQty, 0);
      assert.equal(lot.quarantinedQty, 5);
      assert.equal(lot.reservedQty, sold ? 0 : 10);
      assert.equal(lot.physicalOnHandQty, lot.reservedQty + lot.quarantinedQty);
      const storedInvoices = await mongoose.model('Invoice').find({ tenantId: tenant._id, shiftId: counter._id });
      assert.equal(storedInvoices.length, sold ? 1 : 0);
      if (sold) assert.equal(storedInvoices[0].totalsPaise.grandTotalPaise, 9000);
      const activeReservations = await mongoose.model('StockReservation').countDocuments({
        tenantId: tenant._id, orderId: order._id, lotId: lot._id, status: 'ACTIVE',
      });
      assert.equal(activeReservations, sold ? 0 : 1);
      const countedCashPaise = sold ? 14000 : 5000;
      const { shift: closedCounter } = await closeCashShift({ ...scope, shiftId: counter._id, countedCashPaise });
      assert.equal(closedCounter.counterBillCount, storedInvoices.length);
      assert.equal(closedCounter.expectedCashPaise, countedCashPaise);
      assert.equal(closedCounter.variancePaise, 0);
    });

    await t.test('owner demo: near-expiry stock through checkout and cash close', async () => {
      const scope = { tenantId: tenant._id, userId: pharmacist._id, userRole: 'MANAGER' };
      const location = { tenantId: tenant._id, warehouseId: centralWh._id };
      const row = {
        productId: item._id, paidPacks: 3, physicalPacksReceived: 3, freeBonusPacks: 0,
        unitsPerPack: 10, packsPerBox: 10, rateExGstPaisePerPack: 8000, mrpPaise: 10000, gstRatePercent: 12,
      };
      await commitSupplierInvoiceImport({ ...scope, payload: {
        supplierId: supplier._id, warehouseId: centralWh._id, vendorInvoiceNumber: 'OWNER-DEMO',
        rows: [
          { ...row, batchNumber: 'LATER', expiryDate: new Date(Date.now() + 150 * 86400000) },
          { ...row, batchNumber: 'SOON', expiryDate: new Date(Date.now() + 20 * 86400000) },
        ],
      } });
      const before = await getExpiryRiskReport(location);
      assert.equal(before.buckets.CRITICAL.lots[0].lotNumber, 'SOON');
      assert.equal(before.buckets.CRITICAL.costAtRiskPaise, 24000);
      const drawer = await openCashShift({ ...scope, ...location, counterCode: 'DEMO', openingFloatPaise: 10000 });
      const express = require('express');
      const pharmacy = require('../src/routes/pharmacy');
      const checkout = pharmacy.stack.find(layer => layer.route?.path === '/counter-bills').route;
      const app = express();
      app.use(express.json());
      let dropFirstResponse = true;
      app.post('/api/pharmacy/counter-bills', (req, res, next) => {
        req.user = pharmacist;
        req.tenantId = tenant._id;
        req.userRole = 'MANAGER';
        if (dropFirstResponse) {
          dropFirstResponse = false;
          res.json = () => res.destroy();
        }
        next();
      }, ...checkout.stack.slice(-2).map(layer => layer.handle));
      const server = app.listen(0, '127.0.0.1');
      await require('node:events').once(server, 'listening');
      t.after(() => new Promise(resolve => server.close(resolve)));
      const submit = () => fetch(`http://127.0.0.1:${server.address().port}/api/pharmacy/counter-bills`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'owner-demo-sale' },
        body: JSON.stringify({ shiftId: drawer._id, paymentMethod: 'CASH',
          lines: [{ productId: item._id, dispenseMode: 'PACK', quantity: 1 }] }),
      });
      await assert.rejects(submit(), /fetch failed/i);
      const invoices = mongoose.model('Invoice');
      const committed = await invoices.findOne({ tenantId: tenant._id, shiftId: drawer._id }).lean();
      assert.ok(committed, 'The invoice committed before the HTTP response was lost');
      if (process.env.PHARMACY_FAILOVER_TEST === '1') {
        const admin = mongoose.connection.db.admin();
        const beforeElection = await admin.command({ hello: 1 });
        assert.equal(beforeElection.setName, 'acustock_checkout_drill');
        assert.equal(beforeElection.hosts.length, 3);
        assert.ok(beforeElection.hosts.every(host => /^127\.0\.0\.1:\d+$/.test(host)));
        assert.ok(beforeElection.isWritablePrimary);
        await admin.command({ replSetStepDown: 45, secondaryCatchUpPeriodSecs: 10 });
        const afterElection = await admin.command({ hello: 1 });
        assert.ok(afterElection.isWritablePrimary);
        assert.notEqual(afterElection.me, beforeElection.me);
        t.diagnostic(`Checkout recovery verified across election from ${beforeElection.me} to ${afterElection.me}`);
      }
      const retry = await submit();
      assert.equal(retry.status, 201);
      const { invoice: bill, idempotentReplay } = await retry.json();
      assert.equal(idempotentReplay, true);
      assert.equal(String(committed._id), bill._id);
      assert.equal(await mongoose.model('AuditLog').countDocuments({
        tenantId: tenant._id, entityId: committed._id, action: 'PHARMACY_COUNTER_BILL_ISSUED',
        'changes.after.invoiceNumber': bill.invoiceNumber, 'changes.after.grandTotalPaise': 9000,
      }), 1);
      assert.equal(await invoices.countDocuments({ tenantId: tenant._id, shiftId: drawer._id }), 1);
      const { SaleEvent, ShiftSales, processSale } = require('../src/core/events/sales');
      const key = { tenantId: tenant._id, invoiceId: committed._id };
      assert.equal(await SaleEvent.countDocuments(key), 1);
      await Promise.all([processSale(key), processSale(key)]);
      assert.equal(await processSale(key), false);
      const totals = await ShiftSales.findOne({ tenantId: tenant._id, shiftId: drawer._id });
      assert.equal(totals.bills, 1);
      assert.equal(totals.grossPaise, 9000);
      assert.equal(bill.items[0].batchNumber, 'SOON');
      assert.equal(bill.totalsPaise.grandTotalPaise, 9000);
      const after = await getExpiryRiskReport(location);
      assert.equal(after.buckets.CRITICAL.units, 20);
      assert.equal(after.buckets.CRITICAL.costAtRiskPaise, 16000);
      assert.equal(after.buckets.NORMAL.units, 30);
      const close = await closeCashShift({ ...scope, shiftId: drawer._id, countedCashPaise: 19000 });
      assert.equal(close.shift.expectedCashPaise, 19000);
      assert.equal(close.shift.variancePaise, 0);
    });

    await t.test('FEFO respects sealed and loose packaging across batches', async () => {
      const scope = { tenantId: tenant._id, userId: pharmacist._id, userRole: 'MANAGER' };
      const soon = await InventoryLot.findOne({ tenantId: tenant._id, warehouseId: centralWh._id, lotNumber: 'SOON' });
      const { unpackPhysicalState, syncLotBuckets } = require('../src/services/lotBucketService');
      soon.sellablePackState = unpackPhysicalState(soon.sellablePackState, soon, { openPacks: 2 });
      syncLotBuckets(soon);
      await soon.save();
      const drawer = await openCashShift({ ...scope, warehouseId: centralWh._id, counterCode: 'PACK-FEFO', openingFloatPaise: 0 });
      const sell = (dispenseMode, lotId) => executeCounterCheckout({ ...scope, payload: {
        shiftId: drawer._id, lines: [{ productId: item._id, dispenseMode, lotId, quantity: 1 }],
      } });
      await assert.rejects(sell('PACK', soon._id), { statusCode: 409 });
      const sealed = await sell('PACK');
      assert.equal(sealed.items[0].batchNumber, 'LATER');
      assert.equal((await InventoryLot.findById(soon._id)).remainingQty, 20);
      const loose = await sell('LOOSE');
      assert.equal(loose.items[0].batchNumber, 'SOON');
      assert.equal((await InventoryLot.findById(soon._id)).remainingQty, 19);
      const { shift } = await closeCashShift({ ...scope, shiftId: drawer._id, countedCashPaise: 9900 });
      assert.equal(shift.counterBillCount, 2);
      assert.equal(shift.variancePaise, 0);
    });

    for (const disposition of ['RESTOCK', 'QUARANTINE']) {
      await t.test('₹1000 + ₹300 − ₹100 drawer and original lot ' + disposition, async () => {
        const actor = {tenantId:tenant._id, userId:pharmacist._id, userRole:'MANAGER'};
        const warehouseId = centralWh._id;
        const batchNumber = 'DRAWER-' + disposition;
        await commitSupplierInvoiceImport({...actor, payload:{
          supplierId:supplier._id, warehouseId, vendorInvoiceNumber:batchNumber,
          rows:[{productId:item._id, batchNumber, paidPacks:4, physicalPacksReceived:4,
            unitsPerPack:10, packsPerBox:10, rateExGstPaisePerPack:8000, mrpPaise:10000,
            gstRatePercent:12, expiryDate:new Date(Date.now()+180*86400000)}],
        }});
        const lot = await InventoryLot.findOne({tenantId:tenant._id, warehouseId, lotNumber:batchNumber});
        const drawer = await openCashShift({...actor, warehouseId, counterCode:batchNumber, openingFloatPaise:100000});
        const bill = await executeCounterCheckout({...actor, payload:{shiftId:drawer._id,
          lines:[{productId:item._id, lotId:lot._id, dispenseMode:'PACK', quantity:3, discountPercentOverride:0}]}});
        assert.equal(bill.totalsPaise.grandTotalPaise,30000);
        assert.equal(+bill.dueDate,+bill.invoiceDate);
        const returnRequest = {...actor, user:pharmacist, payload:{
          invoiceId:bill._id, packagingIntact:disposition==='RESTOCK', coldChainMaintained:true,
          lines:[{invoiceItemId:bill.items[0]._id, dispenseMode:'PACK', returnQty:1, requestedDisposition:disposition}],
        }};
        if (disposition === 'RESTOCK') {
          await assert.rejects(executeCounterReturn(returnRequest), {code:'PHARMACIST_APPROVAL_REQUIRED'});
          returnRequest.user = {...pharmacist.toObject(), pharmacyCredentials:{
            isLicensedPharmacist:true, registrationNumber:'TEST-ONLY', verifiedByAdminAt:new Date(),
            verifiedByAdminId:(await User.findOne({tenantId:tenant._id,role:'SUPER_ADMIN'}))._id,
            licenseValidUntil:new Date(Date.now()+86400000),
          }};
        }
        const {creditNote} = await executeCounterReturn(returnRequest);
        assert.equal(creditNote.totalsPaise.grandTotalPaise,10000);
        await completeCreditNoteRefundPayout({...actor, creditNoteId:creditNote._id, shiftId:drawer._id, refundMethod:'CASH'});
        const {shift} = await closeCashShift({...actor, shiftId:drawer._id, countedCashPaise:120000});
        assert.equal(shift.expectedCashPaise,120000);
        assert.equal(shift.variancePaise,0);
        const after = await InventoryLot.findById(lot._id);
        assert.equal(after.remainingQty, disposition==='RESTOCK' ? 20 : 10);
        assert.equal(after.quarantinedQty, disposition==='RESTOCK' ? 0 : 10);
        const movements = await mongoose.model('StockLedger').find({tenantId:tenant._id,'lotAllocations.lotId':lot._id});
        assert.deepEqual(movements.map(row=>row.quantity).sort((a,b)=>a-b),[10,30,40]);
      });
    }

    await t.test('credit and split returns apply dues first, with NET_15 on credit only', async () => {
      const actor = {tenantId:tenant._id,userId:pharmacist._id,userRole:'MANAGER'};
      const warehouseId = centralWh._id;
      const drawer = await openCashShift({...actor,warehouseId,counterCode:'CREDIT-TEST',openingFloatPaise:100000});
      const lot = await InventoryLot.findOne({tenantId:tenant._id,warehouseId,lotNumber:'DRAWER-RESTOCK'});
      for (const cash of [0,4000]) {
        const paymentBreakdown = [{method:'CREDIT',amountPaise:10000-cash}];
        if (cash) paymentBreakdown.push({method:'CASH',amountPaise:cash});
        const bill = await executeCounterCheckout({...actor,payload:{shiftId:drawer._id,paymentBreakdown,
          lines:[{productId:item._id,lotId:lot._id,quantity:1,dispenseMode:'PACK',discountPercentOverride:0}]}});
        assert.equal(bill.paymentTerms,'NET_15');
        assert.equal(+bill.dueDate - +bill.invoiceDate,15*86400000);
        const {creditNote} = await executeCounterReturn({...actor,user:pharmacist,payload:{
          invoiceId:bill._id,completeRefundNow:true,refundMethod:'CASH',refundShiftId:drawer._id,
          lines:[{invoiceItemId:bill.items[0]._id,returnQty:1,dispenseMode:'PACK',requestedDisposition:'QUARANTINE'}],
        }});
        assert.equal(creditNote.appliedToDuePaise,10000-cash);
        assert.equal(creditNote.payoutPaise,cash);
        assert.equal(creditNote.refundStatus,cash ? 'REFUNDED' : 'APPLIED_TO_CREDIT');
        const reconciled = await mongoose.model('Invoice').findById(bill._id);
        assert.equal(reconciled.financialSummary.amountDue,0);
        assert.equal(reconciled.financialSummary.amountPaid,cash/100);
        await assert.rejects(completeCreditNoteRefundPayout({...actor,creditNoteId:creditNote._id,
          shiftId:drawer._id,refundMethod:'CASH'}),{statusCode:409});
      }
      const {shift,summary} = await closeCashShift({...actor,shiftId:drawer._id,countedCashPaise:100000});
      assert.equal(summary.cashRefundsPaise,4000);
      assert.equal(shift.variancePaise,0);
    });

    if (process.env.PHARMACY_CAPACITY_TEST === '1') {
      await t.test('100 stores with three counters each', subtest =>
        require('./pharmacy-capacity.cjs')(subtest, { tenantId: tenant._id, pharmacist, item, supplier }));
    }

    await t.test('recall blocks dispatch, cancellation quarantines and supplier recovery reconciles', async () => {
      const { reserveLotStock, fulfillReservedLotStock, recallBatch, releaseReservedLotStock } = require('../src/services/lotBucketService');
      const { executeSupplierRtv } = require('../src/services/returnService');
      const actor = { tenantId: tenant._id, userId: pharmacist._id, userRole: 'MANAGER' };
      const warehouseId = centralWh._id;
      await commitSupplierInvoiceImport({ ...actor, payload: {
        supplierId: supplier._id, warehouseId, vendorInvoiceNumber: 'RECOVERY',
        rows: [{ productId: item._id, batchNumber: 'RECOVERY', paidPacks: 3, physicalPacksReceived: 3,
          unitsPerPack: 10, packsPerBox: 10, rateExGstPaisePerPack: 8000, mrpPaise: 10000,
          gstRatePercent: 12, expiryDate: new Date(Date.now()+15*86400000) }],
      } });
      const lot = await InventoryLot.findOne({ tenantId: tenant._id, warehouseId, lotNumber:'RECOVERY' });
      const action = { ...actor, lotId: lot._id, assignedWarehouseIds: [warehouseId] };
      await reserveLotStock({ ...action, qty: 10 });
      const risk = await getExpiryRiskReport({tenantId: tenant._id, warehouseId});
      const row = risk.buckets.CRITICAL.lots.find(x => x.lotNumber === 'RECOVERY');
      assert.equal(row.units, 30);
      assert.equal(row.reservedUnits, 10);
      await assert.rejects(recallBatch({...action, assignedWarehouseIds:[branchWh._id]}), { statusCode:404 });
      await recallBatch({ ...action, recallRef:'CASE-01', reason:'Quality hold' });
      await assert.rejects(recallBatch(action), { statusCode:409 });
      await assert.rejects(fulfillReservedLotStock({ ...action, qty:10 }), { statusCode:409 });
      const released = await releaseReservedLotStock({ ...action, qty:10 });
      assert.equal(released.lot.quarantinedQty, 30);
      assert.equal(released.lot.remainingQty, 0);
      const payload = { lotId:lot._id, supplierId:supplier._id, sourceBucket:'QUARANTINE', qty:10 };
      const send = (changes, ids = [warehouseId]) => executeSupplierRtv({
        ...actor, assignedWarehouseIds: ids, payload:{ ...payload, ...changes },
      });
      await assert.rejects(send({}, [branchWh._id]), { statusCode:404 });
      await assert.rejects(send({supplierId:buyer._id}), {statusCode:409});
      await assert.rejects(send({sourceBucket:'unknown'}), {statusCode:400});
      await assert.rejects(send({qty:1.5}), {statusCode:400});
      assert.equal((await InventoryLot.findById(lot._id)).quarantinedQty,30);
      const result = await send({});
      assert.equal(result.rtv.items[0].unitPrice, 8);
      assert.equal(String(result.rtv.warehouseId),String(warehouseId));
      assert.equal(result.lot.status, 'RECALLED');
      assert.equal(result.lot.physicalOnHandQty,20);
      assert.equal(result.lot.quarantinedQty,20);
      assert.equal(await mongoose.model('StockLedger').countDocuments({
        tenantId: tenant._id, 'lotAllocations.lotId':lot._id, type:'OUT', quantity:10,
      }),1);
    });

    await t.test('restore the pharmacy backup into a separate MongoDB and reconcile records', {
      skip: !process.env.PHARMACY_RESTORE_TEST_URI,
    }, async drill => {
      const fs = require('node:fs/promises');
      const path = require('node:path');
      const os = require('node:os');
      const run = require('node:util').promisify(require('node:child_process').execFile);
      const source = new URL(uri);
      source.pathname = '/' + dbName;
      const target = new URL(process.env.PHARMACY_RESTORE_TEST_URI);
      assert.equal(target.hostname, '127.0.0.1', 'Use an isolated local restore server');
      const restoredName = 'acustock_restore_' + new mongoose.Types.ObjectId();
      const client = await mongoose.mongo.MongoClient.connect(target.href);
      drill.after(() => client.close());
      const restored = client.db(restoredName);
      const sourceDb = mongoose.connection.db;
      const sourceHello = await sourceDb.command({ hello: 1 });
      const targetHello = await restored.command({ hello: 1 });
      assert.notEqual(String(sourceHello.topologyVersion.processId), String(targetHello.topologyVersion.processId));
      assert.deepEqual(await restored.listCollections().toArray(), []);
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'acustock-pharmacy-dump-'));
      drill.after(() => fs.rm(dir, { recursive: true, force: true }));
      try {
        // The HTTP fixture loads additional models. Finish their index builds before taking the snapshot.
        await Promise.all(Object.values(mongoose.connection.models).map(model => model.init()));
        await run('bash', [path.resolve(__dirname, '../scripts/backup-mongodb.sh')], {
          env: { ...process.env, MONGODB_URI: source.href, BACKUP_PATH: dir },
        });
        const [dump] = await fs.readdir(dir);
        await run('mongorestore', ['--uri', target.href, '--gzip', '--stopOnError',
          '--nsInclude', dbName + '.*', '--nsFrom', dbName + '.*', '--nsTo', restoredName + '.*', path.join(dir, dump)]);
        const names = async db => (await db.listCollections({}, { nameOnly: true }).toArray()).map(c => c.name).sort();
        const collections = await names(sourceDb);
        assert.deepEqual(await names(restored), collections);
        // MongoDB may rebuild indexes in a different order. Compound key order still matters.
        const indexes = async collection => (await collection.indexes())
          .map(index => ({ ...index, key: Object.entries(index.key) }))
          .sort((a, b) => a.name.localeCompare(b.name));
        let count = 0;
        for (const name of collections) {
          const original = sourceDb.collection(name);
          const copy = restored.collection(name);
          const rows = await original.find().sort({ _id: 1 }).toArray();
          assert.deepEqual(await copy.find().sort({ _id: 1 }).toArray(), rows, name + ' documents');
          assert.deepEqual(await indexes(copy), await indexes(original), name + ' indexes');
          count += rows.length;
        }
        drill.diagnostic(`Matched ${count} documents across ${collections.length} collections and their indexes`);
      } finally {
        await restored.dropDatabase();
      }
    });
  }
);
