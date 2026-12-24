const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveActions,templates } = require('../src/core/permissions/business');
test('custom roles narrow base permissions, disabled export and read-only modules remain binding', () => {
  const modules = {crm:'FULL_ACCESS',companies:'FULL_ACCESS',adjustments:'FULL_ACCESS','counter-billing':'FULL_ACCESS'};
  const limited = resolveActions('MANAGER',modules,[],{actions:templates.Accountant},false);
  assert.equal(limited['crm.credit.override'],true);
  assert.equal(limited['pos.sale.create'],false);
  assert.equal(limited['pharmacy.prescription.verify'],false);
  assert.equal(resolveActions('MANAGER',modules,[],null,true)['crm.customer.export'],false);
  assert.equal(resolveActions('USER',modules)['crm.credit.override'],false);
  assert.equal(resolveActions('MANAGER',{crm:'READ_ONLY'})['crm.quotation.create'],false);
  assert.equal(resolveActions('MANAGER',modules,[],{actions:templates['Inventory Manager']})['inventory.adjustment.approve'],false);
});

test('role templates grant their own operations and separate approvals', () => {
  const {catalog} = require('../src/core/permissions/business');
  const modules = Object.fromEntries(catalog.map(action=>[action.moduleId,'FULL_ACCESS']));
  for (const [name,allowed,denied] of [
    ['Pharmacist','pharmacy.prescription.verify','crm.customer.export'],
    ['Accountant','pos.variance.approve','pharmacy.batch.recall'],
    ['Inventory Manager','inventory.transfer.dispatch','inventory.adjustment.approve'],
    ['Wholesale Executive','crm.quotation.create','crm.credit.override'],
  ]) {
    const policy = resolveActions('MANAGER',modules,[],{actions:templates[name]});
    assert.equal(policy[allowed],true,allowed);
    assert.equal(policy[denied],false,denied);
  }
});

test('intelligence actions honor module access, role minimum, and custom role narrowing', () => {
  const modules = { reports: 'FULL_ACCESS', 'purchase-orders': 'FULL_ACCESS', 'stock-in': 'FULL_ACCESS' };
  const adminPolicy = resolveActions('ADMIN', modules);
  assert.equal(adminPolicy['intelligence.health.read'], true);
  assert.equal(adminPolicy['intelligence.action.approve'], true);
  assert.equal(adminPolicy['intelligence.purchasing.create'], true);
  assert.equal(adminPolicy['intelligence.migration.commit'], true);

  const managerPolicy = resolveActions('MANAGER', modules);
  assert.equal(managerPolicy['intelligence.action.approve'], true);
  assert.equal(managerPolicy['intelligence.migration.commit'], false);

  const accountantPolicy = resolveActions('MANAGER', modules, [], { actions: templates.Accountant });
  assert.equal(accountantPolicy['intelligence.health.read'], true);
  assert.equal(accountantPolicy['intelligence.action.approve'], false);
  assert.equal(accountantPolicy['intelligence.purchasing.create'], false);

  const readOnlyReports = resolveActions('MANAGER', { reports: 'READ_ONLY', 'purchase-orders': 'READ_ONLY' });
  assert.equal(readOnlyReports['intelligence.health.read'], true);
  assert.equal(readOnlyReports['intelligence.action.approve'], false);
  assert.equal(readOnlyReports['intelligence.purchasing.create'], false);
});
