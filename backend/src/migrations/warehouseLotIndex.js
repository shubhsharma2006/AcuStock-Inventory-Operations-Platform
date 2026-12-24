'use strict';

// Build the replacement before relaxing uniqueness. Concurrent API starts may
// both observe the old index, so only tolerate an already removed index.
async function migrateWarehouseLotIndex(collection) {
  await collection.createIndex({ tenantId: 1, warehouseId: 1, lotNumber: 1 }, { unique: true });
  const lookup = { tenantId: 1, lotNumber: 1 };
  const indexes = await collection.listIndexes().toArray();
  const legacy = indexes.find(index => index.unique && JSON.stringify(index.key) === JSON.stringify(lookup));
  if (legacy) {
    try {
      await collection.dropIndex(legacy.name);
    } catch (error) {
      if (error.code !== 27) throw error;
    }
  }
  await collection.createIndex(lookup);
}

module.exports = { migrateWarehouseLotIndex };
