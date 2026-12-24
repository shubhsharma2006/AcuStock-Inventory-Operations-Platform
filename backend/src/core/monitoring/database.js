'use strict';
const { context } = require('./diagnostics');
const logger = require('../../utils/logger');
const telemetry = require('./telemetry');
const stats = { active: 0, peak: 0, operations: 0, failures: 0, slow: 0 };
const clients = new WeakSet();

function observe(client) {
  if (clients.has(client)) return;
  clients.add(client);
  client.on('connectionCheckedOut', () => {
    stats.active++;
    stats.peak = Math.max(stats.active, stats.peak);
  });
  client.on('connectionCheckedIn', () => { stats.active = Math.max(0, stats.active - 1); });
  function record({ commandName, duration }, failed) {
    stats.operations++;
    if (failed) stats.failures++;
    const ctx = context.getStore();
    const durationMs = Math.round(duration);
    const operation = /^[a-zA-Z]{1,40}$/.test(commandName) ? commandName : 'other';
    if (ctx?.spans && ctx.spans.length < 50) {
      const end = Date.now();
      const span = telemetry.start('mongodb.'+operation,ctx.requestId,ctx.span?.spanContext(),end-durationMs);
      if (failed) span?.setStatus({code:2});
      span?.end(end);
      ctx.spans.push({ operation, durationMs, failed, endMs: Math.round(performance.now() - ctx.start) });
    }
    if (durationMs >= 250) {
      stats.slow++;
      telemetry.log('slow_database_operation',{operation,durationMs,requestId:ctx?.requestId,traceId:ctx?.traceId});
      logger.warn('slow_database_operation', { operation, durationMs, requestId: ctx?.requestId, traceId: ctx?.traceId });
    }
  }
  client.on('commandSucceeded', event => record(event, false));
  client.on('commandFailed', event => record(event, true));
}
module.exports = { observe, stats };
