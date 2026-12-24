/**
 * Invoice Model — Commercial GST Tax Invoice & Accounts Receivable
 * ─────────────────────────────────────────────────────────────
 * Represents legally compliant B2B/B2C tax invoices with state-aware
 * Indian GST calculations, E-Way Bill details, and payment reconciliation.
 */

const mongoose = require('mongoose');
const tenantIsolationPlugin = require('../middleware/tenantIsolationPlugin');

const invoiceItemSchema = new mongoose.Schema({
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
  uom: {
    type: String,
    trim: true,
    default: 'PCS'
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
  discountPercent: {
    type: Number,
    default: 0,
    min: 0,
    max: 100
  },
  taxRatePercent: {
    type: Number,
    default: 18,
    min: 0,
    max: 28
  },
  taxableAmount: {
    type: Number,
    default: 0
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
  lineTotal: {
    type: Number,
    default: 0
  },
  // Pharmacy / Lot Traceability & Integer Paise Snapshots
  lotId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'InventoryLot',
    default: null
  },
  batchNumber: {
    type: String,
    trim: true,
    default: ''
  },
  expiryDate: {
    type: Date,
    default: null
  },
  dispenseMode: {
    type: String,
    enum: ['BOX', 'PACK', 'LOOSE', 'STANDARD'],
    default: 'STANDARD'
  },
  baseUnitsDeducted: {
    type: Number,
    min: 0,
    default: 0
  },
  mrpPaise: { type: Number, default: 0 },
  unitSellingPaise: { type: Number, default: 0 },
  discountPaise: { type: Number, default: 0 },
  taxablePaise: { type: Number, default: 0 },
  cgstPaise: { type: Number, default: 0 },
  sgstPaise: { type: Number, default: 0 },
  igstPaise: { type: Number, default: 0 },
  costPaise: { type: Number, default: 0 },
  grossProfitPaise: { type: Number, default: 0 },
  lineTotalPaise: { type: Number, default: 0 },
  // Atomic cumulative return tracking per line (prevents concurrent over-refunds)
  returnedBaseUnits: { type: Number, default: 0, min: 0 },
  refundedPaise: { type: Number, default: 0, min: 0 },
  refundedTaxablePaise: { type: Number, default: 0, min: 0 },
  refundedCgstPaise: { type: Number, default: 0, min: 0 },
  refundedSgstPaise: { type: Number, default: 0, min: 0 },
  refundedIgstPaise: { type: Number, default: 0, min: 0 },
  refundedCostPaise: { type: Number, default: 0, min: 0 }
}, { _id: true });

const invoiceSchema = new mongoose.Schema({
  invoiceNumber: {
    type: String,
    required: true,
    trim: true,
    uppercase: true
  },
  salesOrderId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'SalesOrder',
    default: null
  },
  dealId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'CrmDeal',
    default: null
  },
  saleChannel: {
    type: String,
    enum: ['COUNTER', 'TRADE'],
    default: 'TRADE',
    index: true
  },
  prescriptionVerification: {
    verifiedBy: {type: mongoose.Schema.Types.ObjectId, ref:'User'},
    verifiedAt: Date,
  },
  shiftId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'CashShift',
    default: null,
    index: true
  },
  counterCode: {
    type: String,
    trim: true,
    uppercase: true,
    default: ''
  },
  paymentBreakdown: {
    type: [{
      method: {
        type: String,
        enum: ['CASH', 'UPI', 'CARD', 'BANK_TRANSFER', 'CREDIT'],
        required: true
      },
      amountPaise: { type: Number, required: true, min: 0 }
    }],
    default: []
  },
  totalsPaise: {
    taxablePaise: { type: Number, default: 0 },
    cgstPaise: { type: Number, default: 0 },
    sgstPaise: { type: Number, default: 0 },
    igstPaise: { type: Number, default: 0 },
    totalTaxPaise: { type: Number, default: 0 },
    grandTotalPaise: { type: Number, default: 0 },
    costPaise: { type: Number, default: 0 },
    grossProfitPaise: { type: Number, default: 0 }
  },
  companyId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Company',
    required: function () { return this.saleChannel !== 'COUNTER'; },
    index: true
  },
  customerMeta: {
    patientName: { type: String, trim: true, default: '' },
    patientPhone: { type: String, trim: true, default: '' },
    doctorName: { type: String, trim: true, default: '' },
    prescriptionRef: { type: String, trim: true, default: '' }
  },
  invoiceDate: {
    type: Date,
    default: Date.now
  },
  dueDate: {
    type: Date,
    required: true
  },
  billingAddress: {
    name: { type: String, required: true },
    gstin: { type: String, trim: true, uppercase: true, default: '' },
    pan: { type: String, trim: true, uppercase: true, default: '' },
    street: { type: String, default: '' },
    city: { type: String, default: '' },
    state: { type: String, default: 'Maharashtra' },
    stateCode: { type: String, default: '27' },
    pincode: { type: String, default: '' },
    country: { type: String, default: 'India' }
  },
  shippingAddress: {
    name: { type: String, default: '' },
    gstin: { type: String, trim: true, uppercase: true, default: '' },
    street: { type: String, default: '' },
    city: { type: String, default: '' },
    state: { type: String, default: 'Maharashtra' },
    stateCode: { type: String, default: '27' },
    pincode: { type: String, default: '' },
    country: { type: String, default: 'India' }
  },
  items: {
    type: [invoiceItemSchema],
    required: true,
    validate: {
      validator: (v) => Array.isArray(v) && v.length > 0,
      message: 'Invoice must contain at least one line item'
    }
  },
  financialSummary: {
    taxableAmount: { type: Number, default: 0 },
    cgst: { type: Number, default: 0 },
    sgst: { type: Number, default: 0 },
    igst: { type: Number, default: 0 },
    totalTax: { type: Number, default: 0 },
    roundOff: { type: Number, default: 0 },
    grandTotal: { type: Number, default: 0 },
    amountPaid: { type: Number, default: 0 },
    amountDue: { type: Number, default: 0 },
    isInterState: { type: Boolean, default: false }
  },
  status: {
    type: String,
    enum: ['DRAFT', 'ISSUED', 'PARTIALLY_PAID', 'PAID', 'OVERDUE', 'CANCELLED'],
    default: 'ISSUED',
    index: true
  },
  paymentTerms: {
    type: String,
    enum: ['ADVANCE', 'NET_15', 'NET_30', 'NET_45', 'NET_60', 'COD'],
    default: 'NET_30'
  },
  eWayBill: {
    ewayBillNumber: { type: String, default: '' },
    generatedAt: { type: Date, default: null },
    validUntil: { type: Date, default: null },
    transporterId: { type: String, default: '' },
    transporterName: { type: String, default: '' },
    vehicleNumber: { type: String, default: '' },
    distanceKm: { type: Number, default: 0 }
  },
  eInvoice: {
    irn: { type: String, default: '' },
    ackNo: { type: String, default: '' },
    ackDate: { type: Date, default: null },
    signedQrCode: { type: String, default: '' },
    status: {
      type: String,
      enum: ['NOT_GENERATED', 'GENERATED', 'SANDBOX', 'CANCELLED'],
      default: 'NOT_GENERATED',
    },
    provider: { type: String, default: '' },
    cancelledAt: { type: Date, default: null },
  },
  payments: [{
    type: mongoose.Schema.Types.ObjectId,
    ref: 'PaymentReceipt'
  }],
  notes: {
    type: String,
    trim: true,
    default: 'Thank you for your business!'
  },
  termsAndConditions: {
    type: String,
    trim: true,
    default: '1. Payment due as per agreed terms.\n2. Goods once sold will only be replaced per warranty policy.'
  },
  createdBy: {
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

invoiceSchema.index({ tenantId: 1, invoiceNumber: 1 }, { unique: true });
invoiceSchema.index({ tenantId: 1, status: 1, dueDate: 1 });
invoiceSchema.index({ tenantId: 1, companyId: 1, invoiceDate: -1 });

invoiceSchema.plugin(tenantIsolationPlugin);

module.exports = mongoose.model('Invoice', invoiceSchema);

