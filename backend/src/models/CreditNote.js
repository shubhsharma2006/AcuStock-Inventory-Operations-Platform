/**
 * CreditNote Model — Statutory Indian GST Credit Note (Section 34 CGST Act)
 * ─────────────────────────────────────────────────────────────
 * Represents formal credit adjustments against issued commercial tax invoices.
 * Legally reverses output tax liability (CGST+SGST or IGST),
 * adjusts customer AR balance, and cross-references original invoice details.
 */

const mongoose = require('mongoose');
const tenantIsolationPlugin = require('../middleware/tenantIsolationPlugin');

const creditNoteItemSchema = new mongoose.Schema({
  productId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Item'
  },
  name: {
    type: String,
    required: true,
    trim: true
  },
  sku: {
    type: String,
    trim: true,
    default: ''
  },
  hsnCode: {
    type: String,
    trim: true,
    default: '8471'
  },
  quantity: {
    type: Number,
    required: true,
    min: 1
  },
  unitPrice: {
    type: Number,
    required: true,
    min: 0
  },
  taxableAmount: {
    type: Number,
    required: true,
    min: 0
  },
  gstRate: {
    type: Number,
    default: 18,
    min: 0
  },
  cgstAmount: {
    type: Number,
    default: 0
  },
  sgstAmount: {
    type: Number,
    default: 0
  },
  igstAmount: {
    type: Number,
    default: 0
  },
  total: {
    type: Number,
    required: true
  },
  // Pharmacy traceability & exact integer paise fields
  lotId: { type: mongoose.Schema.Types.ObjectId, ref: 'InventoryLot', default: null },
  batchNumber: { type: String, trim: true, uppercase: true, default: '' },
  dispenseMode: { type: String, enum: ['BOX', 'PACK', 'LOOSE', 'STANDARD'], default: 'STANDARD' },
  baseUnitsReturned: { type: Number, default: 0, min: 0 },
  disposition: {
    type: String,
    enum: ['RESTOCK', 'QUARANTINE', 'SCRAP', 'RETURN_TO_VENDOR', 'STANDARD'],
    default: 'STANDARD'
  },
  taxablePaise: { type: Number, default: 0, min: 0 },
  cgstPaise: { type: Number, default: 0, min: 0 },
  sgstPaise: { type: Number, default: 0, min: 0 },
  igstPaise: { type: Number, default: 0, min: 0 },
  costReversalPaise: { type: Number, default: 0, min: 0 },
  refundPaise: { type: Number, default: 0, min: 0 }
});

const creditNoteSchema = new mongoose.Schema({
  creditNoteNumber: {
    type: String,
    required: true,
    trim: true
  },
  returnChannel: {
    type: String,
    enum: ['COUNTER', 'TRADE'],
    default: 'TRADE',
    index: true
  },
  rmaId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'RMA',
    index: true
  },
  invoiceId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Invoice',
    required: true,
    index: true
  },
  originalInvoiceNumber: {
    type: String,
    required: true,
    trim: true
  },
  originalInvoiceDate: {
    type: Date
  },
  companyId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Company',
    required: function () { return this.returnChannel !== 'COUNTER'; },
    index: true
  },
  creditNoteDate: {
    type: Date,
    default: Date.now,
    required: true
  },
  reason: {
    type: String,
    trim: true,
    default: '01-Sales Return' // Standard GST Reason code
  },
  billingAddress: {
    name: { type: String, required: true },
    gstin: { type: String, trim: true, default: '' },
    state: { type: String, default: 'Maharashtra' },
    stateCode: { type: String, default: '27' },
    city: { type: String, default: '' },
    pincode: { type: String, default: '' }
  },
  items: [creditNoteItemSchema],
  financialSummary: {
    taxableAmount: { type: Number, required: true, default: 0 },
    cgst: { type: Number, default: 0 },
    sgst: { type: Number, default: 0 },
    igst: { type: Number, default: 0 },
    totalTax: { type: Number, default: 0 },
    roundOff: { type: Number, default: 0 },
    grandTotal: { type: Number, required: true, default: 0 },
    isInterState: { type: Boolean, default: false }
  },
  status: {
    type: String,
    enum: ['ISSUED', 'ALLOCATED', 'REFUNDED', 'VOID'],
    default: 'ISSUED',
    index: true
  },
  // Decoupled refund payout tracking (issuing CreditNote !== completing cash payout)
  appliedToDuePaise: { type: Number, min: 0 },
  payoutPaise: { type: Number, min: 0 },
  refundStatus: {
    type: String,
    enum: ['PENDING_PAYOUT', 'REFUNDED', 'APPLIED_TO_CREDIT'],
    default: 'PENDING_PAYOUT',
    index: true
  },
  refundMethod: {
    type: String,
    enum: ['CASH', 'UPI', 'CARD', 'BANK_TRANSFER', 'STORE_CREDIT', 'NONE'],
    default: 'NONE'
  },
  refundPaidAt: {
    type: Date,
    default: null
  },
  refundShiftId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'CashShift',
    default: null
  },
  totalsPaise: {
    taxablePaise: { type: Number, default: 0 },
    cgstPaise: { type: Number, default: 0 },
    sgstPaise: { type: Number, default: 0 },
    igstPaise: { type: Number, default: 0 },
    totalTaxPaise: { type: Number, default: 0 },
    grandTotalPaise: { type: Number, default: 0 },
    costReversalPaise: { type: Number, default: 0 },
    wasteLossPaise: { type: Number, default: 0 }
  },
  allocatedToInvoiceId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Invoice'
  },
  issuedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true
  },
  tenantId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Tenant',
    required: true,
    index: true
  }
}, {
  timestamps: true
});

creditNoteSchema.index({ tenantId: 1, creditNoteNumber: 1 }, { unique: true });
creditNoteSchema.index({ tenantId: 1, companyId: 1, creditNoteDate: -1 });

creditNoteSchema.plugin(tenantIsolationPlugin);

module.exports = mongoose.model('CreditNote', creditNoteSchema);

