'use strict';
const mongoose = require('mongoose');
const { context, release } = require('../monitoring/diagnostics');
const telemetry = require('../monitoring/telemetry');
const logger = require('../../utils/logger');
const id = mongoose.Schema.Types.ObjectId;
const schema = new mongoose.Schema({
  tenantId: { type: id, required: true }, warehouseId: id,
  shiftId: { type: id, required: true }, invoiceId: { type: id, required: true },
  amountPaise: { type: Number, required: true }, requestId: String, traceId: String, parentSpanId:String, traceFlags:Number, release: String,
  state: { type: String, enum: ['pending', 'failed', 'done'], default: 'pending' },
  attempts: { type: Number, default: 0 }, due: { type: Date, default: Date.now },
  completedAt: { type: Date, expires: '30d' },
  retries: [{ by: id, at: Date }],
}, { timestamps: true });
schema.index({ tenantId: 1, invoiceId: 1 }, { unique: true });
schema.index({ state: 1, due: 1 });
const SaleEvent = mongoose.model('SaleEvent', schema);
const summarySchema = new mongoose.Schema({
  tenantId: id, warehouseId: id, shiftId: id, bills: Number, grossPaise: Number,
});
summarySchema.index({ tenantId: 1, shiftId: 1 }, { unique: true });
const ShiftSales = mongoose.model('ShiftSales', summarySchema);

async function enqueueSale({ tenantId, warehouseId, shiftId, invoiceId, amountPaise }, session) {
  if (!session?.inTransaction()) throw new Error('Sale event requires checkout transaction');
  const { requestId, traceId, span } = context.getStore() || {};
  const parent = span?.spanContext();
  await SaleEvent.create([{ tenantId, warehouseId, shiftId, invoiceId, amountPaise, requestId, traceId, parentSpanId:parent?.spanId,traceFlags:parent?.traceFlags,release }], { session });
}

// Commit the projection and consumption marker together. Competing workers
// must win the same conditional update before they can increment totals.
async function processSale(filter = {}) {
  const job = await SaleEvent.findOne({ ...filter, state: 'pending', due: { $lte: new Date() } }).sort({ due: 1 }).lean();
  if (!job) return false;
  const match = { _id: job._id, state: 'pending', attempts: job.attempts, due: job.due };
  const { requestId, traceId, tenantId, shiftId, warehouseId } = job;
  const span = telemetry.start('worker.shift-sales',requestId,
    job.parentSpanId ? {traceId,spanId:job.parentSpanId,traceFlags:job.traceFlags,isRemote:true} : undefined);
  return context.run({ requestId, traceId, span, spans:[],start:performance.now() }, async () => {
    try {
      await mongoose.connection.transaction(async session => {
        const result = await SaleEvent.updateOne(match, { $set: { state: 'done', completedAt: new Date() } }, { session });
        if (!result.modifiedCount) return;
        await ShiftSales.updateOne({ tenantId, shiftId }, {
          $setOnInsert: { warehouseId }, $inc: { bills: 1, grossPaise: job.amountPaise },
        }, { upsert: true, session });
      });
    } catch {
      const attempts = job.attempts + 1;
      span?.setStatus({code:2});
      telemetry.log('WORKER_JOB_FAILED',{requestId,traceId});
      logger.error('WORKER_JOB_FAILED', { requestId, traceId, attempts, release });
      await SaleEvent.updateOne(match, { $set: { attempts, state: attempts >= 5 ? 'failed' : 'pending',
        due: new Date(Date.now() + 1000 * 2 ** attempts) } });
    } finally { span?.end(); }
    return true;
  });
}
module.exports = { SaleEvent, ShiftSales, enqueueSale, processSale };
