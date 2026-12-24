'use strict';
const express = require('express');
const mongoose = require('mongoose');
const { Failure, release } = require('../core/monitoring/diagnostics');
const metrics = require('../services/metrics.service');
const router = express.Router();
const { SaleEvent } = require('../core/events/sales');
const { stats } = require('../core/monitoring/database');

const Incident = mongoose.model('OperationalIncident', new mongoose.Schema({
  fingerprint: { type: String, unique: true },
  status: { type: String, enum: ['open', 'investigating', 'resolved', 'reopened'] },
  severity: { type: String, enum: ['low', 'medium', 'high', 'critical'] },
  assignee: String,
  history: [{ actor: mongoose.Schema.Types.ObjectId, at: Date, status: String, note: String }],
}, { timestamps: true }));

router.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  const user = req.user;
  if (!user || user.isImpersonated || req.isImpersonated) return res.sendStatus(403);
  const engineers = (process.env.OPS_ENGINEER_IDS || '').split(',').filter(Boolean);
  if ((user.role === 'SUPER_ADMIN' && user.isSuperAdmin === true) || engineers.includes(String(user._id))) return next();
  return res.status(403).json({ error: 'Engineering access required' });
});

router.get('/overview', async (req, res, next) => {
  try {
    const performance = Array.from(metrics.histograms, ([name, counts]) => {
      const total = counts.at(-1);
      const percentile = p => {
        const limit = metrics.bounds[counts.findIndex(n => n >= total * p)];
        return Number.isFinite(limit) ? limit : '>10000';
      };
      return { name, total, p50: percentile(.5), p95: percentile(.95), p99: percentile(.99) };
    });
    const failures = await Failure.countDocuments({ createdAt: { $gte: new Date(Date.now() - 3600000) }, status: { $gte: 500 } });
    res.json({ release, failures, dbStats: stats, uptime: Math.floor(process.uptime()), database: mongoose.connection.readyState === 1, performance });
  } catch (err) { next(err); }
});

router.get('/errors', async (req, res, next) => {
  try {
    const reference = String(req.query.requestId || '').trim();
    const match = reference ? { requestId: reference } : { createdAt: { $gte: new Date(Date.now() - 86400000) } };
    const groups = await Failure.aggregate([
      { $match: match }, { $sort: { createdAt: -1 } },
      { $group: { _id: '$fingerprint', count: { $sum: 1 }, latest: { $first: '$$ROOT' }, releases: { $addToSet: '$release' } } },
      { $sort: { 'latest.createdAt': -1 } }, { $limit: 100 },
    ]);
    res.json({ groups });
  } catch (err) { next(err); }
});

router.get('/errors/:id', async (req, res, next) => {
  try {
    const fingerprint = req.params.id;
    const filter = { fingerprint };
    if (req.query.requestId) filter.requestId = String(req.query.requestId);
    const events = await Failure.find(filter).sort({ createdAt: -1 }).limit(50).lean();
    const incident = await Incident.findOne({ fingerprint }).lean();
    if (!events.length && (!incident || filter.requestId)) return res.sendStatus(404);
    res.json({ events, incident });
  } catch (err) { next(err); }
});

router.patch('/errors/:id', async (req, res, next) => {
  try {
    const fingerprint = req.params.id;
    const { status, severity, note, assignee } = req.body || {};
    if (!['open','investigating','resolved','reopened'].includes(status) ||
        !['low','medium','high','critical'].includes(severity) ||
        typeof note !== 'string' || !note.trim() || note.length > 500 ||
        typeof assignee !== 'string' || !/^[\w .-]{0,60}$/.test(assignee)) {
      return res.status(400).json({ error: 'Check incident fields and include a note.' });
    }
    if (!await Failure.exists({ fingerprint }) && !await Incident.exists({ fingerprint })) return res.sendStatus(404);
    const incident = await Incident.findOneAndUpdate({ fingerprint }, {
      $set: { status, severity, assignee },
      $push: { history: { actor: req.user._id, at: new Date(), status, note: note.trim() } },
    }, { new: true, upsert: true, runValidators: true });
    res.json({ incident });
  } catch (err) { next(err); }
});
router.get('/incidents', async (req, res, next) => {
  try {
    const incidents = await Incident.find({}, '-history').sort({ updatedAt: -1 }).limit(100).lean();
    res.json({ incidents });
  } catch (err) { next(err); }
});

router.get('/jobs', async (req, res, next) => {
  try {
    const [pending, retrying, failed, jobs] = await Promise.all([
      SaleEvent.countDocuments({ state: 'pending', attempts: 0 }),
      SaleEvent.countDocuments({ state: 'pending', attempts: { $gt: 0 } }),
      SaleEvent.countDocuments({ state: 'failed' }),
      SaleEvent.find({ state: 'failed' }, 'requestId attempts updatedAt release').sort({ updatedAt: -1 }).limit(50).lean(),
    ]);
    res.json({ pending, retrying, failed, jobs });
  } catch (err) { next(err); }
});

router.post('/jobs/:id/retry', async (req, res, next) => {
  try {
    if (!mongoose.isObjectIdOrHexString(req.params.id)) return res.sendStatus(400);
    const result = await SaleEvent.updateOne({ _id: req.params.id, state: 'failed' }, {
      $set: { state: 'pending', due: new Date(), attempts: 0 },
      $push: { retries: { by: req.user._id, at: new Date() } },
    });
    if (!result.modifiedCount) return res.status(409).json({ error: 'Job is no longer failed.' });
    res.json({ success: true });
  } catch (err) { next(err); }
});
module.exports = router;
