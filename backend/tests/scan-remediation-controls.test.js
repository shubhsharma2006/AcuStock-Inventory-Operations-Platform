const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');
const whatsapp = require('../src/ai/whatsapp/whatsapp.routes');
const { issuePasswordChangeSession, verifyPasswordChangeSession } = require('../src/utils/passwordChangeSession');
const payments = require('../src/services/payment/PaymentService');
const PaymentTransaction = require('../src/models/PaymentTransaction');

test('WhatsApp accepts only a matching signature over the original bytes', t => {
  const old = process.env.WHATSAPP_APP_SECRET;
  process.env.WHATSAPP_APP_SECRET = 'test-only-whatsapp-key';
  t.after(() => {
    if (old === undefined) delete process.env.WHATSAPP_APP_SECRET;
    else process.env.WHATSAPP_APP_SECRET = old;
  });
  const guard = whatsapp.stack.find(layer => layer.route?.methods.post && layer.route.path === '/webhook').route.stack[0].handle;
  const rawBody = Buffer.from('{"test":true}');
  const signature = 'sha256=' + crypto.createHmac('sha256', process.env.WHATSAPP_APP_SECRET).update(rawBody).digest('hex');
  const check = (body, header) => guard({ rawBody: body, get: () => header }, { sendStatus: code => code }, () => {});
  assert.equal(check(rawBody, signature), undefined);
  assert.equal(check(rawBody, undefined), 403);
  assert.equal(check(Buffer.from('{}'), signature), 403);
});

test('password-change credentials have a separate signing key and limited lifetime', t => {
  const previous = process.env.JWT_SECRET;
  process.env.JWT_SECRET = 'test-only-access-key';
  t.after(() => {
    if (previous === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previous;
  });
  let token;
  issuePasswordChangeSession({ _id: 'test-user', tokenVersion: 4 }, {
    cookie: (name, value) => { token = value; },
    json: response => assert.equal(response.forcePasswordReset, true)
  });
  assert.throws(() => jwt.verify(token, process.env.JWT_SECRET));
  const payload = verifyPasswordChangeSession(token);
  assert.equal(payload.exp - payload.iat, 600);
  assert.equal(payload.tokenVersion, 4);
});

test('billing binds a supplied order to the tenant transaction before gateway verification', async t => {
  t.mock.method(PaymentTransaction, 'findOne', async filter => {
    assert.deepEqual(filter, { transactionId: 'transaction-a', tenantId: 'tenant-a' });
    return { gateway: 'STRIPE', gatewayOrderId: 'stored-order' };
  });
  await assert.rejects(payments.verifyClientPayment({
    tenantId: 'tenant-a', transactionId: 'transaction-a', orderId: 'different-order'
  }), /order does not match/);
});
