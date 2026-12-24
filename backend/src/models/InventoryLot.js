const mongoose = require('mongoose');
const tenantIsolationPlugin = require('../middleware/tenantIsolationPlugin');

const packStateSchema = new mongoose.Schema({
  sealedBoxes: { type: Number, default: 0, min: 0 },
  sealedPacks: { type: Number, default: 0, min: 0 },
  looseUnits: { type: Number, default: 0, min: 0 }
}, { _id: false });

const quarantineEventSchema = new mongoose.Schema({
  qty: { type: Number, required: true, min: 1 },
  packBreakdown: { type: packStateSchema, default: () => ({ sealedBoxes: 0, sealedPacks: 0, looseUnits: 0 }) },
  reason: { type: String, trim: true, default: '' },
  sourceType: {
    type: String,
    enum: ['MANUAL_QUARANTINE', 'RETURN_INSPECTION', 'COLD_CHAIN_BREACH', 'RECALL', 'RELEASE'],
    default: 'MANUAL_QUARANTINE'
  },
  recordedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  recordedAt: { type: Date, default: Date.now }
}, { _id: false });

const inventoryLotSchema = new mongoose.Schema({
  lotNumber: {
    type: String,
    required: true,
    trim: true,
    uppercase: true
  },
  productId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Item',
    required: true,
    index: true
  },
  warehouseId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Warehouse',
    index: true
  },
  locationId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'WarehouseLocation',
    index: true,
    default: null
  },
  initialQty: {
    type: Number,
    required: true,
    min: 0
  },
  remainingQty: {
    type: Number,
    required: true,
    min: 0
  },
  // Pack-state invariants for sealed vs. opened packs (e.g., sealed boxes/strips + loose tablets)
  packsPerBox: {
    type: Number,
    default: 1,
    min: 1
  },
  unitsPerPack: {
    type: Number,
    default: 1,
    min: 1
  },
  // Top-level sellable pack counters (kept in sync with sellablePackState)
  sealedBoxes: {
    type: Number,
    default: 0,
    min: 0
  },
  sealedPacks: {
    type: Number,
    default: 0,
    min: 0
  },
  looseUnitsAvailable: {
    type: Number,
    default: 0,
    min: 0
  },
  // Quantity-level physical stock buckets (all in base units)
  // Invariant: physicalOnHandQty === remainingQty (sellable) + reservedQty + quarantinedQty + expiredQty
  reservedQty: {
    type: Number,
    default: 0,
    min: 0
  },
  quarantinedQty: {
    type: Number,
    default: 0,
    min: 0
  },
  expiredQty: {
    type: Number,
    default: 0,
    min: 0
  },
  physicalOnHandQty: {
    type: Number,
    default: 0,
    min: 0
  },
  sellablePackState: {
    type: packStateSchema,
    default: () => ({ sealedBoxes: 0, sealedPacks: 0, looseUnits: 0 })
  },
  reservedPackState: {
    type: packStateSchema,
    default: () => ({ sealedBoxes: 0, sealedPacks: 0, looseUnits: 0 })
  },
  quarantinedPackState: {
    type: packStateSchema,
    default: () => ({ sealedBoxes: 0, sealedPacks: 0, looseUnits: 0 })
  },
  expiredPackState: {
    type: packStateSchema,
    default: () => ({ sealedBoxes: 0, sealedPacks: 0, looseUnits: 0 })
  },
  shelfBin: {
    type: String,
    trim: true,
    default: ''
  },
  recallRef: {
    type: String,
    trim: true,
    default: ''
  },
  quarantineEvents: {
    type: [quarantineEventSchema],
    default: []
  },
  phase2MigratedAt: {
    type: Date,
    default: null
  },
  invoicedQty: {
    type: Number,
    min: 0
  },
  freeBonusQty: {
    type: Number,
    default: 0,
    min: 0
  },
  shortageQty: {
    type: Number,
    default: 0,
    min: 0
  },
  shortagePolicy: {
    type: String,
    enum: ['CLAIMABLE_SHORTAGE', 'ABSORBED_BY_BUSINESS'],
    default: 'CLAIMABLE_SHORTAGE'
  },
  mrpPaise: {
    type: Number,
    min: 0
  },
  costPaise: {
    type: Number,
    min: 0
  },
  batchTotalCostPaise: {
    type: Number,
    default: 0,
    min: 0
  },
  costRemainderPaise: {
    type: Number,
    default: 0,
    min: 0
  },
  vendorBillId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'VendorBill',
    default: null
  },
  importHistoryId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'ImportHistory',
    default: null
  },
  mfgDate: {
    type: Date
  },
  expiryDate: {
    type: Date,
    required: true,
    index: true
  },
  supplierWarrantyExpiry: {
    type: Date
  },
  supplierId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Company'
  },
  supplierBatchNumber: {
    type: String,
    trim: true
  },
  costPrice: {
    type: Number,
    min: 0
  },
  status: {
    type: String,
    enum: ['ACTIVE', 'DEPLETED', 'EXPIRED', 'BLOCKED', 'RECALLED'],
    default: 'ACTIVE',
    index: true
  },
  notes: {
    type: String,
    trim: true,
    maxlength: 500
  },
  blockedReason: {
    type: String,
    trim: true
  },
  blockedAt: {
    type: Date
  },
  blockedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User'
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

// Compound indexes
inventoryLotSchema.index({ tenantId: 1, productId: 1, status: 1, expiryDate: 1 });
inventoryLotSchema.index({ tenantId: 1, warehouseId: 1, lotNumber: 1 }, { unique: true });
inventoryLotSchema.index({ tenantId: 1, lotNumber: 1 });
inventoryLotSchema.index({ tenantId: 1, expiryDate: 1 });

inventoryLotSchema.plugin(tenantIsolationPlugin);

module.exports = mongoose.model('InventoryLot', inventoryLotSchema);
