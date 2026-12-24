/**
 * Enterprise Price & Tax Resolution Service (Integer Paise)
 * ─────────────────────────────────────────────────────────
 * Computes prorated pack/loose pricing, saved item discounts,
 * effective-dated GST splits, and GST-excluded gross profit in integer paise.
 */

'use strict';

/**
 * Resolves the effective GST rate and HSN code for an item on a given date.
 */
function resolveEffectiveTaxProfile(item, asOfDate = new Date()) {
  const profiles = Array.isArray(item.taxProfiles) ? item.taxProfiles : [];
  const asOfTime = new Date(asOfDate).getTime();

  const eligible = profiles
    .filter((p) => !p.effectiveFrom || new Date(p.effectiveFrom).getTime() <= asOfTime)
    .sort((a, b) => new Date(b.effectiveFrom || 0).getTime() - new Date(a.effectiveFrom || 0).getTime());

  if (eligible.length > 0) {
    return {
      taxRatePercent: eligible[0].taxRatePercent,
      hsnCode: eligible[0].hsnCode || item.hsn || '3004',
    };
  }

  return {
    taxRatePercent: item.taxRate != null ? Number(item.taxRate) : 5,
    hsnCode: item.hsn || '3004',
  };
}

/**
 * Calculates line-level pricing, GST, and GST-excluded gross profit in integer paise.
 *
 * @param {Object} params
 * @param {number} params.packMrpPaise - MRP of 1 sealed pack (e.g. 1 strip = 10000 paise)
 * @param {number} [params.packSellingPaise] - Optional override pack selling price before item discount
 * @param {number} params.discountPercent - Saved item discount (0..100)
 * @param {number} params.unitsPerPack - Base units per pack (e.g. 10 tablets/strip)
 * @param {number} params.baseUnitsDeducted - Whole-number base units sold (e.g. 5 tablets)
 * @param {number} params.unitCostPaise - Purchase cost per base unit in paise
 * @param {number} params.taxRatePercent - Effective GST percentage (e.g. 5, 12, 18)
 * @param {boolean} [params.taxInclusive=true] - Counter sales are typically MRP/tax-inclusive
 * @param {boolean} [params.isInterState=false] - IGST vs CGST+SGST
 */
function calculatePharmacyLinePaise({
  packMrpPaise,
  packSellingPaise = null,
  discountPercent = 0,
  unitsPerPack = 1,
  baseUnitsDeducted,
  unitCostPaise = 0,
  taxRatePercent = 5,
  taxInclusive = true,
  isInterState = false,
}) {
  const safeUnitsPerPack = Math.max(1, Math.trunc(unitsPerPack));
  const safeQty = Math.max(1, Math.trunc(baseUnitsDeducted));
  const basePackPricePaise = packSellingPaise != null ? Math.trunc(packSellingPaise) : Math.trunc(packMrpPaise);

  // Discounted pack price (e.g., 10000 paise with 15% off -> 8500 paise)
  const discountedPackPaise = Math.round((basePackPricePaise * (100 - discountPercent)) / 100);

  // Prorated total for requested base units (e.g., 5 tablets of 8500/10 -> 4250 paise)
  const grossBeforeDiscountPaise = Math.round((basePackPricePaise * safeQty) / safeUnitsPerPack);
  const netLinePaise = Math.round((discountedPackPaise * safeQty) / safeUnitsPerPack);
  const discountPaise = Math.max(0, grossBeforeDiscountPaise - netLinePaise);

  let taxablePaise;
  let totalTaxPaise;
  let lineTotalPaise;

  if (taxInclusive) {
    lineTotalPaise = netLinePaise;
    taxablePaise = Math.round((lineTotalPaise * 100) / (100 + taxRatePercent));
    totalTaxPaise = lineTotalPaise - taxablePaise;
  } else {
    taxablePaise = netLinePaise;
    totalTaxPaise = Math.round((taxablePaise * taxRatePercent) / 100);
    lineTotalPaise = taxablePaise + totalTaxPaise;
  }

  let cgstPaise = 0;
  let sgstPaise = 0;
  let igstPaise = 0;

  if (isInterState) {
    igstPaise = totalTaxPaise;
  } else {
    cgstPaise = Math.floor(totalTaxPaise / 2);
    sgstPaise = totalTaxPaise - cgstPaise;
  }

  const costPaise = Math.round(unitCostPaise * safeQty);
  const grossProfitPaise = taxablePaise - costPaise;
  const unitSellingPaise = Math.round(netLinePaise / safeQty);

  return {
    mrpPaise: Math.round((packMrpPaise * safeQty) / safeUnitsPerPack),
    unitSellingPaise,
    discountPaise,
    taxablePaise,
    cgstPaise,
    sgstPaise,
    igstPaise,
    totalTaxPaise,
    lineTotalPaise,
    costPaise,
    grossProfitPaise,
  };
}

module.exports = {
  resolveEffectiveTaxProfile,
  calculatePharmacyLinePaise,
};
