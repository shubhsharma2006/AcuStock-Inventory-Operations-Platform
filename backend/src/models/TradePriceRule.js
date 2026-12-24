'use strict';

const mongoose = require('mongoose');
const tenantIsolationPlugin = require('../middleware/tenantIsolationPlugin');

const tradePriceRuleSchema = new mongoose.Schema({
  name: {
    type: String,
    required: true,
    trim: true,
  },
  scope: {
    type: String,
    enum: ['BUYER', 'TIER'],
    required: true,
    index: true,
  },
  buyerId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Company',
    default: null,
    index: true,
  },
  priceTier: {
    type: String,
    enum: ['STANDARD', 'WHOLESALE_A', 'WHOLESALE_B', 'HOSPITAL', 'INSTITUTION'],
    default: 'STANDARD',
  },
  productId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Item',
    required: true,
    index: true,
  },
  minPacks: {
    type: Number,
    default: 1,
    min: 1,
  },
  // Specify either fixed ex-GST wholesale rate in paise per pack OR discount off MRP
  rateExGstPaisePerPack: {
    type: Number,
    min: 0,
    default: null,
  },
  discountOffMrpPercent: {
    type: Number,
    min: 0,
    max: 100,
    default: null,
  },
  // Pharma scheme & reference rates (e.g. 10+1 free bonus packs, PTR/PTS)
  schemeBuyPacks: {
    type: Number,
    min: 1,
    default: null,
  },
  schemeFreePacks: {
    type: Number,
    min: 0,
    default: 0,
  },
  ptrPaise: {
    type: Number,
    min: 0,
    default: null,
  },
  ptsPaise: {
    type: Number,
    min: 0,
    default: null,
  },
  effectiveFrom: {
    type: Date,
    default: Date.now,
  },
  effectiveTo: {
    type: Date,
    default: null,
  },
  isActive: {
    type: Boolean,
    default: true,
    index: true,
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

tradePriceRuleSchema.index({ tenantId: 1, productId: 1, scope: 1, isActive: 1 });
tradePriceRuleSchema.index({ tenantId: 1, buyerId: 1, productId: 1, minPacks: -1 });

tradePriceRuleSchema.plugin(tenantIsolationPlugin);

module.exports = mongoose.model('TradePriceRule', tradePriceRuleSchema);
