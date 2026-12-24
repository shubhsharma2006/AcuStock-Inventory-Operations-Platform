'use strict';

const crypto = require('node:crypto');
const Invoice = require('../models/Invoice');
const CreditNote = require('../models/CreditNote');
const VendorBill = require('../models/VendorBill');
const Tenant = require('../models/Tenant');
const AuditLog = require('../models/AuditLog');

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function stateCodeFromGstin(gstin, fallback = '27') {
  const s = String(gstin || '').trim();
  return /^\d{2}/.test(s) ? s.slice(0, 2) : fallback;
}

/**
 * Build NIC Inv-1 v1.1 e-Invoice JSON payload for an Invoice + Tenant + Buyer.
 */
function buildNicEInvoicePayload(invoice, tenant = {}, buyer = {}) {
  const sellerGstin = tenant?.gstin || tenant?.settings?.gstin || '27AABCU9603R1ZM';
  const buyerGstin = buyer?.gstin || invoice?.billingAddress?.gstin || 'URP';
  const isInterState = Boolean(invoice?.financialSummary?.isInterState);
  const items = Array.isArray(invoice?.items) ? invoice.items : [];

  const itemList = items.map((it, idx) => {
    const qty = Math.max(1, Number(it.quantity) || 1);
    const rate = Number(it.unitPrice) || 0;
    const assAmt = round2(it.taxableAmount ?? qty * rate);
    const gstRt = Number(it.taxRatePercent ?? 12);
    const cgstAmt = isInterState ? 0 : round2(it.cgstAmount ?? (assAmt * gstRt) / 200);
    const sgstAmt = isInterState ? 0 : round2(it.sgstAmount ?? (assAmt * gstRt) / 200);
    const igstAmt = isInterState ? round2(it.igstAmount ?? (assAmt * gstRt) / 100) : 0;

    return {
      SlNo: String(idx + 1),
      PrdDesc: it.name || 'Goods',
      IsServc: 'N',
      HsnCd: String(it.hsnCode || '3004'),
      BchDtls: it.batchNumber ? { Nm: it.batchNumber, ExpDt: it.expiryDate ? new Date(it.expiryDate).toISOString().slice(0, 10) : undefined } : undefined,
      Qty: qty,
      Unit: String(it.uom || 'PCS').toUpperCase().slice(0, 8),
      UnitPrice: round2(rate),
      TotAmt: round2(qty * rate),
      AssAmt: assAmt,
      GstRt: gstRt,
      CgstAmt: cgstAmt,
      SgstAmt: sgstAmt,
      IgstAmt: igstAmt,
      TotItemVal: round2(it.lineTotal ?? assAmt + cgstAmt + sgstAmt + igstAmt),
    };
  });

  const summary = invoice?.financialSummary || {};
  return {
    Version: '1.1',
    TranDtls: {
      TaxSch: 'GST',
      SupTyp: buyerGstin !== 'URP' ? 'B2B' : 'B2C',
      RegRev: 'N',
      IgstOnIntra: 'N',
    },
    DocDtls: {
      Typ: 'INV',
      No: String(invoice?.invoiceNumber || ''),
      Dt: new Date(invoice?.invoiceDate || Date.now()).toLocaleDateString('en-GB'),
    },
    SellerDtls: {
      Gstin: sellerGstin,
      LglNm: tenant?.name || 'AcuStock Tenant',
      Addr1: tenant?.address?.street || 'Registered Office',
      Loc: tenant?.address?.city || 'Mumbai',
      Pin: Number(tenant?.address?.pincode) || 400001,
      Stcd: stateCodeFromGstin(sellerGstin, '27'),
    },
    BuyerDtls: {
      Gstin: buyerGstin,
      LglNm: buyer?.name || invoice?.billingAddress?.name || 'Buyer',
      Pos: stateCodeFromGstin(buyerGstin, stateCodeFromGstin(sellerGstin, '27')),
      Addr1: invoice?.billingAddress?.street || 'Buyer Address',
      Loc: invoice?.billingAddress?.city || 'Mumbai',
      Pin: Number(invoice?.billingAddress?.pincode) || 400001,
      Stcd: stateCodeFromGstin(buyerGstin, stateCodeFromGstin(sellerGstin, '27')),
    },
    ItemList: itemList,
    ValDtls: {
      AssVal: round2(summary.taxableAmount),
      CgstVal: round2(summary.cgst),
      SgstVal: round2(summary.sgst),
      IgstVal: round2(summary.igst),
      RndOffAmt: round2(summary.roundOff),
      TotInvVal: round2(summary.grandTotal),
    },
  };
}

