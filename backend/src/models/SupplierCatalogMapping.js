'use strict';

const mongoose = require('mongoose');
const tenantIsolationPlugin = require('../middleware/tenantIsolationPlugin');

const supplierCatalogMappingSchema = new mongoose.Schema({
  supplierId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Company',
    default: null,
    index: true,
  },
  supplierKey: {
    type: String,
    required: true,
    trim: true,
    uppercase: true,
    default: 'DEFAULT',
  },
  externalCodeKey: {
    type: String,
    required: true,
    trim: true,
    uppercase: true,
  },
  externalSku: {
    type: String,
    trim: true,
    default: '',
  },
  externalName: {
    type: String,
    trim: true,
    default: '',
  },
  productId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Item',
    required: true,
    index: true,
  },
  unitsPerPackOverride: {
    type: Number,
    min: 1,
    default: null,
  },
  packsPerBoxOverride: {
    type: Number,
    min: 1,
    default: null,
  },
  lastMrpPaise: {
    type: Number,
    min: 0,
    default: null,
  },
  lastCostPaise: {
    type: Number,
    min: 0,
    default: null,
  },
  createdBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null,
  },
  tenantId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Tenant',
    required: true,
    index: true,
  },
}, {
  timestamps: true,
});

supplierCatalogMappingSchema.index(
  { tenantId: 1, supplierKey: 1, externalCodeKey: 1 },
  { unique: true }
);

supplierCatalogMappingSchema.plugin(tenantIsolationPlugin);

module.exports = mongoose.model('SupplierCatalogMapping', supplierCatalogMappingSchema);
