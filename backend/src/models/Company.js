const mongoose = require('mongoose');

const companySchema = new mongoose.Schema({
  warehouseId: {type:mongoose.Schema.Types.ObjectId, ref:'Warehouse', index:true},
  historyConsent: {
    granted:Boolean, purpose:String, recordedAt:Date, recordedBy:mongoose.Schema.Types.ObjectId,
  },
  name: {
    type: String,
    required: true,
    trim: true,
    maxlength: 100
  },
  email: {
    type: String,
    required: true,
    lowercase: true,
    trim: true,
    maxlength: 254,
    match: [/^[^\s@]+@[^\s@]+\.[a-zA-Z]{2,63}$/, 'Please enter a valid email']
  },
  phone: {
    type: String,
    required: true,
    trim: true,
    match: [/^\+?[\d\s\-\(\)]+$/, 'Please enter a valid phone number']
  },
  address: {
    street: { type: String, required: true },
    city: { type: String, required: true },
    state: { type: String, required: true },
    zipCode: { type: String, required: true },
    country: { type: String, required: true, default: 'India' }
  },
  industry: {
    type: String,
    required: true,
    enum: ['Manufacturing', 'Retail', 'Healthcare', 'Technology', 'Construction', 'Other']
  },
  website: {
    type: String,
    trim: true,
    match: [/^https?:\/\/.*/, 'Please enter a valid URL']
  },
  taxId: {
    type: String,
    trim: true
  },
  legalName: {
    type: String,
    trim: true
  },
  shortName: {
    type: String,
    trim: true
  },
  type: {
    type: String,
    enum: ['SUPPLIER', 'BUYER', 'MANUFACTURER', 'PARTNER', 'CUSTOMER'],
    default: 'SUPPLIER'
  },
  pan: {
    type: String,
    trim: true,
    uppercase: true
  },
  cin: {
    type: String,
    trim: true,
    uppercase: true
  },
  msme: {
    type: String,
    trim: true
  },
  contactPerson: {
    type: String,
    trim: true
  },
  paymentTerms: {
    type: String,
    default: 'Net 30'
  },
  creditLimit: {
    type: Number,
    default: 0,
    min: 0
  },
  creditDays: {
    type: Number,
    default: 30,
    min: 0
  },
  outstandingBalance: {
    type: Number,
    default: 0,
    min: 0
  },
  isCreditBlocked: {
    type: Boolean,
    default: false
  },
  creditBlockReason: {
    type: String,
    trim: true
  },
  creditOverrideUntil: {
    type: Date,
    default: null
  },
  currency: {
    type: String,
    default: 'INR'
  },
  notes: {
    type: String,
    trim: true
  },
  shippingAddress: {
    street: { type: String },
    city: { type: String },
    state: { type: String },
    zipCode: { type: String },
    country: { type: String, default: 'India' }
  },
  isSupplier: {
    type: Boolean,
    default: false,
    index: true
  },
  supplierProfile: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'SupplierProfile',
    default: null
  },
  // Pharma Wholesale Buyer Trade & Regulatory Profile
  priceTier: {
    type: String,
    enum: ['STANDARD', 'WHOLESALE_A', 'WHOLESALE_B', 'HOSPITAL', 'INSTITUTION'],
    default: 'STANDARD'
  },
  stateCode: {
    type: String,
    trim: true,
    default: '27'
  },
  complianceProfile: {
    drugLicenseNo: { type: String, trim: true, uppercase: true, default: '' },
    drugLicenseExpiry: { type: Date, default: null },
    drugLicenseType: {
      type: String,
      enum: ['RETAIL_20_21', 'WHOLESALE_20B_21B', 'HOSPITAL', 'INSTITUTION', 'EXEMPT'],
      default: 'RETAIL_20_21'
    },
    licenseExempt: { type: Boolean, default: false }
  },
  beatPlan: {
    beatName: { type: String, trim: true, default: '' },
    visitDay: {
      type: String,
      enum: ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN', ''],
      default: '',
    },
    assignedRepId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    lastCheckInAt: { type: Date, default: null },
    lastCheckInCoords: {
      lat: { type: Number, default: null },
      lng: { type: Number, default: null },
    },
  },
  isActive: {
    type: Boolean,
    default: true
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

// Indexes for multi-tenant query performance
companySchema.index({ tenantId: 1, name: 1 });
companySchema.index({ tenantId: 1, email: 1 });
companySchema.index({ tenantId: 1, isActive: 1 });
companySchema.index({ name: 1 });

const tenantIsolationPlugin = require('../middleware/tenantIsolationPlugin');
companySchema.plugin(tenantIsolationPlugin);

module.exports = mongoose.model('Company', companySchema);