/**
 * Generate IRN & Signed QR via configured GSP or deterministic sandbox fallback.
 */
async function generateEInvoiceIrn({ tenantId, invoiceId, userId }) {
  const [invoice, tenant] = await Promise.all([
    Invoice.findOne({ _id: invoiceId, tenantId }).populate('companyId'),
    Tenant.findById(tenantId).lean(),
  ]);
  if (!invoice) {
    throw Object.assign(new Error('Invoice not found'), { statusCode: 404 });
  }
  if (invoice.eInvoice?.irn && ['GENERATED', 'SANDBOX'].includes(invoice.eInvoice.status)) {
    return { invoice, nicPayload: buildNicEInvoicePayload(invoice, tenant, invoice.companyId), alreadyGenerated: true };
  }

  const nicPayload = buildNicEInvoicePayload(invoice, tenant, invoice.companyId);
  const gspUrl = process.env.GSP_API_URL;
  let eInvoiceData;

  if (gspUrl && process.env.GSP_CLIENT_ID && process.env.GSP_CLIENT_SECRET) {
    const response = await fetch(gspUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Client-Id': process.env.GSP_CLIENT_ID,
        'X-Client-Secret': process.env.GSP_CLIENT_SECRET,
      },
      body: JSON.stringify(nicPayload),
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) {
      throw Object.assign(new Error(`GSP e-Invoice API failed (${response.status})`), { statusCode: 502 });
    }
    const gspJson = await response.json();
    eInvoiceData = {
      irn: gspJson.Irn || gspJson.irn,
      ackNo: String(gspJson.AckNo || gspJson.ackNo || ''),
      ackDate: gspJson.AckDt ? new Date(gspJson.AckDt) : new Date(),
      signedQrCode: gspJson.SignedQRCode || gspJson.signedQrCode || '',
      status: 'GENERATED',
      provider: 'GSP_LIVE',
    };
  } else {
    const irnHash = crypto
      .createHash('sha256')
      .update(`${nicPayload.SellerDtls.Gstin}|${nicPayload.DocDtls.No}|${nicPayload.DocDtls.Dt}`)
      .digest('hex');
    const ackNo = String(Date.now()).slice(-12);
    eInvoiceData = {
      irn: irnHash,
      ackNo,
      ackDate: new Date(),
      signedQrCode: `SANDBOX-QR:${irnHash.slice(0, 24)}:${nicPayload.ValDtls.TotInvVal}`,
      status: 'SANDBOX',
      provider: 'NIC_SANDBOX_FALLBACK',
    };
  }

  invoice.eInvoice = eInvoiceData;
  await invoice.save();

  await AuditLog.create({
    action: 'EINVOICE_IRN_GENERATED',
    performedBy: userId,
    tenantId,
    details: { invoiceId: invoice._id, invoiceNumber: invoice.invoiceNumber, irn: eInvoiceData.irn, status: eInvoiceData.status },
  }).catch(() => {});

  return { invoice, nicPayload, alreadyGenerated: false };
}

/**
 * Pure GSTR-1 aggregator from Invoices + CreditNotes.
 */
