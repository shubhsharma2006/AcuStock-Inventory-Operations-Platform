'use strict';

const Invoice = require('../models/Invoice');
const Company = require('../models/Company');
const Notification = require('../models/Notification');
const Tenant = require('../models/Tenant');

/**
 * Pure analyzer: finds counter-bill patients due for a chronic refill (default 27–33 days ago).
 */
function findDuePatientRefills({ invoices = [], now = new Date(), cycleDays = 30, windowDays = 3 }) {
  const minAgeMs = (cycleDays - windowDays) * 86400000;
  const maxAgeMs = (cycleDays + windowDays) * 86400000;
  const nowMs = new Date(now).getTime();
  const seen = new Set();
  const reminders = [];

  for (const inv of invoices) {
    if (inv.status === 'CANCELLED' || !inv.invoiceDate) continue;
    const ageMs = nowMs - new Date(inv.invoiceDate).getTime();
    if (ageMs < minAgeMs || ageMs > maxAgeMs) continue;

    const phone = String(inv.customerMeta?.patientPhone || inv.billingAddress?.phone || '').trim();
    const patientName = String(inv.customerMeta?.patientName || inv.billingAddress?.name || '').trim();
    if (!phone || !patientName) continue;

    const dedupe = `${phone}:${(inv.items?.[0]?.name || '').toLowerCase()}`;
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);

    const medicines = (inv.items || []).map((i) => i.name).filter(Boolean).slice(0, 3);
    reminders.push({
      invoiceId: inv._id,
      invoiceNumber: inv.invoiceNumber,
      patientName,
      patientPhone: phone,
      lastPurchaseDate: inv.invoiceDate,
      medicines,
      whatsappMessage: `Hi ${patientName}, your ${cycleDays}-day refill for ${medicines.join(', ')} (Bill ${inv.invoiceNumber}) is due. Reply YES to reserve stock for pickup or delivery.`,
    });
  }

  return reminders;
}

/**
 * Pure analyzer: buckets overdue B2B wholesale/credit invoices into dunning tiers.
 */
function findOverdueDunningAccounts({ invoices = [], now = new Date() }) {
  const nowMs = new Date(now).getTime();
  const byBuyer = new Map();

  for (const inv of invoices) {
    if (['PAID', 'CANCELLED', 'DRAFT'].includes(inv.status)) continue;
    const amountDue = Number(inv.financialSummary?.amountDue) || 0;
    if (amountDue <= 0 || !inv.dueDate) continue;

    const daysOverdue = Math.floor((nowMs - new Date(inv.dueDate).getTime()) / 86400000);
    if (daysOverdue < 7) continue;

    const buyerId = String(inv.companyId?._id || inv.companyId || inv.billingAddress?.name || inv._id);
    const buyerName = inv.companyId?.name || inv.billingAddress?.name || 'Buyer';
    const rec = byBuyer.get(buyerId) || {
      companyId: inv.companyId?._id || inv.companyId || null,
      buyerName,
      phone: inv.companyId?.phone || inv.billingAddress?.phone || '',
      maxDaysOverdue: 0,
      totalOverdueAmount: 0,
      invoiceNumbers: [],
    };
    rec.maxDaysOverdue = Math.max(rec.maxDaysOverdue, daysOverdue);
    rec.totalOverdueAmount = Math.round((rec.totalOverdueAmount + amountDue) * 100) / 100;
    rec.invoiceNumbers.push(inv.invoiceNumber);
    byBuyer.set(buyerId, rec);
  }

  const results = [];
  for (const rec of byBuyer.values()) {
    const tier =
      rec.maxDaysOverdue >= 30
        ? '30d_CREDIT_HOLD_WARNING'
        : rec.maxDaysOverdue >= 15
        ? '15d_FIRM'
        : '7d_GENTLE';
    results.push({ ...rec, tier });
  }
  return results.sort((a, b) => b.totalOverdueAmount - a.totalOverdueAmount);
}

async function runCrmAutomationSweep({ tenantId, branchFilter = {}, now = new Date() }) {
  const fortyDaysAgo = new Date(new Date(now).getTime() - 40 * 86400000);
  const [recentCounterInvoices, overdueInvoices, tenant] = await Promise.all([
    Invoice.find({ tenantId, ...branchFilter, invoiceDate: { $gte: fortyDaysAgo } })
      .select('invoiceNumber invoiceDate status customerMeta billingAddress items')
      .read('secondaryPreferred')
      .lean(),
    Invoice.find({ tenantId, ...branchFilter, status: { $in: ['ISSUED', 'PARTIALLY_PAID', 'OVERDUE'] } })
      .populate('companyId', 'name phone')
      .select('invoiceNumber dueDate status companyId billingAddress financialSummary')
      .read('secondaryPreferred')
      .lean(),
    Tenant.findById(tenantId).select('ownerId').lean(),
  ]);

  const refills = findDuePatientRefills({ invoices: recentCounterInvoices, now });
  const dunning = findOverdueDunningAccounts({ invoices: overdueInvoices, now });

  if (tenant?.ownerId && (refills.length > 0 || dunning.length > 0)) {
    await Notification.create({
      userId: tenant.ownerId,
      tenantId,
      type: 'CRM_AUTOMATION_SUMMARY',
      title: `CRM Automation: ${refills.length} refill(s), ${dunning.length} overdue account(s)`,
      message: `${refills.length} patient refill reminders ready · ${dunning.filter((d) => d.tier === '30d_CREDIT_HOLD_WARNING').length} account(s) at 30d+ credit warning.`,
      priority: dunning.some((d) => d.tier === '30d_CREDIT_HOLD_WARNING') ? 'HIGH' : 'MEDIUM',
    }).catch(() => {});
  }

  return { refillsCount: refills.length, dunningCount: dunning.length, refills, dunning };
}

module.exports = {
  findDuePatientRefills,
  findOverdueDunningAccounts,
  runCrmAutomationSweep,
};
