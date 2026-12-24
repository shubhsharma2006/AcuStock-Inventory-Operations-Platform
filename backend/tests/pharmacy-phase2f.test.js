'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const InventoryLot = require('../src/models/InventoryLot');
const CashShift = require('../src/models/CashShift');
const Item = require('../src/models/Item');
const StockTransfer = require('../src/models/StockTransfer');
const VendorBill = require('../src/models/VendorBill');
const { getFiveBucketBatchSummary } = require('../src/services/lotBucketService');
const { commitSupplierInvoiceImport } = require('../src/services/pharmacyImportService');
const { executeCounterCheckout } = require('../src/services/checkoutService');
const { resolveEffectiveModuleAccess } = require('../src/middleware/requireModuleAccess');
const { buildTenantEntitlements, getBusinessProfilePreset } = require('../src/config/businessProfiles');

test('AcuStock Pharmacy Phase 2F — Integration, Concurrency, Multi-Tenant & Profile Matrix', async (t) => {
  await t.test('1. 5-Bucket Summary integrates StockTransfer IN_TRANSIT without duplicating physical InventoryLot stock', async () => {
    const tenantId = new mongoose.Types.ObjectId();
    const productId = new mongoose.Types.ObjectId();
    const w1 = new mongoose.Types.ObjectId();
    const w2 = new mongoose.Types.ObjectId();

    const lotDoc = {
      _id: new mongoose.Types.ObjectId(),
      lotNumber: '5B-LOT-01',
      productId: { _id: productId, name: 'Amoxicillin 500mg', sku: 'AMOX-500' },
      warehouseId: { _id: w1, name: 'Main' },
      remainingQty: 65,
      reservedQty: 15,
      quarantinedQty: 10,
      expiredQty: 10,
      unitsPerPack: 10,
      packsPerBox: 10,
      sellablePackState: { sealedBoxes: 0, sealedPacks: 6, looseUnits: 5 },
      expiryDate: new Date(Date.now() + 86400000 * 90),
      status: 'ACTIVE',
    };

    const inTransitDoc = {
      _id: new mongoose.Types.ObjectId(),
      transferNumber: 'TRF-5B-01',
      fromWarehouse: { _id: w1, name: 'Main' },
      toWarehouse: { _id: w2, name: 'Branch' },
      status: 'IN_TRANSIT',
      items: [{
        product: { _id: productId, name: 'Amoxicillin 500mg' },
        quantity: 25,
        receivedQuantity: 5,
        lotNumber: '5B-LOT-01',
        packBreakdown: { sealedBoxes: 0, sealedPacks: 2, looseUnits: 0 },
      }],
    };

    const origLotFind = InventoryLot.find;
    const origTrfFind = StockTransfer.find;

    InventoryLot.find = () => ({
      populate: () => ({
        populate: () => ({
          sort: () => ({ lean: async () => [lotDoc] }),
        }),
      }),
    });
    StockTransfer.find = () => ({
      populate: () => ({
        populate: () => ({
          populate: () => ({ lean: async () => [inTransitDoc] }),
        }),
      }),
    });

    try {
      const summary = await getFiveBucketBatchSummary({ tenantId });
      assert.equal(summary.buckets.sellableUnits, 65);
      assert.equal(summary.buckets.reservedUnits, 15);
      assert.equal(summary.buckets.quarantinedUnits, 10);
      assert.equal(summary.buckets.expiredUnits, 10);
      assert.equal(summary.buckets.physicalOnHandUnits, 100);
      assert.equal(summary.buckets.inTransitUnits, 20);
      assert.equal(summary.inTransitLines.length, 1);
    } finally {
      InventoryLot.find = origLotFind;
      StockTransfer.find = origTrfFind;
    }
  });

  await t.test('2. Duplicate supplier invoice (supplierId + vendorInvoiceNumber) rejected with 409 even on fresh Idempotency-Key', async () => {
    const tenantId = new mongoose.Types.ObjectId();
    const supplierId = new mongoose.Types.ObjectId();
    const userId = new mongoose.Types.ObjectId();

    const origBillFindOne = VendorBill.findOne;
    VendorBill.findOne = () => ({
      session: async () => ({ _id: new mongoose.Types.ObjectId(), billNumber: 'VB-20261208-EXIST' }),
    });

    try {
      await assert.rejects(
        () => commitSupplierInvoiceImport({
          tenantId,
          userId,
          userRole: 'ADMIN',
          payload: {
            supplierId,
            vendorInvoiceNumber: 'SUP-900',
            rows: [{ productId: new mongoose.Types.ObjectId(), batchNumber: 'B1', expiryDate: '2028-01-01', paidPacks: 5, physicalPacksReceived: 5 }],
          },
          session: {},
        }),
        (err) => err.statusCode === 409 && err.code === 'DUPLICATE_SUPPLIER_INVOICE'
      );
    } finally {
      VendorBill.findOne = origBillFindOne;
    }
  });

  await t.test('3. Counter checkout blocks expired batch billing explicitly (400)', async () => {
    const tenantId = new mongoose.Types.ObjectId();
    const userId = new mongoose.Types.ObjectId();
    const productId = new mongoose.Types.ObjectId();
    const lotId = new mongoose.Types.ObjectId();

    t.mock.method(CashShift, 'findOneAndUpdate', async () => ({ _id: new mongoose.Types.ObjectId(), counterCode: 'POS' }));
    const origStartSession = mongoose.startSession;
    const origItemFindOne = Item.findOne;
    const origLotFindOne = InventoryLot.findOne;

    mongoose.startSession = async () => ({
      withTransaction: async (fn) => fn(),
      endSession: async () => {},
    });
    Item.findOne = () => ({
      session: async () => ({
        _id: productId,
        name: 'Expired Cough Syrup',
        verticalData: { unitsPerPack: 1, packsPerBox: 1, scheduleClass: 'OTC' },
      }),
    });
    // First findOne (active non-expired query) -> null; second findOne (diagnostic) -> expired lot
    let lotCalls = 0;
    InventoryLot.findOne = () => {
      lotCalls += 1;
      if (lotCalls === 1) {
        return { sort: () => ({ session: async () => null }) };
      }
      return {
        session: async () => ({
          _id: lotId,
          lotNumber: 'EXP-99',
          status: 'EXPIRED',
          expiryDate: new Date(Date.now() - 86400000),
        }),
      };
    };

    try {
      await assert.rejects(
        () => executeCounterCheckout({
          tenantId,
          userId,
          userRole: 'ADMIN',
          payload: { shiftId: new mongoose.Types.ObjectId(), lines: [{ productId, lotId, dispenseMode: 'PACK', quantity: 1 }] },
        }),
        (err) => err.statusCode === 400 && /expired or blocked/.test(err.message)
      );
    } finally {
      mongoose.startSession = origStartSession;
      Item.findOne = origItemFindOne;
      InventoryLot.findOne = origLotFindOne;
    }
  });

  await t.test('4. Simultaneous checkout concurrency race triggers 409 conflict instead of negative stock', async () => {
    const tenantId = new mongoose.Types.ObjectId();
    const userId = new mongoose.Types.ObjectId();
    const productId = new mongoose.Types.ObjectId();
    const lotId = new mongoose.Types.ObjectId();

    t.mock.method(CashShift, 'findOneAndUpdate', async () => ({ _id: new mongoose.Types.ObjectId(), counterCode: 'POS' }));
    const origStartSession = mongoose.startSession;
    const origItemFindOne = Item.findOne;
    const origLotFindOne = InventoryLot.findOne;
    const origLotFindUpdate = InventoryLot.findOneAndUpdate;

    mongoose.startSession = async () => ({
      withTransaction: async (fn) => fn(),
      endSession: async () => {},
    });
    Item.findOne = () => ({
      session: async () => ({
        _id: productId,
        name: 'Dolo 650',
        verticalData: { unitsPerPack: 15, packsPerBox: 10, scheduleClass: 'OTC' },
      }),
    });
    InventoryLot.findOne = () => ({
      sort: () => ({
        session: async () => ({
          _id: lotId,
          lotNumber: 'DOLO-1',
          status: 'ACTIVE',
          remainingQty: 15,
          unitsPerPack: 15,
          packsPerBox: 10,
          sealedPacks: 1,
          sellablePackState: { sealedBoxes: 0, sealedPacks: 1, looseUnits: 0 },
          expiryDate: new Date(Date.now() + 86400000 * 60),
        }),
      }),
    });
    // Another counter deducted the last strip simultaneously -> findOneAndUpdate returns null
    InventoryLot.findOneAndUpdate = async () => null;

    try {
      await assert.rejects(
        () => executeCounterCheckout({
          tenantId,
          userId,
          userRole: 'ADMIN',
          payload: { shiftId: new mongoose.Types.ObjectId(), lines: [{ productId, lotId, dispenseMode: 'PACK', quantity: 1 }] },
        }),
        (err) => err.statusCode === 409 && /Concurrent stock conflict/.test(err.message)
      );
    } finally {
      mongoose.startSession = origStartSession;
      Item.findOne = origItemFindOne;
      InventoryLot.findOne = origLotFindOne;
      InventoryLot.findOneAndUpdate = origLotFindUpdate;
    }
  });

  await t.test('5. Business Profile entitlement ceilings isolate Retail, Wholesale, Hybrid & General Inventory ADMINs', async () => {
    const userId = new mongoose.Types.ObjectId();
    const tenantId = new mongoose.Types.ObjectId();

    const makeCtx = (profile) => ({
      ...getBusinessProfilePreset(profile),
      ...buildTenantEntitlements(profile),
      businessProfile: profile,
    });

    const retailEnt = makeCtx('PHARMACY_RETAIL');
    const wholesaleEnt = makeCtx('PHARMA_WHOLESALE');
    const hybridEnt = makeCtx('PHARMACY_HYBRID');
    const generalEnt = makeCtx('GENERAL_INVENTORY');

    const retailTrade = await resolveEffectiveModuleAccess(tenantId, userId, 'ADMIN', 'trade-orders', retailEnt);
    const retailCounter = await resolveEffectiveModuleAccess(tenantId, userId, 'ADMIN', 'counter-billing', retailEnt);
    const wholesaleCounter = await resolveEffectiveModuleAccess(tenantId, userId, 'ADMIN', 'counter-billing', wholesaleEnt);
    const wholesaleTrade = await resolveEffectiveModuleAccess(tenantId, userId, 'ADMIN', 'trade-orders', wholesaleEnt);
    const hybridCounter = await resolveEffectiveModuleAccess(tenantId, userId, 'ADMIN', 'counter-billing', hybridEnt);
    const hybridTrade = await resolveEffectiveModuleAccess(tenantId, userId, 'ADMIN', 'trade-orders', hybridEnt);
    const generalRma = await resolveEffectiveModuleAccess(tenantId, userId, 'ADMIN', 'rma', generalEnt);

    assert.equal(retailTrade.access, 'HIDDEN');
    assert.equal(retailCounter.access, 'FULL_ACCESS');
    assert.equal(wholesaleCounter.access, 'HIDDEN');
    assert.equal(wholesaleTrade.access, 'FULL_ACCESS');
    assert.equal(hybridCounter.access, 'FULL_ACCESS');
    assert.equal(hybridTrade.access, 'FULL_ACCESS');
    assert.equal(generalRma.access, 'FULL_ACCESS');
  });
});
