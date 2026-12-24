'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const User = require('../src/models/User');
const Invoice = require('../src/models/Invoice');
const InventoryLot = require('../src/models/InventoryLot');
const Item = require('../src/models/Item');
const RMA = require('../src/models/RMA');
const CreditNote = require('../src/models/CreditNote');
const {
  assertPharmacistAuthorization,
  allocateReturnPaise,
  executeCounterReturn,
} = require('../src/services/returnService');

test('AcuStock Pharmacy Phase 2C — Returns, Pharmacist Security & GST Rounding', async (t) => {
  await t.test('1. Deterministic GST component rounding keeps Refund === Taxable + CGST + SGST across 3 partial returns of ₹100', () => {
    const line = {
      name: 'Sample Tab 100mg',
      baseUnitsDeducted: 3,
      taxablePaise: 8928,
      cgstPaise: 536,
      sgstPaise: 536,
      igstPaise: 0,
      costPaise: 6000,
      lineTotalPaise: 10000,
      returnedBaseUnits: 0,
      refundedPaise: 0,
      refundedTaxablePaise: 0,
      refundedCgstPaise: 0,
      refundedSgstPaise: 0,
      refundedIgstPaise: 0,
      refundedCostPaise: 0,
    };

    const cnList = [];
    for (let i = 0; i < 3; i += 1) {
      const alloc = allocateReturnPaise(line, 1);
      assert.equal(
        alloc.refundPaise,
        alloc.taxablePaise + alloc.cgstPaise + alloc.sgstPaise + alloc.igstPaise,
        `Return #${i + 1} component sum must strictly equal refundPaise`
      );
      cnList.push(alloc);

      line.returnedBaseUnits += 1;
      line.refundedPaise += alloc.refundPaise;
      line.refundedTaxablePaise += alloc.taxablePaise;
      line.refundedCgstPaise += alloc.cgstPaise;
      line.refundedSgstPaise += alloc.sgstPaise;
      line.refundedIgstPaise += alloc.igstPaise;
      line.refundedCostPaise += alloc.costReversalPaise;
    }

    assert.deepEqual(
      cnList.map((c) => c.refundPaise),
      [3333, 3333, 3334],
      '3 partial returns must allocate 3333 + 3333 + 3334 = 10000 paise'
    );
    assert.equal(line.refundedPaise, 10000);
    assert.equal(line.refundedTaxablePaise, 8928);
    assert.equal(line.refundedCgstPaise, 536);
    assert.equal(line.refundedSgstPaise, 536);
    assert.equal(line.refundedCostPaise, 6000);

    // 4th return must be rejected cleanly
    assert.throws(
      () => allocateReturnPaise(line, 1),
      (err) => err.statusCode === 400 && err.code === 'OVER_RETURN_REJECTED'
    );
  });

  await t.test('2. Pharmacist authorization rejects ADMIN without pharmacist credential, expired licenses, and cross-tenant callers', () => {
    const tenantA = new mongoose.Types.ObjectId();
    const tenantB = new mongoose.Types.ObjectId();

    const adminOnly = new User({
      name: 'Shop Owner',
      email: 'owner@shop.com',
      password: 'Password123',
      role: 'ADMIN',
      tenantId: tenantA,
      pharmacyCredentials: { isLicensedPharmacist: false },
    });
    assert.throws(
      () => assertPharmacistAuthorization(adminOnly, tenantA),
      (err) => err.statusCode === 403 && err.code === 'PHARMACIST_APPROVAL_REQUIRED'
    );

    const expiredPharm = new User({
      name: 'Expired Pharm',
      email: 'exp@shop.com',
      password: 'Password123',
      role: 'MANAGER',
      tenantId: tenantA,
      pharmacyCredentials: {
        isLicensedPharmacist: true,
        registrationNumber: 'PH-1234',
        licenseValidUntil: new Date(Date.now() - 86400000),
      },
    });
    assert.throws(
      () => assertPharmacistAuthorization(expiredPharm, tenantA),
      (err) => err.statusCode === 403 && err.code === 'PHARMACIST_LICENSE_EXPIRED'
    );

    const crossTenantPharm = new User({
      name: 'Other Pharm',
      email: 'other@shop.com',
      password: 'Password123',
      role: 'MANAGER',
      tenantId: tenantB,
      pharmacyCredentials: {
        isLicensedPharmacist: true,
        registrationNumber: 'PH-5678',
        licenseValidUntil: new Date(Date.now() + 86400000 * 365),
      },
    });
    assert.throws(
      () => assertPharmacistAuthorization(crossTenantPharm, tenantA),
      (err) => err.statusCode === 403
    );

    const validPharm = new User({
      name: 'Licensed Pharm',
      email: 'pharm@shop.com',
      password: 'Password123',
      role: 'MANAGER',
      tenantId: tenantA,
      pharmacyCredentials: {
        isLicensedPharmacist: true,
        registrationNumber: 'PH-9999',
        licenseValidUntil: new Date(Date.now() + 86400000 * 365),
      },
    });
    assert.equal(assertPharmacistAuthorization(validPharm, tenantA), validPharm._id);
  });

  await t.test('3. Walk-in RMA & CreditNote support COUNTER channel without companyId while TRADE requires companyId', () => {
    const tenantId = new mongoose.Types.ObjectId();
    const userId = new mongoose.Types.ObjectId();
    const invId = new mongoose.Types.ObjectId();

    const counterRma = new RMA({
      rmaNumber: 'RMA-2C-001',
      returnChannel: 'COUNTER',
      invoiceId: invId,
      reason: 'CUSTOMER_CANCELLATION',
      items: [{ productId: new mongoose.Types.ObjectId(), name: 'Med', quantityRequested: 1, unitPrice: 10 }],
      tenantId,
    });
    assert.equal(counterRma.validateSync(), undefined);

    const counterCn = new CreditNote({
      creditNoteNumber: 'CN-2C-001',
      returnChannel: 'COUNTER',
      invoiceId: invId,
      originalInvoiceNumber: 'CB-1',
      billingAddress: { name: 'Walk-in' },
      financialSummary: { taxableAmount: 10, grandTotal: 10 },
      issuedBy: userId,
      tenantId,
    });
    assert.equal(counterCn.validateSync(), undefined);

    const tradeCn = new CreditNote({
      creditNoteNumber: 'CN-2C-002',
      returnChannel: 'TRADE',
      invoiceId: invId,
      originalInvoiceNumber: 'INV-1',
      billingAddress: { name: 'Buyer' },
      financialSummary: { taxableAmount: 10, grandTotal: 10 },
      issuedBy: userId,
      tenantId,
    });
    assert.ok(tradeCn.validateSync()?.errors?.companyId, 'TRADE credit note must require companyId');
  });

  await t.test('4. Concurrent return conflict (409) & unsafe cold-chain restock rejection (400)', async () => {
    const tenantId = new mongoose.Types.ObjectId();
    const productId = new mongoose.Types.ObjectId();
    const lotId = new mongoose.Types.ObjectId();
    const lineId = new mongoose.Types.ObjectId();

    const pharmacist = new User({
      name: 'Licensed Pharm',
      email: 'p@shop.com',
      password: 'Password123',
      role: 'MANAGER',
      tenantId,
      pharmacyCredentials: {
        isLicensedPharmacist: true,
        licenseValidUntil: new Date(Date.now() + 86400000 * 30),
      },
    });

    const mockInv = new Invoice({
      invoiceNumber: 'CB-2C-99',
      saleChannel: 'COUNTER',
      dueDate: new Date(),
      billingAddress: { name: 'Walk-in' },
      items: [{
        _id: lineId,
        productId,
        lotId,
        batchNumber: 'B1',
        name: 'Insulin Vial',
        quantity: 2,
        unitPrice: 100,
        baseUnitsDeducted: 2,
        lineTotalPaise: 20000,
        taxablePaise: 20000,
        costPaise: 12000,
      }],
      createdBy: pharmacist._id,
      tenantId,
    });

    const mockColdItem = new Item({
      _id: productId,
      name: 'Insulin Vial',
      verticalData: { storageCondition: 'COLD_CHAIN', unitsPerPack: 1 },
      tenantId,
    });

    const mockLot = new InventoryLot({
      _id: lotId,
      lotNumber: 'B1',
      productId,
      initialQty: 10,
      remainingQty: 8,
      physicalOnHandQty: 8,
      expiryDate: new Date(Date.now() + 86400000 * 60),
      tenantId,
    });

    const origInvFindOne = Invoice.findOne;
    const origInvFindUpdate = Invoice.findOneAndUpdate;
    const origItemFindOne = Item.findOne;
    const origLotFindOne = InventoryLot.findOne;

    Invoice.findOne = () => ({ session: async () => mockInv });
    Item.findOne = () => ({ session: async () => mockColdItem });
    InventoryLot.findOne = () => ({ session: async () => mockLot });

    try {
      // Cold-chain item cannot be RESTOCKED
      await assert.rejects(
        () => executeCounterReturn({
          tenantId,
          user: pharmacist,
          userRole: 'MANAGER',
          payload: {
            invoiceId: mockInv._id,
            packagingIntact: true,
            coldChainMaintained: true,
            lines: [{ invoiceItemId: lineId, returnQty: 1, requestedDisposition: 'RESTOCK' }],
          },
          session: {},
        }),
        (err) => err.statusCode === 400 && err.code === 'UNSAFE_RESTOCK_BLOCKED'
      );

      // Concurrent return simulation: findOneAndUpdate returns null because another counter won the race
      Invoice.findOneAndUpdate = async () => null;
      await assert.rejects(
        () => executeCounterReturn({
          tenantId,
          user: pharmacist,
          userRole: 'MANAGER',
          payload: {
            invoiceId: mockInv._id,
            lines: [{ invoiceItemId: lineId, returnQty: 1, requestedDisposition: 'QUARANTINE' }],
          },
          session: {},
        }),
        (err) => err.statusCode === 409
      );
    } finally {
      Invoice.findOne = origInvFindOne;
      Invoice.findOneAndUpdate = origInvFindUpdate;
      Item.findOne = origItemFindOne;
      InventoryLot.findOne = origLotFindOne;
    }
  });
});
