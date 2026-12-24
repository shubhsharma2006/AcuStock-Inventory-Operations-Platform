'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const VendorBill = require('../src/models/VendorBill');
const InventoryLot = require('../src/models/InventoryLot');
const ImportHistory = require('../src/models/ImportHistory');
const StockLedger = require('../src/models/StockLedger');
const RMA = require('../src/models/RMA');
const StockReservation = require('../src/models/StockReservation');
const SupplierCatalogMapping = require('../src/models/SupplierCatalogMapping');
const {
  calculateSupplierPurchaseCost,
  parseCsvRows,
  parseExpiryDateFlexible,
  rollbackStockInImport,
} = require('../src/services/pharmacyImportService');

test('AcuStock Pharmacy Phase 2B — Supplier Cost Allocation, CSV Mapping & Safe Rollback', async (t) => {
  await t.test('1. Free bonus quantity allocates ex-GST cost across paid + free units (10 paid @ ₹100 + 2 free = ₹83.33/strip)', () => {
    const res = calculateSupplierPurchaseCost({
      paidPacks: 10,
      freeBonusPacks: 2,
      physicalPacksReceived: 12,
      unitsPerPack: 10,
      billedRateExGstPaisePerPack: 10000, // ₹100.00 ex-GST
      purchaseDiscountPercent: 0,
      gstRatePercent: 12,
      taxCreditEligible: true,
    });

    // Recoverable GST (₹120 = 12000 paise) must NOT enter inventory cost
    assert.equal(res.netPayableExGstPaise, 100000);
    assert.equal(res.totalInputGstPaise, 12000);
    assert.equal(res.batchTotalCostPaise, 100000);
    assert.equal(res.packCostPaise, 8333, 'Effective strip cost across 12 strips must be 8333 paise');
    assert.equal(res.unitCostBasePaise, 833);
    assert.equal(res.costRemainderPaise, 40);
    assert.equal(res.unitCostBasePaise * res.physicalBaseUnits + res.costRemainderPaise, res.batchTotalCostPaise);
  });

  await t.test('2. Shortage with free bonus: CLAIMABLE_SHORTAGE vs ABSORBED_BY_BUSINESS cost allocation', () => {
    // 10 paid + 2 free = 12 expected; 11 physically received (1 short)
    const claimable = calculateSupplierPurchaseCost({
      paidPacks: 10,
      freeBonusPacks: 2,
      physicalPacksReceived: 11,
      unitsPerPack: 10,
      billedRateExGstPaisePerPack: 10000,
      gstRatePercent: 12,
      taxCreditEligible: true,
      shortagePolicy: 'CLAIMABLE_SHORTAGE',
    });

    assert.equal(claimable.shortageBaseUnits, 10);
    assert.equal(claimable.batchTotalCostPaise, 91667);
    assert.equal(claimable.shortageClaimPaise, 8333);
    assert.equal(claimable.packCostPaise, 8333);

    const absorbed = calculateSupplierPurchaseCost({
      paidPacks: 10,
      freeBonusPacks: 2,
      physicalPacksReceived: 11,
      unitsPerPack: 10,
      billedRateExGstPaisePerPack: 10000,
      gstRatePercent: 12,
      taxCreditEligible: true,
      shortagePolicy: 'ABSORBED_BY_BUSINESS',
    });

    assert.equal(absorbed.shortageBaseUnits, 10);
    assert.equal(absorbed.shortageClaimPaise, 0);
    assert.equal(absorbed.batchTotalCostPaise, 100000);
    assert.equal(absorbed.packCostPaise, 9091, 'Absorbed shortage spreads ₹1000 across 11 strips = ₹90.91');
  });

  await t.test('3. CSV parser & MM/YY expiry parser handle quoted values cleanly', () => {
    const csv = 'supplier_sku,item_name,batch,exp,qty,free,physical_qty,mrp,rate\nSUP-P500,"Paracetamol 500mg, Tab",B01,12/28,10,2,11,100,80';
    const parsed = parseCsvRows(csv);
    assert.equal(parsed.rows.length, 1);
    assert.equal(parsed.rows[0].raw.item_name, 'Paracetamol 500mg, Tab');

    const exp = parseExpiryDateFlexible('12/28');
    assert.equal(exp.getUTCFullYear(), 2028);
    assert.equal(exp.getUTCMonth(), 11); // December
    assert.equal(exp.getUTCDate(), 31);
  });

  await t.test('4. VendorBill supports direct pharmacy import (optional purchaseOrderId) & normalizes supplier invoice number', () => {
    const bill = new VendorBill({
      billNumber: 'VB-20261208-001',
      vendorInvoiceNumber: ' sup-inv-42 ',
      supplierId: new mongoose.Types.ObjectId(),
      dueDate: new Date(Date.now() + 30 * 86400000),
      financialSummary: { taxableAmount: 1000, grandTotal: 1120, amountDue: 1120 },
      tenantId: new mongoose.Types.ObjectId(),
    });
    assert.equal(bill.validateSync(), undefined);
    assert.equal(bill.vendorInvoiceNumberNormalized, 'SUP-INV-42');

    const dupIdx = VendorBill.schema.indexes().find(
      ([fields]) => fields.tenantId === 1 && fields.supplierId === 1 && fields.vendorInvoiceNumberNormalized === 1
    );
    assert.ok(dupIdx && dupIdx[1].unique === true, 'Duplicate supplier invoice partial unique index must exist');
  });

  await t.test('5. SupplierCatalogMapping schema enforces tenant+supplierKey+externalCodeKey uniqueness', () => {
    const mapIdx = SupplierCatalogMapping.schema.indexes().find(
      ([fields]) => fields.tenantId === 1 && fields.supplierKey === 1 && fields.externalCodeKey === 1
    );
    assert.ok(mapIdx && mapIdx[1].unique === true);
  });

  await t.test('6. Rollback blocks when remainingQty === initialQty after a sale + return (StockLedger history guard)', async () => {
    const tenantId = new mongoose.Types.ObjectId();
    const userId = new mongoose.Types.ObjectId();
    const lotId = new mongoose.Types.ObjectId();
    const importId = new mongoose.Types.ObjectId();

    const mockImport = new ImportHistory({
      _id: importId,
      importNumber: 'IMP-2B-01',
      tenantId,
      entityType: 'STOCK_IN',
      originalFileName: 'inv.csv',
      importedRecordIds: [lotId],
      createdBy: userId,
    });

    const mockLot = new InventoryLot({
      _id: lotId,
      lotNumber: 'LOT-2B-01',
      productId: new mongoose.Types.ObjectId(),
      initialQty: 100,
      remainingQty: 100, // Back to 100 after 10 sold + 10 returned!
      physicalOnHandQty: 100,
      expiryDate: new Date(Date.now() + 86400000 * 90),
      tenantId,
    });

    const origImpFindOne = ImportHistory.findOne;
    const origLotFind = InventoryLot.find;
    const origLedgerCount = StockLedger.countDocuments;
    const origRmaCount = RMA.countDocuments;
    const origResvCount = StockReservation.countDocuments;

    ImportHistory.findOne = () => ({ session: async () => mockImport });
    InventoryLot.find = () => ({ session: async () => [mockLot] });
    // Simulate downstream OUT/IN ledger entries existing even though remainingQty === initialQty
    let countCall = 0;
    StockLedger.countDocuments = () => ({
      session: async () => {
        countCall += 1;
        return countCall === 1 ? 1 : 3; // 1 downstream OUT, 3 total ledgers
      },
    });
    RMA.countDocuments = () => ({ session: async () => 1 });
    StockReservation.countDocuments = () => ({ session: async () => 0 });

    try {
      await assert.rejects(
        () => rollbackStockInImport({ tenantId, importId, userId, session: {} }),
        (err) => err.statusCode === 409 && /downstream sales, returns/.test(err.message)
      );
    } finally {
      ImportHistory.findOne = origImpFindOne;
      InventoryLot.find = origLotFind;
      StockLedger.countDocuments = origLedgerCount;
      RMA.countDocuments = origRmaCount;
      StockReservation.countDocuments = origResvCount;
    }
  });

  await t.test('7. Clean compensating rollback zeroes lot stock, voids unpaid VendorBill, and writes ADJUSTMENT_OUT ledger', async () => {
    const tenantId = new mongoose.Types.ObjectId();
    const userId = new mongoose.Types.ObjectId();
    const lotId = new mongoose.Types.ObjectId();
    const importId = new mongoose.Types.ObjectId();
    const billId = new mongoose.Types.ObjectId();

    const mockImport = new ImportHistory({
      _id: importId,
      importNumber: 'IMP-2B-02',
      tenantId,
      entityType: 'STOCK_IN',
      originalFileName: 'inv.csv',
      importedRecordIds: [lotId],
      linkedVendorBillId: billId,
      createdBy: userId,
    });
    mockImport.save = async () => mockImport;

    const mockLot = new InventoryLot({
      _id: lotId,
      lotNumber: 'LOT-2B-02',
      productId: new mongoose.Types.ObjectId(),
      initialQty: 100,
      remainingQty: 100,
      physicalOnHandQty: 100,
      unitsPerPack: 10,
      packsPerBox: 10,
      sealedPacks: 10,
      sellablePackState: { sealedBoxes: 0, sealedPacks: 10, looseUnits: 0 },
      expiryDate: new Date(Date.now() + 86400000 * 90),
      tenantId,
    });
    mockLot.save = async () => mockLot;

    const mockBill = new VendorBill({
      _id: billId,
      billNumber: 'VB-2B-02',
      vendorInvoiceNumber: 'V-999',
      supplierId: new mongoose.Types.ObjectId(),
      dueDate: new Date(Date.now() + 86400000 * 30),
      financialSummary: { taxableAmount: 800, grandTotal: 896, amountPaid: 0, amountDue: 896 },
      tenantId,
    });
    mockBill.save = async () => mockBill;

    const createdLedgers = [];
    const origImpFindOne = ImportHistory.findOne;
    const origLotFind = InventoryLot.find;
    const origBillFindOne = VendorBill.findOne;
    const origLedgerCount = StockLedger.countDocuments;
    const origLedgerCreate = StockLedger.create;
    const origRmaCount = RMA.countDocuments;
    const origResvCount = StockReservation.countDocuments;

    ImportHistory.findOne = () => ({ session: async () => mockImport });
    InventoryLot.find = () => ({ session: async () => [mockLot] });
    VendorBill.findOne = () => ({ session: async () => mockBill });
    let countCall = 0;
    StockLedger.countDocuments = () => ({
      session: async () => {
        countCall += 1;
        return countCall === 1 ? 0 : 1; // 0 downstream, 1 original IN
      },
    });
    RMA.countDocuments = () => ({ session: async () => 0 });
    StockReservation.countDocuments = () => ({ session: async () => 0 });
    StockLedger.create = async (docs) => {
      createdLedgers.push(...docs);
      return docs;
    };

    try {
      const res = await rollbackStockInImport({ tenantId, importId, userId, session: {} });
      assert.equal(res.rolledBackCount, 1);
      assert.equal(mockLot.remainingQty, 0);
      assert.equal(mockLot.physicalOnHandQty, 0);
      assert.equal(mockLot.status, 'BLOCKED');
      assert.equal(mockBill.status, 'CANCELLED');
      assert.equal(mockBill.financialSummary.amountDue, 0);
      assert.equal(mockImport.status, 'ROLLED_BACK');
      assert.equal(createdLedgers.length, 1);
      assert.equal(createdLedgers[0].type, 'ADJUSTMENT_OUT');
      assert.equal(createdLedgers[0].quantity, 100);
    } finally {
      ImportHistory.findOne = origImpFindOne;
      InventoryLot.find = origLotFind;
      VendorBill.findOne = origBillFindOne;
      StockLedger.countDocuments = origLedgerCount;
      StockLedger.create = origLedgerCreate;
      RMA.countDocuments = origRmaCount;
      StockReservation.countDocuments = origResvCount;
    }
  });
});
