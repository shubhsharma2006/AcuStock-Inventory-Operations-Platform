const mongoose = require('mongoose');
const { enqueueSale } = require('../core/events/sales');
const Counter = require('../models/Counter');
const Item = require('../models/Item');
const InventoryLot = require('../models/InventoryLot');
const Invoice = require('../models/Invoice');
const IdempotencyRecord = require('../models/IdempotencyRecord');
const StockLedger = require('../models/StockLedger');
const ScheduleH1Register = require('../models/ScheduleH1Register');
const CashShift = require('../models/CashShift');
const { resolveEffectiveTaxProfile, calculatePharmacyLinePaise } = require('./pricingService');
const {
  buildInitialPackState,
  getSellablePackState,
  availableContainers,
  deductPhysicalPacks,
  normalizePackConfig,
  packStateToBaseUnits,
  assertLotInvariants,
} = require('./lotBucketService');

/**
 * Computes exact sealed-pack + loose-unit state from an integer base balance.
 * Legacy initial helper retained for backward compatibility; live stock movements
 * use physical pack transitions via lotBucketService.
 */
function computePackState(remainingQty, unitsPerPack = 1) {
  const safeUnits = Math.max(1, Math.trunc(unitsPerPack));
  const safeRemaining = Math.max(0, Math.trunc(remainingQty));
  return {
    sealedPacks: Math.floor(safeRemaining / safeUnits),
    looseUnitsAvailable: safeRemaining % safeUnits,
  };
}

/**
 * Atomically receives a supplier batch into InventoryLot + StockLedger.
 * Supports receiving in boxes/packs and converts to whole-number base units (e.g. tablets).
 */
async function receivePharmacyBatch({ tenantId, userId, userRole, payload, session: externalSession }) {
  const {
    productId,
    lotNumber,
    expiryDate,
    mfgDate = null,
    warehouseId = null,
    locationId = null,
    supplierId = null,
    receivedPacks = 0,
    receivedBoxes = 0,
    receivedBaseUnits = 0,
    invoicedBaseUnits = null,
    mrpPaise = null,
    costPaise = 0,
    notes = '',
  } = payload;

  if (!productId || !lotNumber || !expiryDate) {
    const err = new Error('productId, lotNumber, and expiryDate are required');
    err.statusCode = 400;
    throw err;
  }

  const parsedExpiry = new Date(expiryDate);
  if (Number.isNaN(parsedExpiry.getTime()) || parsedExpiry <= new Date()) {
    const err = new Error('Batch expiryDate must be a valid future date');
    err.statusCode = 400;
    throw err;
  }

  const receive = async session => {
    const item = await Item.findOne({ _id: productId, tenantId }).session(session);
    if (!item) {
      const err = new Error('Product not found in tenant catalog');
      err.statusCode = 404;
      throw err;
    }

    const unitsPerPack = Math.max(1, Math.trunc(item.verticalData?.unitsPerPack || 1));
    const packsPerBox = Math.max(1, Math.trunc(item.verticalData?.packsPerBox || 1));

    const totalBaseUnits =
      Math.trunc(receivedBoxes) * packsPerBox * unitsPerPack +
      Math.trunc(receivedPacks) * unitsPerPack +
      Math.trunc(receivedBaseUnits);

    if (!Number.isInteger(totalBaseUnits) || totalBaseUnits < 1) {
      const err = new Error('Total received base units must be an integer >= 1');
      err.statusCode = 400;
      throw err;
    }

    const resolvedInvoiced = invoicedBaseUnits != null ? Math.trunc(invoicedBaseUnits) : totalBaseUnits;
    const shortageQty = Math.max(0, resolvedInvoiced - totalBaseUnits);
    const sellablePackState = buildInitialPackState({
      boxes: receivedBoxes,
      packs: receivedPacks,
      looseUnits: receivedBaseUnits,
    });

    const resolvedMrpPaise = mrpPaise != null
      ? Math.trunc(mrpPaise)
      : (item.mrpPaise != null ? item.mrpPaise : Math.round((item.mrp || item.salesPrice || 0) * 100));

    const resolvedCostPaise = Math.trunc(costPaise || item.purchaseCostPaise || Math.round((item.purchasePrice || 0) * 100));

    const [lot] = await InventoryLot.create([{
      lotNumber: lotNumber.trim().toUpperCase(),
      productId: item._id,
      warehouseId: warehouseId || undefined,
      locationId: locationId || null,
      shelfBin: payload.shelfBin || '',
      initialQty: totalBaseUnits,
      remainingQty: totalBaseUnits,
      physicalOnHandQty: totalBaseUnits,
      reservedQty: 0,
      quarantinedQty: 0,
      expiredQty: 0,
      packsPerBox,
      unitsPerPack,
      sealedBoxes: sellablePackState.sealedBoxes,
      sealedPacks: sellablePackState.sealedPacks,
      looseUnitsAvailable: sellablePackState.looseUnits,
      sellablePackState,
      invoicedQty: resolvedInvoiced,
      shortageQty,
      mrpPaise: resolvedMrpPaise,
      costPaise: resolvedCostPaise,
      mfgDate: mfgDate ? new Date(mfgDate) : undefined,
      expiryDate: parsedExpiry,
      supplierId: supplierId || undefined,
      status: 'ACTIVE',
      phase2MigratedAt: new Date(),
      notes: notes || (shortageQty > 0 ? `Shortage recorded: ${shortageQty} units` : ''),
      tenantId,
    }], { session });
    assertLotInvariants(lot);

    await StockLedger.create([{
      productId: item._id,
      warehouseId: warehouseId || undefined,
      locationId: locationId || null,
      type: 'IN',
      quantity: totalBaseUnits,
      lotAllocations: [{
        lotId: lot._id,
        lotNumber: lot.lotNumber,
        quantity: totalBaseUnits,
        expiryDate: lot.expiryDate,
      }],
      transactionDetails: {
        transactionId: `RCV-${lot.lotNumber}`,
        transactionDate: new Date(),
      },
      createdBy: userId,
      role: userRole,
      tenantId,
    }], { session });

    return lot;
  };
  return externalSession ? receive(externalSession) : mongoose.connection.transaction(receive);
}

