/**
 * Prometheus Metrics Endpoint
 * ─────────────────────────────────────────────────────────────
 * GET /api/metrics
 * Exposes system & application metrics in Prometheus 0.0.4 text format.
 * Optionally secured by METRICS_TOKEN if set in environment.
 */

const express = require('express');
const router = express.Router();
const metricsService = require('../services/metrics.service');

router.get('/', async (req, res) => {
  // Optional security check if METRICS_TOKEN is defined
  const expectedToken = process.env.METRICS_TOKEN;
  if (!expectedToken && process.env.NODE_ENV === 'production') return res.sendStatus(503);
  if (expectedToken) {
    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
    if (token !== expectedToken) {
      return res.status(401).send('Unauthorized: Invalid or missing metrics token');
    }
  }

  res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
  let jobs = '';
  if (require('mongoose').connection.readyState === 1) {
    const { SaleEvent } = require('../core/events/sales');
    const [pending,failed,oldest] = await Promise.all([
      SaleEvent.countDocuments({state:'pending'}),
      SaleEvent.countDocuments({state:'failed'}),
      SaleEvent.findOne({state:'pending'}).sort({due:1}).select('due').lean(),
    ]);
    const lag = oldest ? Math.max(0,Math.floor((Date.now()-oldest.due.getTime())/1000)) : 0;
    jobs = 'acustock_sales_pending ' + pending + '\nacustock_sales_failed ' + failed + '\nacustock_sales_overdue_seconds ' + lag + '\n';
  }
  res.send(metricsService.getPrometheusMetrics()+jobs);
});

module.exports = router;

