'use strict';
require('dotenv').config({ quiet: true });
const mongoose = require('mongoose');
const { setTimeout: wait } = require('node:timers/promises');
const { SaleEvent, ShiftSales, processSale } = require('../core/events/sales');
const logger = require('../utils/logger');
const { processExport } = require('../services/customerExport');
let running = true;
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => { running = false; });
async function main() {
  await mongoose.connect(process.env.MONGODB_URI, { monitorCommands:true, maxPoolSize: 5, serverSelectionTimeoutMS: 5000 });
  require('../core/monitoring/database').observe(mongoose.connection.getClient());
  await Promise.all([SaleEvent.init(), ShiftSales.init()]);
  let nextExport = 0;
  while (running) {
    if (Date.now() >= nextExport) {
      nextExport = Date.now() + 1000;
      await processExport().catch(() => logger.error('customer_export_failed'));
    }
    try {
      if (!await processSale()) await wait(250);
    } catch {
      logger.error('sales_worker_unavailable');
      await wait(5000);
    }
  }
}
main().catch(() => {
  logger.error('sales_worker_start_failed');
  process.exitCode = 1;
}).finally(async () => { await mongoose.disconnect(); await require('../core/monitoring/telemetry').shutdown(); });