async function selectCheckoutLot(filter, mode, quantity, session) {
  const sort = { expiryDate: 1, _id: 1 };
  if (filter._id || (mode !== 'PACK' && mode !== 'BOX')) {
    return InventoryLot.findOne(filter).sort(sort).session(session);
  }
  const cursor = InventoryLot.find(filter).sort(sort).session(session).lean().cursor();
  try {
    for await (const lot of cursor) {
      if (availableContainers(lot, mode) >= quantity) return lot;
    }
    return null;
  } finally {
    await cursor.close();
  }
}

/**
 * Executes an atomic Counter Billing checkout in a single MongoDB replica-set transaction:
 * 1. Validates active, non-expired batch & split-dispensing policy
 * 2. Conditionally deducts integer base units from InventoryLot & updates sealed/loose pack state
 * 3. Computes prorated paise pricing, GST split, and GST-excluded gross profit
 * 4. Creates Invoice, StockLedger, and Schedule H1 Register entries
 */
async function executeCounterCheckout({ mayVerifyPrescription = false, tenantId, userId, userRole, payload, checkoutRequest, assignedWarehouseIds = [] }) {
  const {
    lines = [],
    customerMeta = {},
    isInterState = false,
    paymentMethod = 'CASH',
    paymentBreakdown = null,
    shiftId = null,
    notes = '',
    offlineMeta = null,
  } = payload;

  if (!Array.isArray(lines) || lines.length === 0) {
    const err = new Error('At least one line item is required for counter checkout');
    err.statusCode = 400;
    throw err;
  }

  if (paymentMethod === 'SPLIT' && (!Array.isArray(paymentBreakdown) || paymentBreakdown.length < 2)) {
    throw Object.assign(new Error('Split payment requires at least two tenders'), { statusCode: 400 });
  }
  if (paymentBreakdown != null && (!Array.isArray(paymentBreakdown) || paymentBreakdown.some(
    entry => !entry || !Number.isSafeInteger(entry.amountPaise) || entry.amountPaise <= 0 ||
      !['CASH', 'UPI', 'CARD', 'BANK_TRANSFER', 'CREDIT'].includes(String(entry.method).toUpperCase())
  ))) {
    throw Object.assign(new Error('Invalid tender method or amount in paise'), { statusCode: 400 });
  }
  const receiptKey = checkoutRequest && { tenantId, endpoint: checkoutRequest.endpoint, key: checkoutRequest.key };
  function replay(record) {
    const invoice = record.responseBody?.invoice;
    if (!invoice || record.requestHash !== checkoutRequest.requestHash || String(invoice.createdBy) !== String(userId)) {
      throw Object.assign(new Error('Checkout key already used for another request'), { statusCode: 409 });
    }
    return { ...invoice, idempotentReplay: true };
  }

  const session = await mongoose.startSession();
  try {
    let finalizedInvoice;
    let h1EntriesCount = 0;

    await session.withTransaction(async () => {
      if (receiptKey) {
        const previous = await IdempotencyRecord.findOne(receiptKey).session(session).lean();
        if (previous) {
          finalizedInvoice = replay(previous);
          return;
        }
      }
      const now = new Date();
      if (!mongoose.isObjectIdOrHexString(shiftId)) {
        throw Object.assign(new Error('Select an open cashier shift before checkout'), { statusCode: 400 });
      }
      // Writing the same shift as day-close makes the two transactions serialize.
      const activeShift = await CashShift.findOneAndUpdate(
        { _id: shiftId, tenantId, openedBy: userId, status: 'OPEN' },
        { $inc: { counterBillCount: 1 } },
        { session, new: true }
      );
      if (!activeShift) {
        throw Object.assign(new Error('Select an open shift belonging to this cashier'), { statusCode: 409, code: 'POS_SHIFT_CLOSED' });
      }

      if (assignedWarehouseIds.length && !assignedWarehouseIds.some(id => String(id) === String(activeShift.warehouseId))) {
        throw Object.assign(new Error('Open a counter at an assigned location'), { statusCode: 403 });
      }
      let verification;
      const invoiceLines = [];
      const h1Queue = [];

      let totalTaxablePaise = 0;
      let totalCgstPaise = 0;
      let totalSgstPaise = 0;
      let totalIgstPaise = 0;
      let grandTotalPaise = 0;
      let totalCostPaise = 0;
      let totalGrossProfitPaise = 0;

      for (const reqLine of lines) {
        const {
          productId,
          lotId = null,
          dispenseMode = 'PACK',
          quantity,
          discountPercentOverride = null,
        } = reqLine;

        const reqQty = Math.trunc(Number(quantity));
        if (!productId || !Number.isInteger(reqQty) || reqQty < 1) {
          const err = new Error('Each line requires a valid productId and integer quantity >= 1');
          err.statusCode = 400;
          throw err;
        }

        const item = await Item.findOne({ _id: productId, tenantId }).session(session);
        if (!item) {
          const err = new Error(`Medicine/Item ${productId} not found`);
          err.statusCode = 404;
          throw err;
        }

        const vertical = item.verticalData || {};
        const scheduleClass = (vertical.scheduleClass || 'OTC').toUpperCase();

        if (scheduleClass === 'X' || !['OTC','H','H1'].includes(scheduleClass)) {
          throw Object.assign(new Error('This medicine requires a separate dispensing workflow.'), { statusCode:403 });
        }
        if (!verification && (scheduleClass !== 'OTC' || vertical.prescriptionRequired)) {
          verification = await require('../core/permissions/prescription').verifyPrescription({
            tenantId,userId,mayVerifyPrescription,customerMeta,session,now,
          });
        }

        // Locate non-expired ACTIVE lot (explicit lotId or FEFO)
        const location = activeShift.warehouseId ? { warehouseId: activeShift.warehouseId } : {};
        const lotQuery = {
          ...location,
          tenantId,
          productId: item._id,
          status: 'ACTIVE',
          expiryDate: { $gt: now },
          remainingQty: { $gte: reqQty },
        };
        if (lotId) {
          lotQuery._id = lotId;
        } else if (dispenseMode === 'PACK' || dispenseMode === 'BOX') {
          const factors = [reqQty, { $ifNull: ['$unitsPerPack', 1] }];
          if (dispenseMode === 'BOX') factors.push({ $ifNull: ['$packsPerBox', 1] });
          lotQuery.$expr = { $gte: ['$remainingQty', { $multiply: factors }] };
        }

        const candidateLot = await selectCheckoutLot(lotQuery, dispenseMode, reqQty, session);

        if (!candidateLot) {
          // Provide specific diagnostic if explicit lot was expired/blocked
          if (lotId) {
            const inspected = await InventoryLot.findOne({ _id: lotId, tenantId, ...location }).session(session);
            if (inspected && (!['ACTIVE', 'DEPLETED'].includes(inspected.status) || new Date(inspected.expiryDate) <= now)) {
              const err = new Error(`Batch "${inspected.lotNumber}" is expired or blocked and cannot be billed.`);
              err.code = 'PHARMA_BATCH_EXPIRED';
              err.statusCode = 400;
              throw err;
            }
          }
          const err = new Error(`Insufficient sellable non-expired stock for "${item.name}" (requested ${reqQty} ${dispenseMode}).`);
          err.code = 'INVENTORY_INSUFFICIENT_STOCK';
          err.statusCode = 409;
          throw err;
        }

        const lotPackConfig = normalizePackConfig(candidateLot);
        const { unitsPerPack } = lotPackConfig;
        if (dispenseMode === 'LOOSE' && unitsPerPack > 1 && !vertical.allowSplitDispensing) {
          const err = new Error(`Split dispensing is not permitted for "${item.name}". Sell in sealed packs.`);
          err.statusCode = 400;
          throw err;
        }
        const currentSellableState = getSellablePackState(candidateLot);
        const { nextState: nextPackState, baseUnits: baseUnitsDeducted } = deductPhysicalPacks(
          currentSellableState,
          lotPackConfig,
          { dispenseMode, qty: reqQty }
        );

        const nextRemaining = candidateLot.remainingQty - baseUnitsDeducted;
        const hasOtherBuckets =
          (candidateLot.reservedQty || 0) > 0 ||
          (candidateLot.quarantinedQty || 0) > 0 ||
          (candidateLot.expiredQty || 0) > 0;
        const nextStatus = nextRemaining === 0 && !hasOtherBuckets ? 'DEPLETED' : 'ACTIVE';

        // Atomic conditional update verifying balance & physical pack counters inside transaction
        const updatedLot = await InventoryLot.findOneAndUpdate(
          {
            _id: candidateLot._id,
            tenantId,
            status: 'ACTIVE',
            expiryDate: { $gt: now },
            remainingQty: { $gte: baseUnitsDeducted },
          },
          {
            $inc: {
              remainingQty: -baseUnitsDeducted,
              physicalOnHandQty: -baseUnitsDeducted,
            },
            $set: {
              sellablePackState: nextPackState,
              sealedBoxes: nextPackState.sealedBoxes,
              sealedPacks: nextPackState.sealedPacks,
              looseUnitsAvailable: nextPackState.looseUnits,
              status: nextStatus,
            },
          },
          { new: true, session }
        );

        if (!updatedLot) {
          const err = new Error(`Concurrent stock conflict on batch "${candidateLot.lotNumber}". Please retry.`);
          err.statusCode = 409;
          throw err;
        }
        assertLotInvariants(updatedLot);

        // Price & GST computation in integer paise
        const taxProfile = resolveEffectiveTaxProfile(item, now);
        const packMrpPaise = candidateLot.mrpPaise != null
          ? candidateLot.mrpPaise
          : (item.mrpPaise != null ? item.mrpPaise : Math.round((item.mrp || item.salesPrice || 0) * 100));

        const lotCostTotal = candidateLot.costPaise != null
          ? candidateLot.costPaise
          : (item.purchaseCostPaise != null ? item.purchaseCostPaise : Math.round((item.purchasePrice || 0) * 100));

        // Assume lot costPaise is per pack when unitsPerPack > 1 unless already base unit
        const unitCostPaise = Math.round(lotCostTotal / unitsPerPack);
        const discountPercent = discountPercentOverride != null
          ? Number(discountPercentOverride)
          : Number(vertical.defaultDiscountPercent || 0);

        const priced = calculatePharmacyLinePaise({
          packMrpPaise,
          discountPercent,
          unitsPerPack,
          baseUnitsDeducted,
          unitCostPaise,
          taxRatePercent: taxProfile.taxRatePercent,
          taxInclusive: true,
          isInterState,
        });

        totalTaxablePaise += priced.taxablePaise;
        totalCgstPaise += priced.cgstPaise;
        totalSgstPaise += priced.sgstPaise;
        totalIgstPaise += priced.igstPaise;
        grandTotalPaise += priced.lineTotalPaise;
        totalCostPaise += priced.costPaise;
        totalGrossProfitPaise += priced.grossProfitPaise;

        invoiceLines.push({
          productId: item._id,
          name: item.name,
          sku: item.sku || '',
          hsnCode: taxProfile.hsnCode,
          uom: dispenseMode === 'LOOSE' ? 'TABLET' : (item.uom || 'STRIP'),
          quantity: reqQty,
          unitPrice: priced.unitSellingPaise / 100,
          discountPercent,
          taxRatePercent: taxProfile.taxRatePercent,
          taxableAmount: priced.taxablePaise / 100,
          cgstAmount: priced.cgstPaise / 100,
          sgstAmount: priced.sgstPaise / 100,
          igstAmount: priced.igstPaise / 100,
          lineTotal: priced.lineTotalPaise / 100,
          lotId: updatedLot._id,
          batchNumber: updatedLot.lotNumber,
          expiryDate: updatedLot.expiryDate,
          dispenseMode,
          baseUnitsDeducted,
          mrpPaise: priced.mrpPaise,
          unitSellingPaise: priced.unitSellingPaise,
          discountPaise: priced.discountPaise,
          taxablePaise: priced.taxablePaise,
          cgstPaise: priced.cgstPaise,
          sgstPaise: priced.sgstPaise,
          igstPaise: priced.igstPaise,
          costPaise: priced.costPaise,
          grossProfitPaise: priced.grossProfitPaise,
          lineTotalPaise: priced.lineTotalPaise,
        });

        // Write StockLedger movement
        await StockLedger.create([{
          productId: item._id,
          warehouseId: updatedLot.warehouseId || undefined,
          locationId: updatedLot.locationId || null,
          type: 'OUT',
          quantity: baseUnitsDeducted,
          lotAllocations: [{
            lotId: updatedLot._id,
            lotNumber: updatedLot.lotNumber,
            quantity: baseUnitsDeducted,
            expiryDate: updatedLot.expiryDate,
          }],
          partyDetails: {
            customerName: customerMeta.patientName || 'Walk-in Patient',
            customerPhone: customerMeta.patientPhone || '',
          },
          transactionDetails: {
            paymentMethod,
            transactionDate: now,
          },
          createdBy: userId,
          role: userRole,
          tenantId,
        }], { session });

        if (scheduleClass === 'H1') {
          h1Queue.push({
            productId: item._id,
            medicineName: item.name,
            lotId: updatedLot._id,
            batchNumber: updatedLot.lotNumber,
            quantityDispensed: baseUnitsDeducted,
          });
        }
      }

      const totalTaxPaise = totalCgstPaise + totalSgstPaise + totalIgstPaise;

      const normalizedPayments = Array.isArray(paymentBreakdown) && paymentBreakdown.length > 0
        ? paymentBreakdown.map((p) => ({
            method: String(p.method || 'CASH').toUpperCase(),
            amountPaise: p.amountPaise,
          }))
        : [{ method: String(paymentMethod || 'CASH').toUpperCase(), amountPaise: grandTotalPaise }];

      const paymentSumPaise = normalizedPayments.reduce((s, p) => s + p.amountPaise, 0);
      if (paymentSumPaise !== grandTotalPaise) {
        const err = new Error(
          `Split payment total (${paymentSumPaise} paise) must equal invoice grandTotal (${grandTotalPaise} paise)`
        );
        err.statusCode = 400;
        throw err;
      }

      const creditPortionPaise = normalizedPayments
        .filter((p) => p.method === 'CREDIT')
        .reduce((s, p) => s + p.amountPaise, 0);
      const paidPortionPaise = grandTotalPaise - creditPortionPaise;
      const invStatus =
        creditPortionPaise === 0
          ? 'PAID'
          : paidPortionPaise > 0
          ? 'PARTIALLY_PAID'
          : 'ISSUED';

      const invoiceNumber = await Counter.getNextSequence(tenantId, 'COUNTER_INVOICE', 'CB', 8, session);
      const [invoice] = await Invoice.create([{
        invoiceNumber,
        saleChannel: 'COUNTER',
        prescriptionVerification: verification,
        shiftId: activeShift._id,
        counterCode: activeShift.counterCode,
        paymentBreakdown: normalizedPayments,
        totalsPaise: {
          taxablePaise: totalTaxablePaise,
          cgstPaise: totalCgstPaise,
          sgstPaise: totalSgstPaise,
          igstPaise: totalIgstPaise,
          totalTaxPaise,
          grandTotalPaise,
          costPaise: totalCostPaise,
          grossProfitPaise: totalGrossProfitPaise,
        },
        customerMeta: {
          patientName: customerMeta.patientName || 'Walk-in Patient',
          patientPhone: customerMeta.patientPhone || '',
          doctorName: customerMeta.doctorName || '',
          prescriptionRef: customerMeta.prescriptionRef || '',
        },
        invoiceDate: now,
        dueDate: creditPortionPaise > 0 ? new Date(now.getTime() + 15 * 86400000) : now,
        billingAddress: {
          name: customerMeta.patientName || 'Walk-in Patient',
        },
        items: invoiceLines,
        financialSummary: {
          taxableAmount: totalTaxablePaise / 100,
          cgst: totalCgstPaise / 100,
          sgst: totalSgstPaise / 100,
          igst: totalIgstPaise / 100,
          totalTax: totalTaxPaise / 100,
          roundOff: 0,
          grandTotal: grandTotalPaise / 100,
          amountPaid: paidPortionPaise / 100,
          amountDue: creditPortionPaise / 100,
          isInterState,
        },
        status: invStatus,
        paymentTerms: creditPortionPaise > 0 ? 'NET_15' : 'COD',
        notes: [
          notes || `Counter Bill (${paymentMethod}) | Gross Profit: Rs.${(totalGrossProfitPaise / 100).toFixed(2)}`,
          offlineMeta?.provisionalNumber ? `Offline Ref: ${String(offlineMeta.provisionalNumber).slice(0, 64)}` : '',
        ].filter(Boolean).join(' | '),
        createdBy: userId,
        tenantId,
      }], { session });

      if (h1Queue.length > 0) {
        await ScheduleH1Register.create(
          h1Queue.map((entry) => ({
            ...entry,
            invoiceId: invoice._id,
            invoiceNumber: invoice.invoiceNumber,
            patientName: customerMeta.patientName,
            patientPhone: customerMeta.patientPhone || '',
            doctorName: customerMeta.doctorName,
            prescriptionRef: customerMeta.prescriptionRef || '',
            dispensedAt: now,
            dispensedBy: userId,
            tenantId,
          })),
          { session }
        );
        h1EntriesCount = h1Queue.length;
      }

      await enqueueSale({
        tenantId, shiftId, warehouseId: activeShift.warehouseId, invoiceId: invoice._id, amountPaise: grandTotalPaise,
      }, session);
      finalizedInvoice = {
        ...invoice.toObject(),
        totalsPaise: {
          taxablePaise: totalTaxablePaise,
          totalTaxPaise,
          grandTotalPaise,
          grossProfitPaise: totalGrossProfitPaise,
        },
        h1EntriesCount,
      };
      if (receiptKey) {
        await IdempotencyRecord.create([{
          ...receiptKey, requestHash: checkoutRequest.requestHash, status: 'COMPLETED',
          responseStatus: 201, responseBody: { success: true, invoice: finalizedInvoice }, expiresAt: null,
        }], { session });
      }
    });

    return finalizedInvoice;
  } catch (err) {
    if (receiptKey && err.code === 11000) {
      const committed = await IdempotencyRecord.findOne(receiptKey).lean();
      if (committed) return replay(committed);
    }
    throw err;
  } finally {
    await session.endSession();
  }
}

module.exports = {
  computePackState,
  receivePharmacyBatch,
  executeCounterCheckout,
};
