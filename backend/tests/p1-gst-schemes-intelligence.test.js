'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  buildNicEInvoicePayload,
  buildGstr1Data,
  reconcileGstr2bEntries,
} = require('../src/services/gstComplianceService');
const {
  selectTradePriceRule,
  calculateTradeLinePaise,
} = require('../src/services/wholesaleService');

test('NIC Inv-1 v1.1 e-Invoice payload builds B2B Seller/Buyer/Item/Val details accurately', () => {
  const payload = buildNicEInvoicePayload(
    {
      invoiceNumber: 'INV-2026-0099',
      invoiceDate: '2026-12-24T00:00:00.000Z',
      billingAddress: { name: 'Apollo Meds', gstin: '27AAACR5055K1Z5', pincode: '400001' },
      financialSummary: { taxableAmount: 1000, cgst: 60, sgst: 60, igst: 0, roundOff: 0, grandTotal: 1120, isInterState: false },
      items: [{ name: 'Dolo 650', hsnCode: '3004', quantity: 10, unitPrice: 100, taxableAmount: 1000, taxRatePercent: 12, cgstAmount: 60, sgstAmount: 60, lineTotal: 1120 }],
    },
    { name: 'AcuStock Pharma Dist', gstin: '27AABCU9603R1ZM', address: { pincode: '400001' } },
    { name: 'Apollo Meds', gstin: '27AAACR5055K1Z5' }
  );

  assert.equal(payload.Version, '1.1');
  assert.equal(payload.TranDtls.SupTyp, 'B2B');
  assert.equal(payload.SellerDtls.Stcd, '27');
  assert.equal(payload.ItemList[0].HsnCd, '3004');
  assert.equal(payload.ValDtls.TotInvVal, 1120);
});

test('GSTR-1 export and GSTR-2B reconciliation classify B2B/B2CS/HSN and book mismatches', () => {
  const gstr1 = buildGstr1Data({
    sellerGstin: '27AABCU9603R1ZM',
    invoices: [
      {
        invoiceNumber: 'INV-1',
        invoiceDate: '2026-12-24',
        companyId: { name: 'MedPlus', gstin: '27AAACR5055K1Z5' },
        financialSummary: { taxableAmount: 1000, cgst: 60, sgst: 60, igst: 0, grandTotal: 1120 },
        items: [{ hsnCode: '3004', uom: 'STRIP', quantity: 10, taxableAmount: 1000, cgstAmount: 60, sgstAmount: 60, igstAmount: 0 }],
      },
      {
        invoiceNumber: 'POS-1',
        invoiceDate: '2026-12-24',
        billingAddress: { name: 'Walk-in' },
        financialSummary: { taxableAmount: 200, cgst: 12, sgst: 12, igst: 0, grandTotal: 224 },
        items: [{ hsnCode: '3004', uom: 'STRIP', quantity: 2, taxableAmount: 200, cgstAmount: 12, sgstAmount: 12, igstAmount: 0 }],
      },
    ],
    creditNotes: [],
  });

  assert.equal(gstr1.summary.b2bCount, 1);
  assert.equal(gstr1.summary.b2csCount, 1);
  assert.equal(gstr1.hsn[0].totalQty, 12);

  const recon = reconcileGstr2bEntries({
    vendorBills: [
      { supplierGstin: '27SUPP1', billNumber: 'SB-1', totalAmount: 1120 },
      { supplierGstin: '27SUPP2', billNumber: 'SB-2', totalAmount: 500 },
    ],
    gstr2bEntries: [
      { supplierGstin: '27SUPP1', invoiceNumber: 'SB-1', grandTotal: 1120 },
      { supplierGstin: '27SUPP2', invoiceNumber: 'SB-2', grandTotal: 650 },
      { supplierGstin: '27SUPP3', invoiceNumber: 'SB-3', grandTotal: 300 },
    ],
  });

  assert.equal(recon.summary.matchedCount, 1);
  assert.equal(recon.summary.mismatchCount, 1);
  assert.equal(recon.summary.missingInBooksCount, 1);
});

test('Pharma wholesale 10+1 scheme computes free bonus packs with zero taxable charge', () => {
  const rule = selectTradePriceRule({
    rules: [
      {
        _id: 'rule-10-plus-1',
        name: 'Monsoon 10+1',
        scope: 'TIER',
        priceTier: 'WHOLESALE_A',
        productId: 'prod-1',
        minPacks: 10,
        ptrPaise: 8000,
        schemeBuyPacks: 10,
        schemeFreePacks: 1,
        isActive: true,
      },
    ],
    priceTier: 'WHOLESALE_A',
    productId: 'prod-1',
    packsCount: 20,
    mrpPaise: 10000,
  });

  assert.equal(rule.packRateExGstPaise, 8000);
  assert.equal(rule.freePacks, 2);

  const line = calculateTradeLinePaise({
    packRateExGstPaise: rule.packRateExGstPaise,
    quantity: 20,
    freePacks: rule.freePacks,
    taxRatePercent: 12,
  });

  assert.equal(line.packsEquivalent, 20);
  assert.equal(line.freePacks, 2);
  assert.equal(line.totalDispatchPacks, 22);
  assert.equal(line.taxablePaise, 160000);
  assert.equal(line.lineTotalPaise, 179200);
});
