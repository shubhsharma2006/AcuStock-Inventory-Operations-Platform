'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');
const mongoose = require('mongoose');

const {
  generateCounterReceiptPdf,
  generateTradeGstInvoicePdf,
} = require('../src/services/pdfGenerator');

function collectPdfBuffer(generatorFn, invoice, tenant) {
  return new Promise((resolve, reject) => {
    const stream = new PassThrough();
    const chunks = [];
    stream.on('data', (chunk) => chunks.push(chunk));
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
    generatorFn(invoice, tenant, stream);
  });
}

test('Commercial SaaS C3 — 80mm Counter POS Receipt & A4 B2B Pharma GST PDF Generators', async (t) => {
  const tenant = {
    name: 'Apex Pharmacy & Distributors',
    branding: {
      taxId: '27AABCU9603R1ZM',
      phone: '+91 98200 12345',
      address: { street: 'MG Road', city: 'Mumbai', state: 'Maharashtra', zipCode: '400001' },
    },
    complianceProfile: {
      drugLicenseNo: 'MH-20B-112233',
      wholesaleLicenseNo: 'MH-21B-445566',
    },
    settings: { currency: 'INR' },
  };

  await t.test('1. generateCounterReceiptPdf streams a valid 80mm thermal PDF document', async () => {
    const invoice = {
      _id: new mongoose.Types.ObjectId(),
      invoiceNumber: 'CB-20261211-101',
      saleChannel: 'COUNTER',
      invoiceDate: new Date(),
      status: 'PAID',
      paymentTerms: 'UPI',
      customerMeta: { patientName: 'Rohan Mehta', doctorName: 'Dr. Nair' },
      items: [
        {
          name: 'Azithromycin 500mg',
          batchNumber: 'AZ-09',
          expiryDate: new Date(Date.now() + 180 * 86400000),
          baseUnitsDeducted: 10,
          lineTotalPaise: 11200,
        },
      ],
      totalsPaise: {
        taxablePaise: 10000,
        totalTaxPaise: 1200,
        grandTotalPaise: 11200,
      },
    };

    const buf = await collectPdfBuffer(generateCounterReceiptPdf, invoice, tenant);
    assert.ok(buf.length > 500, 'Thermal PDF buffer must be non-empty');
    assert.equal(buf.subarray(0, 5).toString('utf8'), '%PDF-');
  });

  await t.test('2. generateTradeGstInvoicePdf streams a valid A4 Pharma B2B GST Invoice PDF', async () => {
    const invoice = {
      _id: new mongoose.Types.ObjectId(),
      invoiceNumber: 'TINV-20261211-ABCD',
      saleChannel: 'TRADE',
      invoiceDate: new Date(),
      dueDate: new Date(Date.now() + 30 * 86400000),
      billingAddress: {
        name: 'City Hospital Pharmacy',
        gstin: '27AAACB1234F1Z2',
        street: 'Hospital Road',
        city: 'Pune',
        state: 'Maharashtra',
        pincode: '411001',
      },
      companyId: {
        name: 'City Hospital Pharmacy',
        complianceProfile: { drugLicenseNo: 'DL-PUN-9988' },
      },
      items: [
        {
          name: 'Amoxicillin 500mg',
          batchNumber: 'AMOX-B1',
          expiryDate: new Date(Date.now() + 240 * 86400000),
          hsnCode: '3004',
          quantity: 5,
          uom: 'BOX',
          unitPrice: 750,
          taxRatePercent: 12,
          lineTotalPaise: 420000,
        },
      ],
      totalsPaise: {
        taxablePaise: 375000,
        cgstPaise: 22500,
        sgstPaise: 22500,
        igstPaise: 0,
        totalTaxPaise: 45000,
        grandTotalPaise: 420000,
      },
    };

    const buf = await collectPdfBuffer(generateTradeGstInvoicePdf, invoice, tenant);
    assert.ok(buf.length > 1000, 'A4 B2B GST PDF buffer must be non-empty');
    assert.equal(buf.subarray(0, 5).toString('utf8'), '%PDF-');
  });
});
