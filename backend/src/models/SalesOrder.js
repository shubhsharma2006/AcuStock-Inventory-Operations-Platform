const mongoose = require('mongoose');

/**
 * SalesOrder — formal customer order document.
 * Dispatching a SO auto-creates a StockLedger OUT entry (handled in route).
 */
const tradeLotAllocationSchema = new mongoose.Schema({
  lotId: { type: mongoose.Schema.Types.ObjectId, ref: 'InventoryLot', required: true },
  lotNumber: { type: String, trim: true, uppercase: true, default: '' },
  expiryDate: { type: Date, default: null },
  reservationId: { type: mongoose.Schema.Types.ObjectId, ref: 'StockReservation', default: null },
  packBreakdown: {
    sealedBoxes: { type: Number, default: 0, min: 0 },
    sealedPacks: { type: Number, default: 0, min: 0 },
    looseUnits: { type: Number, default: 0, min: 0 }
  },
  baseUnits: { type: Number, required: true, min: 1 },
  pickedBaseUnits: { type: Number, default: 0, min: 0 },
  pickedAt: { type: Date, default: null },
  pickedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null }
}, { _id: true });

const lineItemSchema = new mongoose.Schema({
  productId:      { type: mongoose.Schema.Types.ObjectId, ref: 'Item', required: true },
  quantity:       { type: Number, required: true, min: 1, max: 100_000 },
  unitPrice:      { type: Number, required: true, min: 0 },
  lineTotal:      { type: Number },  // computed
  reservedQty:    { type: Number, default: 0, min: 0 },
  fulfilledQty:   { type: Number, default: 0, min: 0 },
  backorderedQty: { type: Number, default: 0, min: 0 },
  isBackordered:  { type: Boolean, default: false },
  // Pharma Wholesale fields
  dispenseMode: { type: String, enum: ['BOX', 'PACK', 'STANDARD'], default: 'STANDARD' },
  unitsPerPack: { type: Number, default: 1, min: 1 },
  packsPerBox: { type: Number, default: 1, min: 1 },
  baseUnitsOrdered: { type: Number, default: 0, min: 0 },
  baseUnitsReserved: { type: Number, default: 0, min: 0 },
  mrpPaise: { type: Number, default: 0, min: 0 },
  unitRatePaise: { type: Number, default: 0, min: 0 },
  pricingRuleApplied: { type: String, trim: true, default: '' },
  taxRatePercent: { type: Number, default: 0, min: 0, max: 28 },
  taxablePaise: { type: Number, default: 0, min: 0 },
  cgstPaise: { type: Number, default: 0, min: 0 },
  sgstPaise: { type: Number, default: 0, min: 0 },
  igstPaise: { type: Number, default: 0, min: 0 },
  lineTotalPaise: { type: Number, default: 0, min: 0 },
  lotAllocations: { type: [tradeLotAllocationSchema], default: [] }
}, { _id: true });

const salesOrderSchema = new mongoose.Schema({
  soNumber: {
    type:      String,
    required:  true,
    // Note: uniqueness is enforced per-tenant via the compound index { tenantId: 1, soNumber: 1 }
    trim:      true,
    uppercase: true
  },
  orderChannel: {
    type: String,
    enum: ['STANDARD', 'PHARMA_TRADE'],
    default: 'STANDARD',
    index: true
  },
  companyId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Company',
    default: null,
    index: true
  },
  warehouseId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Warehouse',
    default: null
  },
  priceTierApplied: { type: String, trim: true, default: 'STANDARD' },
  paymentMode: { type: String, enum: ['CREDIT', 'ADVANCE', 'COD'], default: 'CREDIT' },
  isInterState: { type: Boolean, default: false },
  totalsPaise: {
    taxablePaise: { type: Number, default: 0 },
    cgstPaise: { type: Number, default: 0 },
    sgstPaise: { type: Number, default: 0 },
    igstPaise: { type: Number, default: 0 },
    totalTaxPaise: { type: Number, default: 0 },
    grandTotalPaise: { type: Number, default: 0 }
  },
  linkedInvoiceId: { type: mongoose.Schema.Types.ObjectId, ref: 'Invoice', default: null },
  dispatchMeta: {
    lrNumber: { type: String, trim: true, default: '' },
    vehicleNo: { type: String, trim: true, default: '' },
    transporterName: { type: String, trim: true, default: '' }
  },

  buyer: {
    name:    { type: String, required: true, trim: true },
    email:   { type: String, trim: true },
    phone:   { type: String, trim: true },
    address: { type: String, trim: true }
  },

  items: {
    type:     [lineItemSchema],
    required: true,
    validate: { validator: v => v.length > 0, message: 'SO must have at least one line item' }
  },

  status: {
    type:    String,
    enum:    ['draft', 'confirmed', 'partially_fulfilled', 'fulfilled', 'picking', 'dispatched', 'delivered', 'cancelled'],
    default: 'draft'
  },

  fulfillmentStatus: {
    type:    String,
    enum:    ['UNFULFILLED', 'PARTIALLY_FULFILLED', 'FULFILLED', 'BACKORDERED'],
    default: 'UNFULFILLED'
  },

  packages: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Package' }],

  totalValue: { type: Number, default: 0 },

  expectedDeliveryDate: Date,

  notes: { type: String, trim: true, maxlength: 1000 },

  // Workflow
  createdBy:    { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  confirmedBy:  { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  confirmedAt:  Date,
  dispatchedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  dispatchedAt: Date,

  // Links to ledger OUT entries created on dispatch
  ledgerEntries: [{ type: mongoose.Schema.Types.ObjectId, ref: 'StockLedger' }],

  // Multi-tenancy (future-ready)
  tenantId: { type: mongoose.Schema.Types.ObjectId, ref: 'Tenant', required: true, index: true }

}, { timestamps: true });

// Pre-save: compute lineTotals and totalValue
salesOrderSchema.pre('save', function () {
  let total = 0;
  for (const item of this.items) {
    item.lineTotal = item.quantity * item.unitPrice;
    total += item.lineTotal;
  }
  this.totalValue = parseFloat(total.toFixed(2));
});

// Auto-generate SO number
salesOrderSchema.pre('validate', async function () {
  if (!this.soNumber) {
    const filter = this.tenantId ? { tenantId: this.tenantId } : {};
    const count = await mongoose.model('SalesOrder').countDocuments(filter);
    this.soNumber = `SO-${String(count + 1).padStart(6, '0')}`;
  }
});

salesOrderSchema.index({ tenantId: 1, soNumber: 1 });
salesOrderSchema.index({ tenantId: 1, status: 1, createdAt: -1 });
salesOrderSchema.index({ status: 1, createdAt: -1 });
salesOrderSchema.index({ 'buyer.name': 1 });
salesOrderSchema.index({ createdBy: 1 });

const tenantIsolationPlugin = require('../middleware/tenantIsolationPlugin');
salesOrderSchema.plugin(tenantIsolationPlugin);

module.exports = mongoose.model('SalesOrder', salesOrderSchema);
