'use strict';

const { randomUUID, createHash } = require('node:crypto');
const { AsyncLocalStorage } = require('node:async_hooks');
const mongoose = require('mongoose');
const metrics = require('../../services/metrics.service');
const logger = require('../../utils/logger');

const telemetry = require('./telemetry');
const context = new AsyncLocalStorage();
const release = process.env.APP_RELEASE || process.env.GITHUB_SHA || process.env.npm_package_version || 'local';
const schema = new mongoose.Schema({
  requestId: { type: String, unique: true },
  fingerprint: { type: String, index: true },
  module: String, route: String, method: String, status: Number, code: String,
  release: String, durationMs: Number, frames: [String], traceId: String,
  spans: [{ _id: false, operation: String, durationMs: Number, endMs: Number, failed: Boolean }],
  createdAt: { type: Date, default: Date.now, expires: '14d' },
});
schema.index({ fingerprint: 1, createdAt: -1 });
const Failure = mongoose.model('OperationalFailure', schema);

function sourceFrames(error) {
  return String(error?.stack || '').split('\n').slice(1)
    .map(line => line.trim())
    .filter(line => line.startsWith('at ') && !line.includes('node_modules'))
    .map(line => line.match(/(?:^|\/)((?:src|tests)\/[\w./-]+\.js|index\.js):\d+:\d+\)?$/)?.[0])
    .filter(Boolean).slice(0, 8).map(frame => frame.replace(/^\//, '').replace(/\)$/, ''));
}

function failureInfo(err, status) {
  const messages = {
    400: 'Check the submitted information.', 401: 'Sign in again.', 403: 'Access denied.',
    404: 'Record not found.', 409: 'The record changed. Check its current state.',
    413: 'Request too large.', 429: 'Too many requests. Please wait.',
  };
  const codes = { 400: 'INVALID_REQUEST', 401: 'AUTH_REQUIRED', 403: 'RBAC_ACCESS_DENIED',
    404: 'NOT_FOUND', 409: 'CONFLICT', 413: 'REQUEST_TOO_LARGE', 429: 'RATE_LIMITED' };
  if (err?.hasErrorLabel?.('TransientTransactionError')) {
    return { code: 'DB_TRANSACTION_CONFLICT', message: 'Retry with the same checkout reference.', retryable: true };
  }
  const known = {
    INVENTORY_INSUFFICIENT_STOCK: 'Insufficient stock for this batch.',
    PHARMA_BATCH_EXPIRED: 'This batch is expired or blocked.',
    POS_SHIFT_CLOSED: 'Select your own open counter.',
    CRM_CREDIT_LIMIT_EXCEEDED: 'Buyer credit limit exceeded.',
  };
  if (Object.hasOwn(known, err?.code)) return { code: err.code, message: known[err.code], retryable: false };
  return { code: codes[status] || (status >= 500 ? 'INTERNAL_ERROR' : 'REQUEST_FAILED'),
    message: messages[status] || 'Unable to complete the request.', retryable: [429, 502, 503, 504].includes(status) };
}

function diagnostics(req, res, next) {
  const requestId = randomUUID();
  const start = performance.now();
  const span = telemetry.start('http.request',requestId);
  const traceId = span?.spanContext().traceId || req.activeTraceId || randomUUID().replaceAll('-', '');
  req.requestId = requestId;
  res.setHeader('X-Request-Id', requestId);
  const json = res.json.bind(res);
  const routeName = () => typeof req.route?.path === 'string' ? req.route.path : 'unmatched';
  const moduleName = req.path.match(/^\/api\/(pharmacy|crm|stock|stock-transfers|adjustments|permissions|auth|invoices|users|ops|reports|items|intelligence)(?:\/|$)/)?.[1] || 'platform';
  const elapsed = () => Math.round(performance.now() - start);
  let recorded = false;
  res.json = body => {
    if (res.statusCode < 400 || recorded) return json(body);
    recorded = true;
    const err = res.locals.diagnosticError;
    const status = res.statusCode;
    const info = failureInfo(err, status);
    const frames = sourceFrames(err || new Error()).filter(frame => !frame.startsWith('src/core/monitoring/diagnostics.js:'));
    const route = routeName();
    const fingerprint = createHash('sha256').update([moduleName, req.method, route, info.code, frames[0]].join('|')).digest('hex').slice(0, 24);
    const event = { requestId, fingerprint, module: moduleName, route, method: req.method, status,
      release, durationMs: elapsed(), code: info.code, frames, traceId: context.getStore()?.traceId, spans: context.getStore()?.spans?.slice() };
    telemetry.log('request_failure',event);
    logger.log(status >= 500 ? 'error' : 'warn', 'request_failure', event);
    if (mongoose.connection.readyState === 1 && moduleName !== 'ops') {
      Failure.create(event).catch(() => logger.warn('diagnostic_write_failed', { requestId }));
    }
    const legacy = status < 500 && body && typeof body === 'object' ? body : {};
    const error = { ...info, requestId };
    if (req.get('X-Error-Format') === 'v2') return json({ success: false, error });
    return json({ ...legacy, success: false, requestId, code: legacy.code || info.code,
      message: legacy.message || (typeof legacy.error === 'string' && legacy.error) || info.message,
      error: legacy.error || legacy.message || info.message, retryable: info.retryable });
  };
  res.once('close', () => { if (!res.writableFinished) span?.setStatus({code:2}).end(); });
  res.once('finish', () => {
    const route = moduleName + ':' + routeName();
    span?.updateName(req.method + ' ' + route);
    span?.setAttributes({'http.request.method':req.method,'http.route':route,'http.response.status_code':res.statusCode});
    if (res.statusCode >= 500) span?.setStatus({code:2});
    span?.end();
    if (!recorded) telemetry.log('http_request',{requestId,traceId,route,status:res.statusCode,durationMs:elapsed()});
    metrics.recordHttpRequest(req.method, route, res.statusCode, elapsed());
    if (process.env.NODE_ENV !== 'test') logger.info('http_request', { requestId, route, status: res.statusCode, durationMs: elapsed() });
  });
  context.run({ requestId, start, spans: [], span, traceId }, next);
}

function handleError(err, req, res, next) {
  if (res.headersSent) return next(err);
  res.locals.diagnosticError = err;
  const status = ['ValidationError', 'CastError'].includes(err.name) ? 400 : err.statusCode || err.status;
  res.status(Number.isInteger(status) && status >= 400 && status <= 599 ? status : 500).json({});
}

module.exports = { diagnostics, handleError, Failure, context, release, sourceFrames };
