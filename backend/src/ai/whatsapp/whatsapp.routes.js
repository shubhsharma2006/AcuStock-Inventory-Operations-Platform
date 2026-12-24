/**
 * AcuStock WhatsApp Webhook Routes
 * 
 * Meta Cloud API endpoints and simulation harness.
 */

const express = require('express');
const whatsappController = require('./whatsapp.controller');

const router = express.Router();

// Meta Webhook Verification (GET)
router.get('/webhook', whatsappController.verifyWebhook);

// Inbound WhatsApp message receiver (POST)
router.post('/webhook', (req, res, next) => {
  const secret = process.env.WHATSAPP_APP_SECRET;
  const signature = req.get('x-hub-signature-256') || '';
  if (!secret || !Buffer.isBuffer(req.rawBody) || !/^sha256=[a-f0-9]{64}$/.test(signature)) {
    return res.sendStatus(403);
  }
  const crypto = require('node:crypto');
  const expected = crypto.createHmac('sha256', secret).update(req.rawBody).digest();
  if (!crypto.timingSafeEqual(expected, Buffer.from(signature.slice(7), 'hex'))) return res.sendStatus(403);
  next();
}, whatsappController.handleWebhook);

// Simulation endpoint for dev & testing (POST)
router.post('/simulate', require('../../middleware/auth').requireAuth, whatsappController.simulateMessage);

module.exports = router;
