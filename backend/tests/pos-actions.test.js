'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { posAccess, catalog } = require('../src/core/permissions/pos');

test('POS action grants depend on module, explicit restrictions and supervisor status', () => {
  const modules = { 'counter-billing': 'FULL_ACCESS', reports: 'FULL_ACCESS', rma: 'FULL_ACCESS' };
  for (const { key, moduleId, supervisor } of catalog) {
    assert.equal(posAccess('MANAGER', modules)[key], true);
    assert.equal(posAccess('USER', modules)[key], !supervisor);
    assert.equal(posAccess('ADMIN', modules, [key])[key], false);
    assert.equal(posAccess('MANAGER', { ...modules, [moduleId]: 'READ_ONLY' })[key], false);
    assert.equal(posAccess('MANAGER', {})[key], false);
    assert.equal(posAccess('UNKNOWN', modules)[key], false);
  }
});