function buildGstr1Data({ invoices = [], creditNotes = [], sellerGstin = '' }) {
  const b2b = [];
  const b2cs = [];
  const cdnr = [];
  const hsnMap = new Map();

  for (const inv of invoices) {
    if (inv.status === 'CANCELLED') continue;
    const gstin = inv.companyId?.gstin || inv.billingAddress?.gstin || '';
    const summary = inv.financialSummary || {};
    const entry = {
      invoiceNumber: inv.invoiceNumber,
      invoiceDate: inv.invoiceDate,
      buyerName: inv.companyId?.name || inv.billingAddress?.name || 'Customer',
      buyerGstin: gstin || null,
      taxableAmount: round2(summary.taxableAmount),
      cgst: round2(summary.cgst),
      sgst: round2(summary.sgst),
      igst: round2(summary.igst),
      grandTotal: round2(summary.grandTotal),
      irn: inv.eInvoice?.irn || null,
    };

    if (gstin && gstin.length === 15) {
      b2b.push(entry);
    } else {
      b2cs.push(entry);
    }

    for (const it of inv.items || []) {
      const hsn = String(it.hsnCode || '3004');
      const rec = hsnMap.get(hsn) || { hsnCode: hsn, uom: it.uom || 'PCS', totalQty: 0, taxableValue: 0, cgst: 0, sgst: 0, igst: 0 };
      rec.totalQty += Number(it.quantity) || 0;
      rec.taxableValue = round2(rec.taxableValue + (Number(it.taxableAmount) || 0));
      rec.cgst = round2(rec.cgst + (Number(it.cgstAmount) || 0));
      rec.sgst = round2(rec.sgst + (Number(it.sgstAmount) || 0));
      rec.igst = round2(rec.igst + (Number(it.igstAmount) || 0));
      hsnMap.set(hsn, rec);
    }
  }

  for (const cn of creditNotes) {
    cdnr.push({
      creditNoteNumber: cn.creditNoteNumber || String(cn._id),
      issueDate: cn.createdAt,
      refundPaise: cn.refundPaise || 0,
      taxablePaise: cn.taxablePaise || 0,
      cgstPaise: cn.cgstPaise || 0,
      sgstPaise: cn.sgstPaise || 0,
      igstPaise: cn.igstPaise || 0,
    });
  }

  return {
    gstin: sellerGstin,
    summary: {
      b2bCount: b2b.length,
      b2csCount: b2cs.length,
      cdnrCount: cdnr.length,
      hsnCount: hsnMap.size,
    },
    b2b,
    b2cs,
    cdnr,
    hsn: [...hsnMap.values()],
  };
}

async function getGstr1Export({ tenantId, fromDate, toDate }) {
  const dateFilter = {};
  if (fromDate) dateFilter.$gte = new Date(fromDate);
  if (toDate) dateFilter.$lte = new Date(toDate);

  const invQuery = { tenantId };
  const cnQuery = { tenantId };
  if (Object.keys(dateFilter).length) {
    invQuery.invoiceDate = dateFilter;
    cnQuery.createdAt = dateFilter;
  }

  const [tenant, invoices, creditNotes] = await Promise.all([
    Tenant.findById(tenantId).select('gstin settings').read('secondaryPreferred').lean(),
    Invoice.find(invQuery).populate('companyId', 'name gstin').read('secondaryPreferred').lean(),
    CreditNote.find(cnQuery).read('secondaryPreferred').lean(),
  ]);

  return buildGstr1Data({
    invoices,
    creditNotes,
    sellerGstin: tenant?.gstin || tenant?.settings?.gstin || '',
  });
}

/**
 * Pure GSTR-2B reconciliation matching uploaded supplier portal entries against VendorBills.
 */
function reconcileGstr2bEntries({ vendorBills = [], gstr2bEntries = [] }) {
  const billByKey = new Map();
  for (const bill of vendorBills) {
    if (bill.status === 'CANCELLED') continue;
    const gstin = String(bill.supplierId?.gstin || bill.supplierGstin || '').toUpperCase().trim();
    const invNo = String(bill.billNumber || bill.supplierInvoiceNumber || '').toUpperCase().trim();
    if (!invNo) continue;
    billByKey.set(`${gstin}|${invNo}`, bill);
  }

  const matched = [];
  const mismatched = [];
  const missingInBooks = [];

  for (const entry of gstr2bEntries) {
    const gstin = String(entry.supplierGstin || '').toUpperCase().trim();
    const invNo = String(entry.invoiceNumber || '').toUpperCase().trim();
    const key = `${gstin}|${invNo}`;
    const bill = billByKey.get(key);
    if (!bill) {
      missingInBooks.push(entry);
      continue;
    }
    const bookTotal = round2(bill.totalAmount ?? bill.grandTotal ?? 0);
    const portalTotal = round2(entry.grandTotal ?? 0);
    if (Math.abs(bookTotal - portalTotal) <= 1) {
      matched.push({ invoiceNumber: invNo, supplierGstin: gstin, bookTotal, portalTotal });
    } else {
      mismatched.push({ invoiceNumber: invNo, supplierGstin: gstin, bookTotal, portalTotal, diff: round2(portalTotal - bookTotal) });
    }
  }

  return {
    summary: {
      matchedCount: matched.length,
      mismatchCount: mismatched.length,
      missingInBooksCount: missingInBooks.length,
    },
    matched,
    mismatched,
    missingInBooks,
  };
}

module.exports = {
  buildNicEInvoicePayload,
  generateEInvoiceIrn,
  buildGstr1Data,
  getGstr1Export,
  reconcileGstr2bEntries,
};
