const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');

test('OTLP and Loki receive correlated allowlisted data without private values',async t => {
  const batches = {};
  const server = http.createServer(async (req,res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    batches[req.url] = Buffer.concat(chunks);
    res.writeHead(200,{'content-type':'application/json'});res.end('{}');
  }).listen(0,'127.0.0.1');
  await require('node:events').once(server,'listening');
  t.after(()=>server.close());
  const base='http://127.0.0.1:'+server.address().port;
  process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=base+'/v1/traces';
  process.env.LOKI_PUSH_URL=base+'/logs';
  const telemetry = require('../src/core/monitoring/telemetry');
  const {diagnostics,handleError,context} = require('../src/core/monitoring/diagnostics');
  const app=express();
  app.use(diagnostics,express.json());
  app.post('/api/crm/:id',(req,res,next)=>{
    const ctx=context.getStore();
    telemetry.start('worker.shift-sales',ctx.requestId,ctx.span.spanContext()).end();
    next(Error('SecretPatient'));
  });
  app.use(handleError);
  const api=app.listen(0,'127.0.0.1');
  await require('node:events').once(api,'listening');
  t.after(()=>api.close());
  const response=await fetch('http://127.0.0.1:'+api.address().port+'/api/crm/SecretPatient?token=private-token',
    {method:'POST',headers:{'content-type':'application/json'},body:'{"password":"hidden-pass"}'});
  assert.equal(response.status,500);
  const ref=response.headers.get('x-request-id');
  await telemetry.shutdown();
  for(const path of ['/v1/traces','/logs']){
    assert.ok(batches[path]?.includes(ref),path);
    assert.doesNotMatch(batches[path].toString(),/SecretPatient|private-token|hidden-pass/);
  }
  const line=JSON.parse(JSON.parse(batches['/logs']).streams[0].values[0][1]);
  const spans=JSON.parse(batches['/v1/traces']).resourceSpans[0].scopeSpans[0].spans;
  const request=spans.find(s=>s.name==='POST crm:/api/crm/:id');
  const worker=spans.find(s=>s.name==='worker.shift-sales');
  assert.equal(request.traceId,line.traceId);
  assert.equal(worker.traceId,line.traceId);
  assert.equal(worker.parentSpanId,request.spanId);
});
