#!/usr/bin/env node
/**
 * AcuStock Commercial Daily Maintenance Job
 * ─────────────────────────────────────────
 * Idempotent scheduled runner for:
 *  1. Sweeping expired pharmacy InventoryLot balances into expiredQty
 *  2. Expiring past-due SaaS trials & subscriptions (TRIALING/ACTIVE -> PAST_DUE)
 *  3. Raising 30-day Drug Licence expiry alerts
 */

'use strict';

require('dotenv').config();
const mongoose = require('mongoose');
const Tenant = require('../src/models/Tenant');
const User = require('../src/models/User');
const Notification = require('../src/models/Notification');
const { sweepExpiredLots } = require('../src/services/lotBucketService');
const { runLossPreventionScan } = require('../src/services/lossPreventionService');
const { sendLossPreventionDigestEmail } = require('../src/services/email.service');
const logger = require('../src/utils/logger');

async function runCommercialMaintenance({ now = new Date() } = {}) {
  const summary = {
    tenantsChecked: 0,
    lotsExpiredSwept: 0,
    subscriptionsMarkedPastDue: 0,
    licenseWarningsSent: 0,
    lossDigestsSent: 0,
  };

  const tenants = await Tenant.find({ isActive: { $ne: false } });
  summary.tenantsChecked = tenants.length;

  const thirtyDaysFromNow = new Date(now.getTime() + 30 * 86400000);

  for (const tenant of tenants) {
    // 1. Pharmacy expiry sweep
    if (['PHARMACY_RETAIL', 'PHARMA_WHOLESALE', 'PHARMACY_HYBRID'].includes(tenant.businessProfile)) {
      const swept = await sweepExpiredLots({ tenantId: tenant._id }).catch(() => ({ modifiedCount: 0 }));
      summary.lotsExpiredSwept += swept.modifiedCount || 0;
    }

    // 2. Trial / subscription expiry transition
    if (
      tenant.plan !== 'free' &&
      tenant.planExpiresAt &&
      new Date(tenant.planExpiresAt) <= now &&
      ['TRIALING', 'ACTIVE'].includes(tenant.subscriptionStatus)
    ) {
      tenant.subscriptionStatus = 'PAST_DUE';
      await tenant.save();
      summary.subscriptionsMarkedPastDue += 1;
    }

    // 3. Drug licence near-expiry notification
    const dlExp = tenant.complianceProfile?.drugLicenseExpiry;
    if (dlExp && new Date(dlExp) <= thirtyDaysFromNow && tenant.ownerId) {
      await Notification.create({
        userId: tenant.ownerId,
        type: 'WARNING',
        title: 'Drug Licence Renewal Reminder',
        message: `Drug Licence ${tenant.complianceProfile?.drugLicenseNo || ''} expires on ${new Date(dlExp).toLocaleDateString()}.`,
        priority: 'HIGH',
        tenantId: tenant._id,
      }).catch(() => {});
      summary.licenseWarningsSent += 1;
    }

    // 4. Daily Morning Loss Prevention Scan & Owner Digest
    if (['PHARMACY_RETAIL', 'PHARMA_WHOLESALE', 'PHARMACY_HYBRID', 'GENERAL_INVENTORY'].includes(tenant.businessProfile)) {
      const scan = await runLossPreventionScan({ tenantId: tenant._id, now }).catch(() => null);
      if (scan && (scan.actionsRequiringReview > 0 || scan.potentialLossPaise > 0) && tenant.ownerId) {
        const potentialLossRupees = Math.round((scan.potentialLossPaise || 0) / 100);
        const recoverableRupees = Math.round((scan.recoverablePaise || 0) / 100);
        const verifiedSavingsRupees = Math.round((scan.verifiedSavingsThisMonthPaise || 0) / 100);

        await Notification.create({
          userId: tenant.ownerId,
          type: 'INFO',
          title: `Morning Health: ₹${recoverableRupees.toLocaleString('en-IN')} Recoverable`,
          message: `${scan.actionsRequiringReview} action(s) flagged (₹${potentialLossRupees.toLocaleString('en-IN')} at risk). Verified saved this month: ₹${verifiedSavingsRupees.toLocaleString('en-IN')}.`,
          link: 'dashboard',
          priority: 'HIGH',
          tenantId: tenant._id,
        }).catch(() => {});

        const owner = await User.findById(tenant.ownerId).select('email').lean().catch(() => null);
        if (owner?.email) {
          await sendLossPreventionDigestEmail({
            to: owner.email,
            tenantName: tenant.name,
            potentialLossRupees,
            recoverableRupees,
            verifiedSavingsRupees,
            topActions: scan.openActions || [],
          }).catch(() => {});
        }
        summary.lossDigestsSent += 1;
      }
    }
  }

  return summary;
}

if (require.main === module) {
  (async () => {
    const uri = process.env.MONGODB_URI;
    if (!uri) {
      console.error('MONGODB_URI is required');
      process.exit(1);
    }
    await mongoose.connect(uri, { serverSelectionTimeoutMS: 5000 });
    const result = await runCommercialMaintenance();
    logger.info('Commercial maintenance completed', result);
    console.log(JSON.stringify(result, null, 2));
    await mongoose.disconnect();
  })().catch((err) => {
    console.error('Commercial maintenance failed:', err);
    process.exit(1);
  });
}

module.exports = { runCommercialMaintenance };
