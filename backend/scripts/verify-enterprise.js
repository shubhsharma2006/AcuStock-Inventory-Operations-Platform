'use strict';

const { spawnSync } = require('node:child_process');
const path = require('node:path');

const backendRoot = path.resolve(__dirname, '..');

function runStep(label, command, args) {
  console.log(`\n==> ${label}`);
  const result = spawnSync(command, args, {
    cwd: backendRoot,
    stdio: 'inherit',
    env: process.env,
  });
  if (result.status !== 0) {
    console.error(`FAILED: ${label} (exit ${result.status ?? 'signal'})`);
    process.exit(result.status || 1);
  }
}

const unitTests = [
  'tests/pos-actions.test.js',
  'tests/enterprise-access.test.js',
  'tests/enterprise-telemetry.test.js',
  'tests/pilot-intelligence-pack.test.js',
  'tests/loss-prevention-engine.test.js',
  'tests/demand-forecast-purchasing.test.js',
  'tests/migration-presets.test.js',
  'tests/p1-gst-schemes-intelligence.test.js',
  'tests/p2-crm-beats-scaling.test.js',
];

for (const testFile of unitTests) {
  runStep(`Unit: ${testFile}`, process.execPath, ['--test', testFile]);
}

if (process.env.PHARMACY_LIVE_MONGO_URI) {
  const liveTests = [
    'tests/diagnostics.test.js',
    'tests/pharmacy-live-rs0.test.js',
    'tests/pharmacy-scan-live.test.js',
  ];
  for (const testFile of liveTests) {
    runStep(`Live Mongo RS0: ${testFile}`, process.execPath, ['--test', testFile]);
  }
} else {
  console.log('\n==> Skipping Live Mongo RS0 tests (PHARMACY_LIVE_MONGO_URI not set)');
}

if (process.env.REDIS_URL) {
  runStep('Live Redis Lease: tests/redis-lease-live.test.js', process.execPath, [
    '--test',
    'tests/redis-lease-live.test.js',
  ]);
} else {
  console.log('==> Skipping Live Redis test (REDIS_URL not set)');
}

console.log('\nEnterprise verification gate completed successfully.');
