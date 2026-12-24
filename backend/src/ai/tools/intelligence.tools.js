'use strict';

const {
  getDailyHealthReport,
  runLossPreventionScan,
} = require('../../services/lossPreventionService');
const { getSmartPurchasingPlan } = require('../forecasting/demandForecastService');

async function getDailyLossReport(context) {
  const report = await getDailyHealthReport({ tenantId: context.tenantId });
  return {
    potentialLossRupees: Math.round((report.potentialLossPaise || 0) / 100),
    recoverableRupees: Math.round((report.recoverablePaise || 0) / 100),
    capitalBlockedDeadStockRupees: Math.round((report.capitalBlockedDeadStockPaise || 0) / 100),
    realizedSavingsThisMonthRupees: Math.round((report.realizedSavingsThisMonthPaise || 0) / 100),
    actionsRequiringReview: report.actionsRequiringReview,
    topActions: (report.openActions || []).slice(0, 5).map((a) => ({
      id: String(a._id),
      type: a.actionType,
      severity: a.severity,
      title: a.title,
      recoverableRupees: Math.round((a.recoverablePaise || 0) / 100),
      requiresHumanApproval: true,
    })),
  };
}

async function getSmartPurchasingPlanTool(context, { budgetRupees = 0, targetCoverDays = 30 } = {}) {
  const plan = await getSmartPurchasingPlan({
    tenantId: context.tenantId,
    budgetPaise: Math.round((Number(budgetRupees) || 0) * 100),
    targetCoverDays: Number(targetCoverDays) || 30,
  });

  return {
    targetCoverDays: plan.targetCoverDays,
    budgetRupees: Math.round((plan.budgetPaise || 0) / 100),
    allocatedSpendRupees: Math.round((plan.allocatedSpendPaise || 0) / 100),
    recommendations: (plan.recommendations || []).slice(0, 10).map((r) => ({
      productName: r.name,
      sku: r.sku,
      daysOfCover: r.daysOfCover,
      recommendedQty: r.recommendedQty,
      bestSupplierName: r.bestSupplierName,
      estimatedSpendRupees: Math.round((r.estimatedOrderCostPaise || 0) / 100),
      withinBudget: r.withinBudget,
    })),
    requiresHumanApproval: true,
  };
}

async function stageLossPreventionScanTool(context) {
  const res = await runLossPreventionScan({ tenantId: context.tenantId });
  return {
    actionsCreated: res.actionsCreated,
    actionsRequiringReview: res.actionsRequiringReview,
    recoverableRupees: Math.round((res.recoverablePaise || 0) / 100),
    message: 'Recommendations staged in Morning Health Dashboard. Owner approval is required to execute.',
  };
}

module.exports = {
  getDailyLossReport,
  getSmartPurchasingPlanTool,
  stageLossPreventionScanTool,
};
