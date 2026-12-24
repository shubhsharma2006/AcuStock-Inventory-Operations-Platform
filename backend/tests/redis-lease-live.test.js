const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');

test('scheduler recovers a lost Redis key and respects another owner', {
  skip: !process.env.POS_LEASE_REDIS_PORT, timeout: 15000,
}, async t => {
  const port = Number(process.env.POS_LEASE_REDIS_PORT);
  assert(Number.isInteger(port) && port > 0);
  process.env.REDIS_URL = 'redis://127.0.0.1:' + port + '/12';
  const { client } = require('../src/services/redis.service');
  const { acquireLeaderLock, releaseLeaderLock, instanceId } = require('../src/services/distributedLock');
  const key = 'test:lease:' + randomUUID();
  t.after(async () => {
    await releaseLeaderLock(key);
    client.disconnect();
  });
  if (client.status !== 'ready') await once(client, 'ready');
  assert(await acquireLeaderLock(key, 2));
  await client.del(key);
  await delay(1100);
  assert.equal(await client.get(key), instanceId);
  await client.set(key, 'standby', 'EX', 10);
  await delay(1100);
  await releaseLeaderLock(key);
  assert.equal(await client.get(key), 'standby');
});
