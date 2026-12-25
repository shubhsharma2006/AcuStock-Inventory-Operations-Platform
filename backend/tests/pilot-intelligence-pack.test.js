'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const LossPreventionAction = require('../src/models/LossPreventionAction');
const StockTransfer = require('../src/models/StockTransfer');
const Counter = require('../src/models/Counter');
const {
  approveAndExecuteAction,
  verifyLinkedActionSavings,
} = require('../src/services/lossPreventionService');

test('Pilot Intelligence Pack — Two-Stage Verified ₹ Savings Lifecycle', async (t) => {
  await t.test('1. Approving BRANCH_REDISTRIBUTION marks STAGED savings (verified=0), then partial receipt promotes prorated VERIFIED_REALIZED', async () => {
    const tenantId = new mongoose.Types.ObjectId();
    const userId = new mongoose.Types.ObjectId();
    const actionId = new mongoose.Types.ObjectId();
    const transferId = new mongoose.Types.ObjectId();

    const action = new LossPreventionAction({
      _id: actionId,
      actionType: 'BRANCH_REDISTRIBUTION',
      status: 'OPEN',
      severity: 'HIGH',
      title: 'Redistribute 100 units',
      summary: 'Move stock from slow branch to fast branch',
      atRiskPaise: 50000,
      recoverablePaise: 50000, // ₹500
      dedupeKey: 'REDIST:PILOT:1',
      payload: {
        productId: new mongoose.Types.ObjectId(),
        lotId: new mongoose.Types.ObjectId(),
        lotNumber: 'PILOT-LOT-1',
        fromWarehouse: new mongoose.Types.ObjectId(),
        toWarehouse: new mongoose.Types.ObjectId(),
        quantity: 100,
      },
      tenantId,
    });

    const origFindOne = LossPreventionAction.findOne;
    const origCounter = Counter.getNextSequence;
    const origTrfCreate = StockTransfer.create;

    LossPreventionAction.findOne = () => ({
      session() {
        return this;
      },
      then(resolve, reject) {
        return Promise.resolve(action).then(resolve, reject);
      },
    });
    action.save = async () => action;
    Counter.getNextSequence = async () => 'TRF-PILOT-1';
    StockTransfer.create = async ([doc]) => [{ _id: transferId, ...doc }];

    try {
      const staged = await approveAndExecuteAction({ tenantId, actionId, userId, userRole: 'ADMIN' });
      assert.equal(staged.status, 'APPROVED_EXECUTED');
      assert.equal(staged.savingsVerificationStatus, 'STAGED');
      assert.equal(staged.stagedSavingsPaise, 50000);
      assert.equal(staged.verifiedSavingsPaise, 0);

      // Destination branch receives 80 of 100 units (ratio 0.8) -> ₹400 verified realized
      const verified = await verifyLinkedActionSavings({
        tenantId,
        executedEntityType: 'StockTransfer',
        executedEntityId: transferId,
        verifiedRatio: 0.8,
      });
      assert.equal(verified.savingsVerificationStatus, 'VERIFIED_REALIZED');
      assert.equal(verified.verifiedSavingsPaise, 40000);
      assert.equal(verified.realizedSavingsPaise, 40000);
      assert.ok(verified.verifiedAt instanceof Date);
    } finally {
      LossPreventionAction.findOne = origFindOne;
      Counter.getNextSequence = origCounter;
      StockTransfer.create = origTrfCreate;
    }
  });
});
