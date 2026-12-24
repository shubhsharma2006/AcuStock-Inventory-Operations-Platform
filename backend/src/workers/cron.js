'use strict';

require('dotenv').config({ quiet: true });
const mongoose = require('mongoose');
const { setTimeout: wait } = require('node:timers/promises');
const logger = require('../utils/logger');
const { acquireLeaderLock } = require('../services/distributedLock');
const { runDailyIntelligenceDigestForAllTenants } = require('../services/lossPreventionService');
const { runCrmAutomationSweep } = require('../services/crmAutomationService');
const { generateWarrantyNotifications } = require('../services/warrantyNotification');
const Tenant = require('../models/Tenant');

let running = true;
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, () => { running = false; });
}

async function runCycle() {
  const isLeader = await acquireLeaderLock('acustock:worker:cron:leader', 60);
  if (!isLeader) return;

  await runDailyIntelligenceDigestForAllTenants().catch(() => logger.error('cron_intelligence_digest_failed'));
  await generateWarrantyNotifications().catch(() => logger.error('cron_warranty_failed'));

  const tenants = await Tenant.find({ status: { $in: ['active', 'ACTIVE', 'TRIAL'] } }).select('_id').lean();
  for (const t of tenants) {
    await runCrmAutomationSweep({ tenantId: t._id }).catch(() => {});
  }
}

async function main() {
  await mongoose.connect(process.env.MONGODB_URI, { maxPoolSize: 5, serverSelectionTimeoutMS: 5000 });
  logger.info('Cron worker connected to MongoDB');

  while (running) {
    await runCycle();
    // Sleep 15 minutes between leader checks, exiting promptly on SIGTERM
    for (let i = 0; i < 900 && running; i++) {
      await wait(1000);
    }
  }
}

main().catch((err) => {
  logger.error('cron_worker_failed', { error: err.message });
  process.exitCode = 1;
}).finally(async () => {
  await mongoose.disconnect();
});
