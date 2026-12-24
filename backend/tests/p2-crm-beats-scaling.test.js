'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  findDuePatientRefills,
  findOverdueDunningAccounts,
} = require('../src/services/crmAutomationService');

test('findDuePatientRefills identifies chronic 27-33 day refill candidates and skips non-due bills', () => {
  const now = new Date('2026-12-24T12:00:00.000Z');
  const dueDate = new Date(now.getTime() - 30 * 86400000).toISOString();
  const tooRecent = new Date(now.getTime() - 10 * 86400000).toISOString();

  const refills = findDuePatientRefills({
    now,
    invoices: [
      {
        _id: 'inv-1',
        invoiceNumber: 'POS-101',
        invoiceDate: dueDate,
        status: 'PAID',
        customerMeta: { patientName: 'Ramesh Sharma', patientPhone: '9876543210' },
        items: [{ name: 'Metformin 500' }],
      },
      {
        _id: 'inv-2',
        invoiceNumber: 'POS-102',
        invoiceDate: tooRecent,
        status: 'PAID',
        customerMeta: { patientName: 'Sita', patientPhone: '9999999999' },
        items: [{ name: 'Dolo 650' }],
      },
    ],
  });

  assert.equal(refills.length, 1);
  assert.equal(refills[0].patientName, 'Ramesh Sharma');
  assert.match(refills[0].whatsappMessage, /Metformin 500/);
});

test('findOverdueDunningAccounts buckets overdue wholesale invoices into dunning tiers', () => {
  const now = new Date('2026-12-24T12:00:00.000Z');
  const dunning = findOverdueDunningAccounts({
    now,
    invoices: [
      {
        invoiceNumber: 'INV-10',
        dueDate: new Date(now.getTime() - 35 * 86400000).toISOString(),
        status: 'OVERDUE',
        companyId: { _id: 'c1', name: 'City Medicos', phone: '9811111111' },
        financialSummary: { amountDue: 15000 },
      },
      {
        invoiceNumber: 'INV-11',
        dueDate: new Date(now.getTime() - 10 * 86400000).toISOString(),
        status: 'ISSUED',
        companyId: { _id: 'c2', name: 'Care Pharmacy', phone: '9822222222' },
        financialSummary: { amountDue: 4000 },
      },
      {
        invoiceNumber: 'INV-12',
        dueDate: new Date(now.getTime() - 2 * 86400000).toISOString(),
        status: 'ISSUED',
        companyId: { _id: 'c3', name: 'Fresh Buyer' },
        financialSummary: { amountDue: 1000 },
      },
    ],
  });

  assert.equal(dunning.length, 2);
  assert.equal(dunning[0].buyerName, 'City Medicos');
  assert.equal(dunning[0].tier, '30d_CREDIT_HOLD_WARNING');
  assert.equal(dunning[1].buyerName, 'Care Pharmacy');
  assert.equal(dunning[1].tier, '7d_GENTLE');
});
