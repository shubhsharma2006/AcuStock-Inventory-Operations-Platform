'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const Company = require('../src/models/Company');
const Item = require('../src/models/Item');
const InventoryLot = require('../src/models/InventoryLot');
const SalesOrder = require('../src/models/SalesOrder');
const StockReservation = require('../src/models/StockReservation');
const StockLedger = require('../src/models/StockLedger');
const Invoice = require('../src/models/Invoice');
const {
  selectTradePriceRule,
  calculateTradeLinePaise,
  validateWholesaleBuyerCompliance,
  confirmTradeOrder,
  pickTradeOrderBatches,
  dispatchTradeOrder,
  cancelTradeOrder,
} = require('../src/services/wholesaleService');
const {
  shipLotTransferItem,
  receiveLotTransferItem,
  revertLotTransferItem,
  syncLotBuckets,
} = require('../src/services/lotBucketService');
const { buildTenantEntitlements, getBusinessProfilePreset } = require('../src/config/businessProfiles');
const { resolveEffectiveModuleAccess } = require('../src/middleware/requireModuleAccess');

function makeSession() {
  return {
    async withTransaction(fn) {
      return fn();
    },
    async endSession() {},
  };
}

test('AcuStock Pharmacy Phase 3 — Wholesale Trade Pricing, Licence/Credit Gates, FEFO Box/Pack Lifecycle & Multi-Branch Transfers', async (t) => {
  await t.test('1. Trade Pricing precedence: buyer contract > tier slab > quantity threshold > default wholesale', () => {
    const productId = new mongoose.Types.ObjectId();
    const buyerId = new mongoose.Types.ObjectId();
    const otherBuyerId = new mongoose.Types.ObjectId();

    const rules = [
      {
        _id: new mongoose.Types.ObjectId(),
        name: 'Tier A Base (min 1)',
        scope: 'TIER',
        priceTier: 'WHOLESALE_A',
        productId,
        minPacks: 1,
        rateExGstPaisePerPack: 8500,
        isActive: true,
      },
      {
        _id: new mongoose.Types.ObjectId(),
        name: 'Tier A Volume Slab (min 20)',
        scope: 'TIER',
        priceTier: 'WHOLESALE_A',
        productId,
        minPacks: 20,
        rateExGstPaisePerPack: 8000,
        isActive: true,
      },
      {
        _id: new mongoose.Types.ObjectId(),
        name: 'Apex Chemist Special Contract (min 10)',
        scope: 'BUYER',
        buyerId,
        productId,
        minPacks: 10,
        rateExGstPaisePerPack: 7600,
        isActive: true,
      },
      {
        _id: new mongoose.Types.ObjectId(),
        name: 'Expired Buyer Contract',
        scope: 'BUYER',
        buyerId,
        productId,
        minPacks: 1,
        rateExGstPaisePerPack: 5000,
        effectiveTo: new Date(Date.now() - 86400000),
        isActive: true,
      },
    ];

    // Buyer contract (min 10) beats Tier A volume slab even when ordering 25 packs
    const buyerHit = selectTradePriceRule({
      rules,
      buyerId,
      priceTier: 'WHOLESALE_A',
      productId,
      packsCount: 25,
      mrpPaise: 10000,
      defaultWholesalePaise: 9000,
    });
    assert.equal(buyerHit.packRateExGstPaise, 7600);
    assert.match(buyerHit.pricingRuleApplied, /^BUYER:Apex Chemist Special Contract/);

    // Different buyer in WHOLESALE_A with 20+ packs picks Tier A volume slab (8000)
    const tierHit = selectTradePriceRule({
      rules,
      buyerId: otherBuyerId,
      priceTier: 'WHOLESALE_A',
      productId,
      packsCount: 20,
      mrpPaise: 10000,
      defaultWholesalePaise: 9000,
    });
    assert.equal(tierHit.packRateExGstPaise, 8000);
    assert.match(tierHit.pricingRuleApplied, /^TIER:Tier A Volume Slab/);

    // Tier B with no matching rule falls back to defaultWholesalePaise
    const fallback = selectTradePriceRule({
      rules,
      buyerId: otherBuyerId,
      priceTier: 'WHOLESALE_B',
      productId,
      packsCount: 5,
      mrpPaise: 10000,
      defaultWholesalePaise: 8800,
    });
    assert.equal(fallback.packRateExGstPaise, 8800);
    assert.equal(fallback.pricingRuleApplied, 'DEFAULT_WHOLESALE');
  });

  await t.test('2. Wholesale Box/Pack GST calculator handles CGST+SGST split vs Inter-State IGST in exact paise', () => {
    const intra = calculateTradeLinePaise({
      packRateExGstPaise: 7600,
      packsPerBox: 10,
      dispenseMode: 'BOX',
      quantity: 2, // 2 boxes = 20 packs
      taxRatePercent: 12,
      isInterState: false,
    });
    assert.equal(intra.packsEquivalent, 20);
    assert.equal(intra.unitRatePaise, 76000);
    assert.equal(intra.taxablePaise, 152000);
    assert.equal(intra.totalTaxPaise, 18240);
    assert.equal(intra.cgstPaise + intra.sgstPaise, 18240);
    assert.equal(intra.igstPaise, 0);
    assert.equal(intra.lineTotalPaise, 170240);

    const inter = calculateTradeLinePaise({
      packRateExGstPaise: 7600,
      packsPerBox: 10,
      dispenseMode: 'PACK',
      quantity: 5,
      taxRatePercent: 12,
      isInterState: true,
    });
    assert.equal(inter.taxablePaise, 38000);
    assert.equal(inter.igstPaise, 4560);
    assert.equal(inter.cgstPaise, 0);
    assert.equal(inter.sgstPaise, 0);
    assert.equal(inter.lineTotalPaise, 42560);
  });

  await t.test('3. Buyer Compliance Gates block missing/expired Drug Licence (403) and credit limit / block (409)', () => {
    const future = new Date(Date.now() + 90 * 86400000);
    const past = new Date(Date.now() - 86400000);

    // Missing Drug Licence
    assert.throws(
      () =>
        validateWholesaleBuyerCompliance({
          buyer: { name: 'No DL Pharma', isActive: true, complianceProfile: {} },
          orderTotalPaise: 10000,
          paymentMode: 'ADVANCE',
        }),
      (err) => err.statusCode === 403 && err.code === 'BUYER_LICENSE_INVALID'
    );

    // Expired Drug Licence
    assert.throws(
      () =>
        validateWholesaleBuyerCompliance({
          buyer: {
            name: 'Expired DL Chemist',
            isActive: true,
            complianceProfile: { drugLicenseNo: 'DL-OLD-01', drugLicenseExpiry: past },
          },
          orderTotalPaise: 10000,
          paymentMode: 'ADVANCE',
        }),
      (err) => err.statusCode === 403 && err.code === 'BUYER_LICENSE_INVALID'
    );

    // Credit Blocked on CREDIT order
    assert.throws(
      () =>
        validateWholesaleBuyerCompliance({
          buyer: {
            name: 'Blocked Buyer',
            isActive: true,
            complianceProfile: { drugLicenseNo: 'DL-OK-01', drugLicenseExpiry: future },
            isCreditBlocked: true,
            creditBlockReason: 'Overdue > 45 days',
            creditLimit: 50000,
            outstandingBalance: 1000,
          },
          orderTotalPaise: 500000,
          paymentMode: 'CREDIT',
        }),
      (err) => err.statusCode === 409 && err.code === 'BUYER_CREDIT_BLOCKED'
    );

    // Credit limit exceeded
    assert.throws(
      () =>
        validateWholesaleBuyerCompliance({
          buyer: {
            name: 'Tight Limit Buyer',
            isActive: true,
            complianceProfile: { drugLicenseNo: 'DL-OK-02', drugLicenseExpiry: future },
            isCreditBlocked: false,
            creditLimit: 10000, // ₹10,000
            outstandingBalance: 8500, // ₹8,500
          },
          orderTotalPaise: 200000, // ₹2,000 -> total ₹10,500 > ₹10,000
          paymentMode: 'CREDIT',
        }),
      (err) => err.statusCode === 409 && err.code === 'CREDIT_LIMIT_EXCEEDED'
    );

    // Same buyer succeeds on ADVANCE payment
    assert.equal(
      validateWholesaleBuyerCompliance({
        buyer: {
          name: 'Tight Limit Buyer',
          isActive: true,
          complianceProfile: { drugLicenseNo: 'DL-OK-02', drugLicenseExpiry: future },
          isCreditBlocked: true,
          creditLimit: 0,
        },
        orderTotalPaise: 200000,
        paymentMode: 'ADVANCE',
      }),
      true
    );
  });

  await t.test('4. Confirm -> Cancel restores exact sealed boxes/packs to sellable without repacking loose units', async () => {
    const tenantId = new mongoose.Types.ObjectId();
    const userId = new mongoose.Types.ObjectId();
    const buyerId = new mongoose.Types.ObjectId();
    const productId = new mongoose.Types.ObjectId();
    const lotId = new mongoose.Types.ObjectId();
    const orderId = new mongoose.Types.ObjectId();

    const buyer = new Company({
      _id: buyerId,
      name: 'MedPlus Distributors',
      type: 'BUYER',
      priceTier: 'WHOLESALE_A',
      creditLimit: 100000,
      outstandingBalance: 0,
      complianceProfile: {
        drugLicenseNo: 'DL-MH-909',
        drugLicenseExpiry: new Date(Date.now() + 180 * 86400000),
      },
      tenantId,
    });

    // Lot has 3 sealed boxes (10 packs/box, 10 tabs/pack = 300 tabs) + 5 loose tablets (305 total)
    const lot = new InventoryLot({
      _id: lotId,
      lotNumber: 'WH-BOX-01',
      productId,
      initialQty: 305,
      remainingQty: 305,
      packsPerBox: 10,
      unitsPerPack: 10,
      sellablePackState: { sealedBoxes: 3, sealedPacks: 0, looseUnits: 5 },
      expiryDate: new Date(Date.now() + 120 * 86400000),
      status: 'ACTIVE',
      tenantId,
    });
    syncLotBuckets(lot);

    const order = new SalesOrder({
      _id: orderId,
      soNumber: 'TO-TEST-CANCEL',
      orderChannel: 'PHARMA_TRADE',
      companyId: buyerId,
      paymentMode: 'CREDIT',
      buyer: { name: buyer.name },
      items: [{
        _id: new mongoose.Types.ObjectId(),
        productId,
        quantity: 2, // 2 BOXES = 200 base units
        unitPrice: 760,
        dispenseMode: 'BOX',
        unitsPerPack: 10,
        packsPerBox: 10,
        baseUnitsOrdered: 200,
        unitRatePaise: 76000,
        taxablePaise: 152000,
        cgstPaise: 9120,
        sgstPaise: 9120,
        lineTotalPaise: 170240,
      }],
      totalsPaise: {
        taxablePaise: 152000,
        cgstPaise: 9120,
        sgstPaise: 9120,
        igstPaise: 0,
        totalTaxPaise: 18240,
        grandTotalPaise: 170240,
      },
      status: 'draft',
      createdBy: userId,
      tenantId,
    });

    const origStartSession = mongoose.startSession;
    const origOrderFindOne = SalesOrder.findOne;
    const origCompanyFindOne = Company.findOne;
    const origLotFind = InventoryLot.find;
    const origLotFindOne = InventoryLot.findOne;
    const origResCreate = StockReservation.create;
    const origResUpdateOne = StockReservation.updateOne;

    const releasedUpdates = [];

    mongoose.startSession = async () => makeSession();
    SalesOrder.findOne = () => ({ session: async () => order });
    Company.findOne = () => ({ session: async () => buyer });
    InventoryLot.find = () => ({ sort: () => ({ session: async () => [lot] }) });
    InventoryLot.findOne = () => ({ session: async () => lot });
    lot.save = async () => lot;
    order.save = async () => order;
    StockReservation.create = async (docs) => docs.map((d) => ({ _id: new mongoose.Types.ObjectId(), ...d }));
    StockReservation.updateOne = async (filter, update) => {
      releasedUpdates.push({ filter, update });
      return { modifiedCount: 1 };
    };

    try {
      const confirmed = await confirmTradeOrder({ tenantId, orderId, userId });
      assert.equal(confirmed.status, 'confirmed');
      assert.equal(lot.sellablePackState.sealedBoxes, 1);
      assert.equal(lot.sellablePackState.looseUnits, 5);
      assert.equal(lot.remainingQty, 105);
      assert.equal(lot.reservedPackState.sealedBoxes, 2);
      assert.equal(lot.reservedQty, 200);

      const cancelled = await cancelTradeOrder({ tenantId, orderId, reason: 'Buyer rescheduled' });
      assert.equal(cancelled.status, 'cancelled');
      assert.equal(lot.sellablePackState.sealedBoxes, 3, 'Must restore exact 2 sealed boxes -> 3 boxes');
      assert.equal(lot.sellablePackState.sealedPacks, 0);
      assert.equal(lot.sellablePackState.looseUnits, 5);
      assert.equal(lot.reservedQty, 0);
      assert.equal(releasedUpdates.length, 1);
      assert.equal(releasedUpdates[0].update.$set.status, 'RELEASED');
    } finally {
      mongoose.startSession = origStartSession;
      SalesOrder.findOne = origOrderFindOne;
      Company.findOne = origCompanyFindOne;
      InventoryLot.find = origLotFind;
      InventoryLot.findOne = origLotFindOne;
      StockReservation.create = origResCreate;
      StockReservation.updateOne = origResUpdateOne;
    }
  });

  await t.test('5. Confirm -> Pick -> Dispatch creates TRADE GST Invoice, StockLedger OUT & increments Buyer AR', async subtest => {
    const tenantId = new mongoose.Types.ObjectId();
    const userId = new mongoose.Types.ObjectId();
    const buyerId = new mongoose.Types.ObjectId();
    const productId = new mongoose.Types.ObjectId();
    const lotId = new mongoose.Types.ObjectId();
    const orderId = new mongoose.Types.ObjectId();

    const buyer = new Company({
      _id: buyerId,
      name: 'Apollo Wholesale Pharmacy',
      type: 'BUYER',
      priceTier: 'HOSPITAL',
      creditLimit: 50000,
      creditDays: 30,
      outstandingBalance: 1000,
      complianceProfile: {
        drugLicenseNo: 'DL-KA-551',
        drugLicenseExpiry: new Date(Date.now() + 180 * 86400000),
      },
      tenantId,
    });

    const itemDoc = new Item({
      _id: productId,
      name: 'Azithromycin 500mg',
      sku: 'AZI-500',
      hsn: '3004',
      uom: 'STRIP',
      tenantId,
    });

    const lot = new InventoryLot({
      _id: lotId,
      lotNumber: 'AZI-BATCH-9',
      productId,
      initialQty: 500,
      remainingQty: 500,
      packsPerBox: 10,
      unitsPerPack: 10,
      costPaise: 5000, // ₹50/pack = ₹5/tablet
      mrpPaise: 10000,
      sellablePackState: { sealedBoxes: 5, sealedPacks: 0, looseUnits: 0 },
      expiryDate: new Date(Date.now() + 200 * 86400000),
      status: 'ACTIVE',
      tenantId,
    });
    syncLotBuckets(lot);

    const order = new SalesOrder({
      _id: orderId,
      soNumber: 'TO-TEST-DISP',
      orderChannel: 'PHARMA_TRADE',
      companyId: buyerId,
      paymentMode: 'CREDIT',
      buyer: { name: buyer.name },
      items: [{
        _id: new mongoose.Types.ObjectId(),
        productId,
        quantity: 1, // 1 BOX = 100 tablets
        unitPrice: 750,
        dispenseMode: 'BOX',
        unitsPerPack: 10,
        packsPerBox: 10,
        baseUnitsOrdered: 100,
        unitRatePaise: 75000,
        taxRatePercent: 12,
        taxablePaise: 75000,
        cgstPaise: 4500,
        sgstPaise: 4500,
        lineTotalPaise: 84000,
      }],
      totalsPaise: {
        taxablePaise: 75000,
        cgstPaise: 4500,
        sgstPaise: 4500,
        igstPaise: 0,
        totalTaxPaise: 9000,
        grandTotalPaise: 84000, // ₹840.00
      },
      status: 'draft',
      createdBy: userId,
      tenantId,
    });

    const origStartSession = mongoose.startSession;
    const origOrderFindOne = SalesOrder.findOne;
    const origCompanyFindOne = Company.findOne;
    const origCompanyUpdateOne = Company.updateOne;
    const origItemFind = Item.find;
    const origLotFind = InventoryLot.find;
    const origLotFindOne = InventoryLot.findOne;
    const origResCreate = StockReservation.create;
    const origResUpdateOne = StockReservation.updateOne;
    const origLedgerCreate = StockLedger.create;
    const origInvCreate = Invoice.create;
    subtest.mock.method(require('../src/models/Counter'), 'getNextSequence', async (tenant, type, prefix, width, session) => {
      assert.deepEqual([tenant, type, prefix, width], [tenantId, 'TRADE_INVOICE', 'TINV', 8]);
      assert.ok(session);
      return 'TINV-00000001';
    });

    let arIncrementedBy = 0;
    const createdLedgers = [];
    const createdInvoices = [];

    mongoose.startSession = async () => makeSession();
    SalesOrder.findOne = (q) => {
      const res = Promise.resolve(order);
      res.session = async () => order;
      return res;
    };
    Company.findOne = () => ({ session: async () => buyer });
    Company.updateOne = async (_filter, update) => {
      arIncrementedBy += update.$inc?.outstandingBalance || 0;
      return { modifiedCount: 1 };
    };
    Item.find = () => ({ session: async () => [itemDoc] });
    InventoryLot.find = () => ({ sort: () => ({ session: async () => [lot] }) });
    InventoryLot.findOne = () => ({ session: async () => lot });
    lot.save = async () => lot;
    order.save = async () => order;
    StockReservation.create = async (docs) => docs.map((d) => ({ _id: new mongoose.Types.ObjectId(), ...d }));
    StockReservation.updateOne = async () => ({ modifiedCount: 1 });
    StockLedger.create = async (docs) => {
      const out = docs.map((d) => ({ _id: new mongoose.Types.ObjectId(), ...d }));
      createdLedgers.push(...out);
      return out;
    };
    Invoice.create = async (docs) => {
      const out = docs.map((d) => ({ _id: new mongoose.Types.ObjectId(), ...d }));
      createdInvoices.push(...out);
      return out;
    };

    try {
      await confirmTradeOrder({ tenantId, orderId, userId });
      const picked = await pickTradeOrderBatches({ tenantId, orderId, userId });
      assert.equal(picked.status, 'picking');
      assert.equal(picked.items[0].lotAllocations[0].pickedBaseUnits, 100);

      const { order: dispatched, invoice } = await dispatchTradeOrder({
        tenantId,
        orderId,
        dispatchMeta: { lrNumber: 'LR-9988', vehicleNo: 'MH01AB1234' },
        userId,
        userRole: 'ADMIN',
      });

      assert.equal(dispatched.status, 'dispatched');
      assert.equal(dispatched.fulfillmentStatus, 'FULFILLED');
      assert.equal(dispatched.dispatchMeta.lrNumber, 'LR-9988');
      assert.equal(lot.sellablePackState.sealedBoxes, 4);
      assert.equal(lot.reservedQty, 0);
      assert.equal(lot.remainingQty, 400);
      assert.equal(createdLedgers.length, 1);
      assert.equal(createdLedgers[0].type, 'OUT');
      assert.equal(createdLedgers[0].quantity, 100);
      assert.equal(createdInvoices.length, 1);
      assert.equal(invoice.saleChannel, 'TRADE');
      assert.equal(invoice.status, 'ISSUED');
      assert.equal(invoice.totalsPaise.grandTotalPaise, 84000);
      assert.equal(invoice.totalsPaise.costPaise, 50000);
      assert.equal(invoice.totalsPaise.grossProfitPaise, 25000);
      assert.equal(arIncrementedBy, 840);
    } finally {
      mongoose.startSession = origStartSession;
      SalesOrder.findOne = origOrderFindOne;
      Company.findOne = origCompanyFindOne;
      Company.updateOne = origCompanyUpdateOne;
      Item.find = origItemFind;
      InventoryLot.find = origLotFind;
      InventoryLot.findOne = origLotFindOne;
      StockReservation.create = origResCreate;
      StockReservation.updateOne = origResUpdateOne;
      StockLedger.create = origLedgerCreate;
      Invoice.create = origInvCreate;
    }
  });

  await t.test('6. Multi-Branch Lot Transfers preserve batch, expiry, and physical packBreakdown across warehouses', async () => {
    // Verify InventoryLot unique index allows same lotNumber across distinct warehouses
    const branchUniqueIdx = InventoryLot.schema.indexes().find(
      ([fields, opts]) =>
        fields.tenantId === 1 &&
        fields.warehouseId === 1 &&
        fields.lotNumber === 1 &&
        opts.unique === true
    );
    assert.ok(branchUniqueIdx, 'InventoryLot must index (tenantId, warehouseId, lotNumber) uniquely');

    const tenantId = new mongoose.Types.ObjectId();
    const centralWh = new mongoose.Types.ObjectId();
    const retailWh = new mongoose.Types.ObjectId();
    const productId = new mongoose.Types.ObjectId();
    const futureExpiry = new Date(Date.now() + 180 * 86400000);

    const centralLot = new InventoryLot({
      _id: new mongoose.Types.ObjectId(),
      lotNumber: 'BR-LOT-77',
      productId,
      warehouseId: centralWh,
      initialQty: 500,
      remainingQty: 500,
      packsPerBox: 10,
      unitsPerPack: 10,
      sellablePackState: { sealedBoxes: 5, sealedPacks: 0, looseUnits: 0 },
      expiryDate: futureExpiry,
      costPaise: 4200,
      mrpPaise: 8500,
      status: 'ACTIVE',
      tenantId,
    });
    syncLotBuckets(centralLot);
    centralLot.save = async () => centralLot;

    const transferLine = {
      product: productId,
      lotId: centralLot._id,
      quantity: 200,
      packBreakdown: { sealedBoxes: 2, sealedPacks: 0, looseUnits: 0 },
    };

    const origFindOne = InventoryLot.findOne;
    const origProtoSave = InventoryLot.prototype.save;
    let retailDestLot = null;

    InventoryLot.findOne = (filter) => {
      const resolved =
        filter._id && String(filter._id) === String(centralLot._id)
          ? centralLot
          : filter.warehouseId && String(filter.warehouseId) === String(retailWh)
          ? retailDestLot
          : null;
      const p = Promise.resolve(resolved);
      p.session = async () => resolved;
      return p;
    };
    InventoryLot.prototype.save = async function () {
      return this;
    };

    try {
      const shipped = await shipLotTransferItem({
        tenantId,
        fromWarehouse: centralWh,
        item: transferLine,
      });
      assert.equal(shipped.baseUnits, 200);
      assert.equal(centralLot.sellablePackState.sealedBoxes, 3);
      assert.equal(centralLot.remainingQty, 300);
      assert.equal(transferLine.lotNumber, 'BR-LOT-77');

      const received = await receiveLotTransferItem({
        tenantId,
        toWarehouse: retailWh,
        item: transferLine,
        receivedQty: 200,
      });
      retailDestLot = received.destLot;
      assert.equal(retailDestLot.lotNumber, 'BR-LOT-77');
      assert.equal(String(retailDestLot.warehouseId), String(retailWh));
      assert.equal(retailDestLot.sellablePackState.sealedBoxes, 2);
      assert.equal(retailDestLot.remainingQty, 200);
      assert.equal(new Date(retailDestLot.expiryDate).getTime(), futureExpiry.getTime());

      // Now simulate shipping 1 sealed box and cancelling mid-transit
      const cancelLine = {
        product: productId,
        lotId: centralLot._id,
        quantity: 100,
        packBreakdown: { sealedBoxes: 1, sealedPacks: 0, looseUnits: 0 },
      };
      await shipLotTransferItem({ tenantId, fromWarehouse: centralWh, item: cancelLine });
      assert.equal(centralLot.sellablePackState.sealedBoxes, 2);
      await revertLotTransferItem({ tenantId, item: cancelLine });
      assert.equal(centralLot.sellablePackState.sealedBoxes, 3);
      assert.equal(centralLot.remainingQty, 300);
    } finally {
      InventoryLot.findOne = origFindOne;
      InventoryLot.prototype.save = origProtoSave;
    }
  });

  await t.test('7. Business Profile Access Matrix gates Trade Orders cleanly', async () => {
    const tenantId = new mongoose.Types.ObjectId();
    const ownerId = new mongoose.Types.ObjectId();

    const ctxFor = (profileId) => {
      const preset = getBusinessProfilePreset(profileId);
      const ent = buildTenantEntitlements(profileId);
      return { ...preset, ...ent, businessProfile: profileId, profileLabel: preset.label };
    };

    const retailCtx = ctxFor('PHARMACY_RETAIL');
    const wholesaleCtx = ctxFor('PHARMA_WHOLESALE');
    const hybridCtx = ctxFor('PHARMACY_HYBRID');

    assert.equal((await resolveEffectiveModuleAccess(tenantId, ownerId, 'ADMIN', 'trade-orders', retailCtx)).access, 'HIDDEN');
    assert.equal((await resolveEffectiveModuleAccess(tenantId, ownerId, 'ADMIN', 'counter-billing', retailCtx)).access, 'FULL_ACCESS');

    assert.equal((await resolveEffectiveModuleAccess(tenantId, ownerId, 'ADMIN', 'trade-orders', wholesaleCtx)).access, 'FULL_ACCESS');
    assert.equal((await resolveEffectiveModuleAccess(tenantId, ownerId, 'ADMIN', 'counter-billing', wholesaleCtx)).access, 'HIDDEN');

    assert.equal((await resolveEffectiveModuleAccess(tenantId, ownerId, 'ADMIN', 'trade-orders', hybridCtx)).access, 'FULL_ACCESS');
    assert.equal((await resolveEffectiveModuleAccess(tenantId, ownerId, 'ADMIN', 'counter-billing', hybridCtx)).access, 'FULL_ACCESS');
  });
});
