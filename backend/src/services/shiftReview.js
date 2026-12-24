'use strict';

// Historical shifts without a checkout counter must not look like verified zeroes.
function shiftReview(shift, invoiceCount, liveCalc) {
  const issues = [];
  const closed = shift.status === 'CLOSED';
  const recorded = Number.isSafeInteger(shift.counterBillCount) ? shift.counterBillCount : null;
  if (recorded !== null && recorded !== invoiceCount) issues.push('BILL_COUNT');
  if (closed && shift.expectedCashPaise !== liveCalc.expectedCashPaise) issues.push('EXPECTED_CASH');
  const variance = closed && Number.isSafeInteger(shift.countedCashPaise)
    ? shift.countedCashPaise - liveCalc.expectedCashPaise : null;
  if (closed && (variance === null || variance !== shift.variancePaise)) issues.push('VARIANCE_RECORD');
  return { invoiceCount, recorded, issues, countedVariancePaise: variance };
}
module.exports = { shiftReview };
