import assert from "node:assert/strict";
import test from "node:test";
import {
  buildProvisionalNumber,
  deductQueuedBillsFromCatalog,
  searchCachedCatalog,
  syncOfflineBillsWith,
} from "../src/lib/pos-offline-store.ts";
import { buildEscPosReceiptBytes } from "../src/lib/thermal-printer.ts";

test("offline catalog search deducts pending offline bills from FEFO lot balances", () => {
  const items = [
    {
      _id: "med-1",
      name: "Dolo 650",
      barcode: "89012345",
      sku: "DOLO-650",
      uom: "STRIP",
      taxRate: 12,
      activeLots: [
        {
          _id: "lot-1",
          lotNumber: "B100",
          expiryDate: "2028-01-01T00:00:00.000Z",
          remainingQty: 30, // 3 packs of 10
          sealedPacks: 3,
          availablePacks: 3,
          looseUnitsAvailable: 0,
          unitsPerPack: 10,
          mrpPaise: 3000,
        },
      ],
    },
  ];

  const queuedBills = [
    {
      idempotencyKey: "key-1",
      provisionalNumber: buildProvisionalNumber("shift1234", 100001),
      shiftId: "shift1234",
      createdAt: "2026-12-24T10:00:00.000Z",
      status: "PENDING",
      payload: {
        lines: [{ productId: "med-1", lotId: "lot-1", dispenseMode: "PACK", quantity: 2 }],
        customerMeta: { patientName: "", patientPhone: "", doctorName: "", prescriptionRef: "", verified: false },
        paymentMethod: "CASH",
        shiftId: "shift1234",
        offlineMeta: { provisionalNumber: "OFF-1234-100001", queuedAt: "2026-12-24T10:00:00.000Z" },
      },
      receiptPreview: {
        _id: "offline-key-1",
        invoiceNumber: "OFF-1234-100001",
        invoiceDate: "2026-12-24T10:00:00.000Z",
        items: [{
          name: "Dolo 650",
          batchNumber: "B100",
          expiryDate: "2028-01-01T00:00:00.000Z",
          dispenseMode: "PACK",
          quantity: 2,
          baseUnitsDeducted: 20,
          discountPercent: 0,
          lineTotalPaise: 6000,
          taxablePaise: 6000,
          cgstPaise: 0,
          sgstPaise: 0,
          grossProfitPaise: 0,
        }],
        totalsPaise: { taxablePaise: 6000, totalTaxPaise: 0, grandTotalPaise: 6000, grossProfitPaise: 0 },
      },
    },
  ];

  const deducted = deductQueuedBillsFromCatalog(items, queuedBills, new Date("2026-12-24T10:05:00.000Z"));
  assert.equal(deducted[0].activeLots[0].remainingQty, 10);
  assert.equal(deducted[0].activeLots[0].availablePacks, 1);

  const exact = searchCachedCatalog(items, "89012345", queuedBills, new Date("2026-12-24T10:05:00.000Z"));
  assert.equal(exact.exactProductId, "med-1");
  assert.equal(exact.items[0].activeLots[0].availablePacks, 1);
});

test("syncOfflineBillsWith promotes synced bills and flags server stock conflicts without dropping them", async () => {
  const makeBill = (key) => ({
    idempotencyKey: key,
    provisionalNumber: `OFF-POS-${key}`,
    shiftId: "shift1",
    createdAt: "2026-12-24T10:00:00.000Z",
    status: "PENDING",
    payload: {
      lines: [{ productId: "p1", lotId: "l1", dispenseMode: "PACK", quantity: 1 }],
      customerMeta: { patientName: "", patientPhone: "", doctorName: "", prescriptionRef: "", verified: false },
      paymentMethod: "CASH",
      shiftId: "shift1",
      offlineMeta: { provisionalNumber: `OFF-POS-${key}`, queuedAt: "2026-12-24T10:00:00.000Z" },
    },
    receiptPreview: {
      _id: key,
      invoiceNumber: `OFF-POS-${key}`,
      invoiceDate: "2026-12-24T10:00:00.000Z",
      items: [],
      totalsPaise: { taxablePaise: 1000, totalTaxPaise: 0, grandTotalPaise: 1000, grossProfitPaise: 0 },
    },
  });

  const updates = [];
  const result = await syncOfflineBillsWith(
    [makeBill("k1"), makeBill("k2")],
    async (bill) => {
      if (bill.idempotencyKey === "k2") throw new Error("Insufficient stock for batch B1");
      return { invoice: { invoiceNumber: "INV-2026-0001" } };
    },
    async (updated) => { updates.push(updated); }
  );

  assert.equal(result.synced, 1);
  assert.equal(result.conflicts, 1);
  assert.equal(updates[0].status, "SYNCED");
  assert.equal(updates[0].officialInvoiceNumber, "INV-2026-0001");
  assert.equal(updates[1].status, "CONFLICT");
  assert.match(updates[1].errorMessage, /Insufficient stock/);
});

test("buildEscPosReceiptBytes emits ESC @ init, receipt lines, GS V cut, and drawer kick", () => {
  const bytes = buildEscPosReceiptBytes({
    storeName: "AcuStock Pharmacy",
    invoiceNumber: "OFF-1234-000001",
    invoiceDate: "2026-12-24",
    items: [{ name: "Dolo 650", batchNumber: "B100", baseUnitsDeducted: 10, lineTotalPaise: 3000 }],
    totalsPaise: { taxablePaise: 2679, totalTaxPaise: 321, grandTotalPaise: 3000 },
    isOfflineProvisional: true,
    openCashDrawer: true,
  });

  assert.equal(bytes[0], 0x1b);
  assert.equal(bytes[1], 0x40);
  const text = Buffer.from(bytes).toString("latin1");
  assert.match(text, /AcuStock Pharmacy/);
  assert.match(text, /OFFLINE PROVISIONAL RECEIPT/);
  assert.match(text, /Dolo 650/);
  // GS V 0 (cut) followed by ESC p 0 (drawer kick)
  assert.equal(bytes[bytes.length - 8], 0x1d);
  assert.equal(bytes[bytes.length - 7], 0x56);
  assert.equal(bytes[bytes.length - 5], 0x1b);
  assert.equal(bytes[bytes.length - 4], 0x70);
});
