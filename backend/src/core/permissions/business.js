'use strict';
const { catalog: pos, posAccess } = require('./pos');
const mongoose = require('mongoose');
const definitions = [
  ['inventory.adjustment.create','adjustments','Draft and submit adjustments','manager'],
  ['inventory.adjustment.approve','adjustments','Approve or reject adjustments','admin'],
  ['inventory.transfer.create','stock-transfers','Create transfers'],
  ['inventory.transfer.approve','stock-transfers','Approve or cancel transfers','manager'],
  ['inventory.transfer.dispatch','stock-transfers','Dispatch transfers','manager'],
  ['inventory.transfer.receive','stock-transfers','Receive transfers'],
  ['inventory.stock.receive','stock-in','Receive stock and purchases'],
  ['pharmacy.batch.receive','stock-in','Receive pharmacy batches'],
  ['pharmacy.batch.recall','lots','Recall batches','manager'],
  ['pharmacy.batch.manage','lots','Quarantine, release and block lots','manager'],
  ['pharmacy.prescription.verify','counter-billing','Verify prescriptions','licensed'],
  ['pharmacy.register.read','schedule-h1-register','Read H1 register','manager',true],
  ['crm.customer.read','crm','Read customers and pipeline','staff',true],
  ['crm.customer.export','crm','Export business customers','manager',true],
  ['crm.quotation.approve','crm','Approve quotations','manager'],
  ['crm.customer.consent','crm','Record retail history consent','manager'],
  ['crm.quotation.create','crm','Generate quotations'],
  ['crm.quotation.read','crm','View quotations','staff',true],
  ['crm.credit.override','companies','Change limits and override credit holds','manager'],
  ['crm.order.convert','crm','Convert deal to sales order'],
  ['pharmacy.trade.read','trade-orders','Read wholesale buyers and orders','staff',true],
  ['pharmacy.trade.manage','trade-orders','Process wholesale orders'],
  ['intelligence.health.read','reports','View business health & loss prevention','manager',true],
  ['intelligence.action.approve','reports','Approve or dismiss loss prevention actions','manager'],
  ['intelligence.purchasing.create','purchase-orders','Generate smart purchasing plans & draft POs','manager'],
  ['intelligence.migration.commit','stock-in','Preview & commit software data migrations','admin'],
];
const catalog = [...pos, ...definitions.map(([key,moduleId,label,minimum='staff',read=false]) =>
  ({ key,moduleId,label,minimum,read }))];
const templates = {
  Pharmacist: ['pos.shift.open','pos.shift.close','pos.sale.create','pos.return.create','pharmacy.prescription.verify',
    'pharmacy.register.read'],
  Accountant: ['pos.refund.approve','pos.variance.approve','crm.customer.read','crm.quotation.read','crm.credit.override','intelligence.health.read'],
  'Inventory Manager': ['inventory.adjustment.create','inventory.transfer.create','inventory.transfer.dispatch',
    'inventory.transfer.receive','inventory.stock.receive','pharmacy.batch.receive','pharmacy.batch.manage',
    'intelligence.health.read','intelligence.action.approve','intelligence.purchasing.create'],
  'Wholesale Executive': ['crm.customer.read','crm.quotation.read','crm.quotation.create','crm.order.convert','pharmacy.trade.read','pharmacy.trade.manage','intelligence.health.read'],
};
const schema = new mongoose.Schema({
  tenantId: {type: mongoose.Schema.Types.ObjectId, required: true},
  name: {type:String, required:true, trim:true, maxlength:60},
  actions: [{type:String, enum:catalog.map(x=>x.key)}],
  members: [{type:mongoose.Schema.Types.ObjectId, ref:'User'}],
  updatedBy: {type:mongoose.Schema.Types.ObjectId, required:true},
}, { timestamps:true, optimisticConcurrency:true });
schema.index({tenantId:1,name:1},{unique:true});
schema.index({tenantId:1,members:1},{unique:true,partialFilterExpression:{'members.0':{$exists:true}}});
schema.plugin(require('../../middleware/tenantIsolationPlugin'));
const CustomRole = mongoose.model('CustomRole',schema);
function resolveActions(role, modules, denied, custom, disableExport) {
  const actions = posAccess(role, modules, denied);
  for (const [key,moduleId,,minimum,read] of definitions) {
    const level = modules[moduleId];
    const eligible = role === 'SUPER_ADMIN' || role === 'ADMIN' ||
      (minimum !== 'admin' && (role === 'MANAGER' || (role === 'USER' && minimum !== 'manager')));
    actions[key] = eligible && (level === 'FULL_ACCESS' || !!read && level === 'READ_ONLY');
  }
  if (custom) {
    const selected = new Set(custom.actions);
    for (const key of Object.keys(actions)) actions[key] &&= selected.has(key);
  }
  if (disableExport || !actions['crm.customer.read']) actions['crm.customer.export'] = false;
  return actions;
}
module.exports = { catalog, templates, CustomRole, resolveActions };
