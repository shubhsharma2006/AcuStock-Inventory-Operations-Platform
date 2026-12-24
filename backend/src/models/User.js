const mongoose = require('mongoose');

const userSchema = new mongoose.Schema({
  name: {
    type: String,
    required: true,
    trim: true
  },
  email: {
    type: String,
    required: function() {
      return this.role !== 'USER'; // Email required for Admin and Manager
    },
    unique: true,   // enforced at DB level; sparse allows multiple null/missing values
    sparse: true,
    lowercase: true,
    trim: true
  },
  phone: {
    type: String,
    required: function() {
      // Phone required for local User accounts (Google OAuth users don't have phone initially)
      return this.role === 'USER' && !this.googleId && this.authProvider !== 'google';
    },
    sparse: true,
    trim: true
  },
  companyId: { type: mongoose.Schema.Types.ObjectId, ref: 'Company', default: null },
  googleId: {
    type: String,
    sparse: true,
    unique: true
  },
  profilePicture: {
    type: String,
    default: null
  },
  authProvider: {
    type: String,
    enum: ['local', 'google', 'SAML_SSO'],
    default: 'local'
  },
  password: {
    type: String,
    required: true,
    minlength: 8,
    select: false // Never return password by default
  },
  role: {
    type: String,
    enum: ['SUPER_ADMIN', 'ADMIN', 'MANAGER', 'USER'],
    required: true
  },
  isSuperAdmin: {
    type: Boolean,
    default: false
  },
  isActive: {
    type: Boolean,
    default: true
  },
  employmentStatus: {
    type: String,
    enum: ['ACTIVE', 'ON_LEAVE', 'SUSPENDED', 'TERMINATED'],
    default: 'ACTIVE',
    index: true
  },
  offboardedAt: {
    type: Date,
    default: null
  },
  offboardedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null
  },
  offboardingReason: {
    type: String,
    default: null
  },
  tokenVersion: {
    type: Number,
    default: 0
  },
  
  // ============================================================
  // PASSWORD MANAGEMENT FIELDS (Production Ready)
  // ============================================================
  passwordChangedAt: {
    type: Date,
    default: Date.now
  },
  passwordChangedBy: {
    type: String,
    enum: ['SELF', 'ADMIN', 'MANAGER', 'SYSTEM', 'GOOGLE_OAUTH'],
    default: 'SYSTEM'
  },
  forcePasswordReset: {
    type: Boolean,
    default: false
  },
  
  // Password Reset Token & 6-Digit OTP (for forgot password flow)
  passwordResetToken: {
    type: String,
    select: false
  },
  passwordResetExpires: {
    type: Date,
    select: false
  },
  passwordResetOtp: {
    type: String,
    select: false
  },
  passwordResetOtpExpires: {
    type: Date,
    select: false
  },
  passwordResetOtpAttempts: {
    type: Number,
    default: 0,
    select: false
  },
  
  // Failed Login Tracking
  failedLoginAttempts: {
    type: Number,
    default: 0
  },
  lockUntil: {
    type: Date,
    default: null
  },
  
  // ============================================================
  // END PASSWORD MANAGEMENT FIELDS
  // ============================================================
  
  // ============================================================
  // TWO-FACTOR AUTHENTICATION (2FA / TOTP)
  // ============================================================
  twoFactorEnabled: {
    type: Boolean,
    default: false,
    index: true
  },
  twoFactorSecretEncrypted: {
    type: String,
    select: false,
    default: null
  },
  twoFactorPendingSecretEncrypted: {
    type: String,
    select: false,
    default: null
  },
  twoFactorEnabledAt: {
    type: Date,
    default: null
  },
  twoFactorRecoveryCodes: {
    type: [{
      codeHash: { type: String, required: true },
      used:     { type: Boolean, default: false },
      usedAt:   { type: Date, default: null }
    }],
    select: false,
    default: []
  },
  lastLogin: {
    type: Date
  },
  createdBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User'
  },
  tenantId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Tenant',
    index: true,
    default: null
  },
  assignedWarehouseId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Warehouse',
    default: null,
    index: true
  },
  assignedWarehouses: [{
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Warehouse'
  }],
  customPermissions: {
    type: Map,
    of: Boolean,
    default: {}
  },
  pharmacyCredentials: {
    isLicensedPharmacist: { type: Boolean, default: false },
    registrationNumber: { type: String, trim: true, default: '' },
    licenseValidUntil: { type: Date, default: null },
    verifiedByAdminAt: { type: Date, default: null },
    verifiedByAdminId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null }
  },
  isDeleted: {
    type: Boolean,
    default: false
  },
  deletedAt: {
    type: Date
  },
  deletedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User'
  }
}, {
  timestamps: true // Automatically adds createdAt and updatedAt fields
});

// Method to increment failed login attempts
// Locks the account after 5 consecutive failures using an env override when provided.
userSchema.methods.incrementLoginAttempts = async function() {
  const newAttempts = (this.failedLoginAttempts || 0) + 1;
  const MAX_ATTEMPTS = 5;
  const configuredMinutes = Number.parseInt(process.env.LOCK_DURATION_MINUTES || '15', 10);
  const lockDurationMinutes = Number.isFinite(configuredMinutes) && configuredMinutes > 0
    ? configuredMinutes
    : 15;
  const LOCK_DURATION_MS = lockDurationMinutes * 60 * 1000;

  const update = { $set: { failedLoginAttempts: newAttempts } };

  if (newAttempts >= MAX_ATTEMPTS) {
    this.lockUntil = new Date(Date.now() + LOCK_DURATION_MS);
    update.$set.lockUntil = this.lockUntil;
  } else {
    this.lockUntil = null;
  }

  this.failedLoginAttempts = newAttempts;
  await this.updateOne(update);
};

// Method to reset failed login attempts on successful login
userSchema.methods.resetLoginAttempts = async function() {
  if (this.failedLoginAttempts > 0 || this.lockUntil) {
    await this.updateOne({
      $set: { failedLoginAttempts: 0 },
      $unset: { lockUntil: '' }
    });
  }
};

// Remove sensitive credentials from JSON output
userSchema.methods.toJSON = function() {
  const userObject = this.toObject();
  delete userObject.password;
  delete userObject.passwordResetToken;
  delete userObject.passwordResetExpires;
  delete userObject.passwordResetOtp;
  delete userObject.passwordResetOtpExpires;
  delete userObject.passwordResetOtpAttempts;
  delete userObject.twoFactorSecret;
  delete userObject.twoFactorSecretEncrypted;
  delete userObject.twoFactorPendingSecretEncrypted;
  delete userObject.twoFactorRecoveryCodes;
  return userObject;
};

// Indexes
userSchema.index({ tenantId: 1, email: 1 });
userSchema.index({ tenantId: 1, role: 1, isDeleted: 1 });
userSchema.index({ passwordResetToken: 1 }, { sparse: true });

module.exports = mongoose.model('User', userSchema);
