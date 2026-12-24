'use strict';

const CashShift = require('../../models/CashShift');
const Invoice = require('../../models/Invoice');

function branchFilter(ids = []) {
  return ids.length ? { warehouseId: { $in: ids } } : {};
}

async function requireInvoiceBranch(invoice, tenantId, ids, session) {
  if (!ids.length) return;
  if (!invoice?.shiftId || !await CashShift.exists({
    tenantId, _id: invoice.shiftId, ...branchFilter(ids),
  }).session(session || null)) {
    throw Object.assign(new Error('Invoice not found'), { statusCode: 404 });
  }
}

// Scope historical rows using the original drawer, including invoices that
// predate branch fields. Do this before pagination and never trust a body ID.
function scopedRows(Model, filter, ids, options = {}) {
  const query = Model.find(filter);
  if (!ids.length) {
    if (options.sort) query.sort(options.sort);
    if (options.limit) query.limit(options.limit);
    return query.lean();
  }
  const match = { ...filter, tenantId: CashShift.schema.path('tenantId').cast(filter.tenantId) };
  const wh = ids.map(id => CashShift.schema.path('warehouseId').cast(id));
  const steps = [{ $match: match }];
  if (options.sort) steps.push({ $sort: options.sort });
  if (Model !== Invoice) {
    steps.push({ $lookup: { from: Invoice.collection.name, localField: 'invoiceId', foreignField: '_id',
      pipeline: [{ $match: { tenantId: match.tenantId } }, { $project: { shiftId: 1 } }], as: '_bill' } });
  }
  steps.push({ $lookup: { from: CashShift.collection.name, localField: Model === Invoice ? 'shiftId' : '_bill.shiftId',
    foreignField: '_id', pipeline: [{ $match: { tenantId: match.tenantId, warehouseId: { $in: wh } } },
      { $project: { _id: 1 } }], as: '_drawer' } },
    { $match: { '_drawer.0': { $exists: true } } }, { $unset: ['_bill', '_drawer'] });
  if (options.limit) steps.push({ $limit: options.limit });
  return Model.aggregate(steps);
}

module.exports = { branchFilter, requireInvoiceBranch, scopedRows };
