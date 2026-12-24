'use strict';

// Only explicit attributes are exported. Never serialize requests, driver
// commands, exception messages, query strings or job payloads.
const traceUrl = process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
const logUrl = process.env.LOKI_PUSH_URL;
const service = process.env.OTEL_SERVICE_NAME || 'acustock-api';
const release = process.env.APP_RELEASE || process.env.GITHUB_SHA || 'local';
let provider, tracer, api;
if (traceUrl) {
  api = require('@opentelemetry/api');
  const { resourceFromAttributes } = require('@opentelemetry/resources');
  const { BasicTracerProvider, BatchSpanProcessor } = require('@opentelemetry/sdk-trace-base');
  const { OTLPTraceExporter } = require('@opentelemetry/exporter-trace-otlp-http');
  provider = new BasicTracerProvider({
    resource: resourceFromAttributes({'service.name':service,'service.version':release}),
    spanProcessors: [new BatchSpanProcessor(new OTLPTraceExporter({url:traceUrl,timeoutMillis:2500}),
      {maxQueueSize:4096,scheduledDelayMillis:1000})],
  });
  tracer = provider.getTracer('acustock');
}

function start(name,requestId,parent,startTime) {
  if (!tracer) return;
  const ctx = parent && api.isSpanContextValid(parent)
    ? api.trace.setSpanContext(api.ROOT_CONTEXT,parent) : api.ROOT_CONTEXT;
  const span = tracer.startSpan(name,{startTime},ctx);
  if (requestId) span.setAttribute('request.id',requestId);
  return span;
}

const buffer = [];
let sending;
function log(event, fields) {
  if (!logUrl || buffer.length >= 1000) return;
  const { requestId,traceId,code,status,durationMs,module:domain,route,operation } = fields;
  const line = JSON.stringify({event,service,release,requestId,traceId,code,status,durationMs,domain,route,operation});
  buffer.push([String(Date.now()*1000000),line]);
}
async function flushLogs() {
  if (sending) await sending;
  if (!buffer.length || sending) return;
  const body = JSON.stringify({streams:[{stream:{service},values:buffer.splice(0)}]});
  sending = fetch(logUrl,{method:'POST',headers:{'Content-Type':'application/json'},body,
    redirect:'error',signal:AbortSignal.timeout(2000)})
    .then(async response => { await response.body?.cancel(); if (!response.ok) throw Error(); })
    .catch(()=>console.warn('loki_delivery_failed')).finally(()=>{sending=undefined;});
  await sending;
}
const timer = logUrl && setInterval(flushLogs,1000);
timer?.unref?.();
async function shutdown() {
  if (timer) clearInterval(timer);
  await Promise.allSettled([flushLogs(),provider?.shutdown()]);
}
module.exports = {start,log,shutdown};
