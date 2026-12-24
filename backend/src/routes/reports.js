const express = require('express');
const mongoose = require('mongoose');
const User = require('../models/User');
const Item = require('../models/Item');
const StockLedger = require('../models/StockLedger');
const { requireAuth, requireRole, requireTenantId } = require('../middleware/auth');

const router = express.Router();
router.use(requireTenantId);

// ============================================================
// DASHBOARD CACHE (Redis with In-Memory Fallback)
// ============================================================
const redisService = require('../services/redis.service');
const DASH_TTL_SECONDS = 60; // 60 seconds

async function getCached(key) {
  try {
    return await redisService.get(`dash:${key}`);
  } catch {
    return null;
  }
}
async function setCache(key, data) {
  try {
    await redisService.set(`dash:${key}`, data, DASH_TTL_SECONDS);
  } catch {}
}
// Allow routes to manually bust the cache (e.g. after a stock-in/out)
async function bustCache(userId) {
  try {
    if (userId) {
      await redisService.del(`dash:admin-dashboard:${userId}`);
      await redisService.del(`dash:manager-dashboard:${userId}`);
    }
  } catch {}
}
module.exports.bustCache = bustCache;

// GET /api/reports/user-activity/:userId - Get specific user's activity (Admin only)
router.get('/user-activity/:userId', requireAuth, requireRole(['ADMIN', 'SUPER_ADMIN']), async (req, res) => {
  try {
    const { userId } = req.params;
    const { startDate, endDate, type } = req.query;
    
    // Convert userId to ObjectId for aggregation
    const userObjectId = new mongoose.Types.ObjectId(userId);
    
    // Build query for find (auto-casts string to ObjectId)
    const query = { createdBy: userId, tenantId: req.tenantId };
    
    // Build query for aggregation (needs explicit ObjectId)
    const aggQuery = { createdBy: userObjectId, tenantId: new mongoose.Types.ObjectId(req.tenantId) };
    
    if (startDate || endDate) {
      query.createdAt = {};
      aggQuery.createdAt = {};
      if (startDate) {
        query.createdAt.$gte = new Date(startDate);
        aggQuery.createdAt.$gte = new Date(startDate);
      }
      if (endDate) {
        query.createdAt.$lte = new Date(endDate + 'T23:59:59.999Z');
        aggQuery.createdAt.$lte = new Date(endDate + 'T23:59:59.999Z');
      }
    }
    
    if (type && ['IN', 'OUT'].includes(type)) {
      query.type = type;
      aggQuery.type = type;
    }
    
    // Get user info
    const user = await User.findOne({ _id: userId, tenantId: req.tenantId }).select('name email phone role');
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }
    
    // Get stock entries
    const entries = await StockLedger.find(query)
      .populate('productId', 'name shortName')
      .sort({ createdAt: -1 })
      .limit(500);
    
    // Calculate summary using aggregation with ObjectId
    const summary = await StockLedger.aggregate([
      { $match: aggQuery },
      {
        $group: {
          _id: '$type',
          totalQuantity: { $sum: '$quantity' },
          count: { $sum: 1 }
        }
      }
    ]);
    
    const stockIn = summary.find(s => s._id === 'IN') || { totalQuantity: 0, count: 0 };
    const stockOut = summary.find(s => s._id === 'OUT') || { totalQuantity: 0, count: 0 };
    
    res.json({
      user,
      summary: {
        totalStockIn: stockIn.totalQuantity,
        totalStockOut: stockOut.totalQuantity,
        stockInCount: stockIn.count,
        stockOutCount: stockOut.count,
        netChange: stockIn.totalQuantity - stockOut.totalQuantity
      },
      entries
    });
  } catch (error) {
    console.error('Error fetching user activity:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// GET /api/reports/user-summary - Get all users with their stats (Admin only)
router.get('/user-summary', requireAuth, requireRole(['ADMIN', 'SUPER_ADMIN']), async (req, res) => {
  try {
    const { role, startDate, endDate } = req.query;
    
    // Get all users/managers
    const userQuery = { isActive: true, tenantId: req.tenantId };
    if (role && ['MANAGER', 'USER'].includes(role)) {
      userQuery.role = role;
    } else {
      userQuery.role = { $in: ['MANAGER', 'USER'] };
    }
    
    const users = await User.find(userQuery).select('name email phone role lastLogin createdAt');
    
    // Build date filter for aggregation
    const dateMatch = { tenantId: new mongoose.Types.ObjectId(req.tenantId) };
    if (startDate || endDate) {
      dateMatch.createdAt = {};
      if (startDate) dateMatch.createdAt.$gte = new Date(startDate);
      if (endDate) dateMatch.createdAt.$lte = new Date(endDate + 'T23:59:59.999Z');
    }
    
    // Get activity stats for each user
    const activityStats = await StockLedger.aggregate([
      { $match: dateMatch },
      {
        $group: {
          _id: { userId: '$createdBy', type: '$type' },
          totalQuantity: { $sum: '$quantity' },
          count: { $sum: 1 }
        }
      }
    ]);
    
    // Map stats to users
    const userSummaries = users.map(user => {
      const userStatsIn = activityStats.find(s => 
        s._id.userId?.toString() === user._id.toString() && s._id.type === 'IN'
      );
      const userStatsOut = activityStats.find(s => 
        s._id.userId?.toString() === user._id.toString() && s._id.type === 'OUT'
      );
      
      return {
        _id: user._id,
        name: user.name,
        email: user.email,
        phone: user.phone,
        role: user.role,
        lastLogin: user.lastLogin,
        createdAt: user.createdAt,
        stockIn: userStatsIn?.totalQuantity || 0,
        stockOut: userStatsOut?.totalQuantity || 0,
        stockInCount: userStatsIn?.count || 0,
        stockOutCount: userStatsOut?.count || 0,
        totalTransactions: (userStatsIn?.count || 0) + (userStatsOut?.count || 0)
      };
    });
    
    // Sort by total transactions
    userSummaries.sort((a, b) => b.totalTransactions - a.totalTransactions);
    
    res.json(userSummaries);
  } catch (error) {
    console.error('Error fetching user summary:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// GET /api/reports/product-by-user - Get products by user (defaults to current user or query param)
router.get('/product-by-user', requireAuth, async (req, res) => {
  const targetId = req.query.userId || req.userId;
  req.params.userId = targetId;
  return handleProductByUser(req, res);
});

// GET /api/reports/product-by-user/:userId - Get products added by specific user (Admin only)
router.get('/product-by-user/:userId', requireAuth, requireRole(['ADMIN', 'SUPER_ADMIN']), async (req, res) => {
  return handleProductByUser(req, res);
});

async function handleProductByUser(req, res) {
  try {
    const { userId } = req.params;
    const { startDate, endDate } = req.query;
    
    const matchQuery = { 
      createdBy: new (require('mongoose').Types.ObjectId)(userId),
      tenantId: new mongoose.Types.ObjectId(req.tenantId)
    };
    
    if (startDate || endDate) {
      matchQuery.createdAt = {};
      if (startDate) matchQuery.createdAt.$gte = new Date(startDate);
      if (endDate) matchQuery.createdAt.$lte = new Date(endDate + 'T23:59:59.999Z');
    }
    
    const productStats = await StockLedger.aggregate([
      { $match: matchQuery },
      {
        $group: {
          _id: { productId: '$productId', type: '$type' },
          totalQuantity: { $sum: '$quantity' },
          count: { $sum: 1 }
        }
      },
      {
        $lookup: {
          from: 'items',
          localField: '_id.productId',
          foreignField: '_id',
          as: 'product'
        }
      },
      { $unwind: '$product' },
      {
        $group: {
          _id: '$_id.productId',
          productName: { $first: '$product.name' },
          shortName: { $first: '$product.shortName' },
          stats: {
            $push: {
              type: '$_id.type',
              quantity: '$totalQuantity',
              count: '$count'
            }
          }
        }
      }
    ]);
    
    // Format results
    const formatted = productStats.map(p => {
      const inStat = p.stats.find(s => s.type === 'IN') || { quantity: 0, count: 0 };
      const outStat = p.stats.find(s => s.type === 'OUT') || { quantity: 0, count: 0 };
      
      return {
        productId: p._id,
        productName: p.productName,
        shortName: p.shortName,
        stockIn: inStat.quantity,
        stockOut: outStat.quantity,
        transactions: inStat.count + outStat.count
      };
    });
    
    res.json(formatted);
  } catch (error) {
    console.error('Error fetching product by user:', error);
    res.status(500).json({ message: 'Server error' });
  }
}

// ============================================================
// DASHBOARD STATS
// GET /api/reports/stock-movement - Get stock movement data (Admin only)
router.get('/stock-movement', requireAuth, requireRole(['ADMIN', 'SUPER_ADMIN']), async (req, res) => {
  try {
    const tenantObjId = new mongoose.Types.ObjectId(req.tenantId);

    // 1. Group movements by product
    const productAgg = await StockLedger.aggregate([
      { $match: { tenantId: tenantObjId, isDeleted: { $ne: true } } },
      {
        $group: {
          _id: '$productId',
          totalIn: {
            $sum: {
              $cond: [{ $in: ['$type', ['IN', 'TRANSFER_IN', 'ADJUSTMENT_IN']] }, '$quantity', 0]
            }
          },
          totalOut: {
            $sum: {
              $cond: [{ $in: ['$type', ['OUT', 'TRANSFER_OUT', 'ADJUSTMENT_OUT']] }, '$quantity', 0]
            }
          },
          transactionCount: { $sum: 1 },
          lastMovementDate: { $max: '$createdAt' }
        }
      }
    ]);

    const moveMap = new Map(productAgg.map(p => [p._id ? p._id.toString() : '', p]));

    // 2. Fetch catalog items for this tenant
    const items = await Item.find({ tenantId: req.tenantId, isDeleted: { $ne: true } })
      .select('name sku shortName category currentStock lowStockThreshold salesPrice purchasePrice')
      .lean();

    const movement = items.map(item => {
      const stats = moveMap.get(item._id.toString()) || { totalIn: 0, totalOut: 0, transactionCount: 0 };
      const totalIn = stats.totalIn || 0;
      const totalOut = stats.totalOut || 0;
      const netChange = totalIn - totalOut;
      const totalOps = totalIn + totalOut;

      let velocityGrade = 'STAGNANT';
      if (totalOps >= 50) velocityGrade = 'VERY_HIGH';
      else if (totalOps >= 20) velocityGrade = 'HIGH';
      else if (totalOps > 0) velocityGrade = 'MODERATE';

      return {
        productId: item._id,
        productName: item.name || item.shortName || 'Unnamed Product',
        sku: item.sku || item.shortName || '—',
        category: item.category || 'General',
        currentStock: item.currentStock ?? Math.max(0, netChange),
        lowStockThreshold: item.lowStockThreshold ?? 10,
        totalIn,
        totalOut,
        netChange,
        totalOps,
        velocityGrade,
        lastMovementDate: stats.lastMovementDate || null
      };
    });

    // Sort by totalOps descending, then name
    movement.sort((a, b) => (b.totalOps - a.totalOps) || a.productName.localeCompare(b.productName));

    // 3. Timeline aggregation for backwards-compatibility and time-series trends
    const timeline = await StockLedger.aggregate([
      { $match: { tenantId: tenantObjId, isDeleted: { $ne: true } } },
      {
        $group: {
          _id: {
            year: { $year: '$createdAt' },
            month: { $month: '$createdAt' },
            day: { $dayOfMonth: '$createdAt' },
            type: '$type'
          },
          totalQuantity: { $sum: '$quantity' }
        }
      },
      {
        $sort: { '_id.year': 1, '_id.month': 1, '_id.day': 1 }
      }
    ]);

    res.json({
      success: true,
      movement,
      timeline,
      totalCatalogItems: items.length,
      totalInSum: movement.reduce((acc, m) => acc + m.totalIn, 0),
      totalOutSum: movement.reduce((acc, m) => acc + m.totalOut, 0)
    });
  } catch (error) {
    console.error('Error fetching stock movement data:', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

// ============================================================
// OWN ACTIVITY REPORTS (Manager & User)
// Manager and User can ONLY see their own activity (not Admin's)
// ============================================================

/**
 * GET /api/reports/my-activity
 * Get own stock activity for logged-in Manager or User
 * Query params: startDate, endDate, type (IN/OUT), productId, page, limit
 */
router.get('/my-activity', requireAuth, async (req, res) => {
  try {
    const { startDate, endDate, type, productId, page = 1, limit = 50 } = req.query;
    
    // Cast to ObjectId for aggregation pipeline (aggregation does NOT auto-cast)
    const userObjectId = new mongoose.Types.ObjectId(req.userId);

    // Build a single query object used by BOTH find() and aggregate()
    const query = { createdBy: userObjectId, tenantId: req.tenantId };
    
    if (startDate || endDate) {
      query.createdAt = {};
      if (startDate) query.createdAt.$gte = new Date(startDate);
      if (endDate) query.createdAt.$lte = new Date(endDate + 'T23:59:59.999Z');
    }
    
    if (type && ['IN', 'OUT'].includes(type.toUpperCase())) {
      query.type = type.toUpperCase();
    }
    
    if (productId) {
      query.productId = new mongoose.Types.ObjectId(productId);
    }
    
    const skip = (parseInt(page) - 1) * parseInt(limit);
    
    // Get entries with pagination
    const [entries, total] = await Promise.all([
      StockLedger.find(query)
        .populate('productId', 'name shortName hsn')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(parseInt(limit)),
      StockLedger.countDocuments(query)
    ]);
    
    // Summary aggregation — use same query so filters (date, type) are respected
    // Strip the 'type' filter for the summary so we always get both IN and OUT totals
    const { type: _t, ...summaryQuery } = query;
    const summaryMatch = { ...summaryQuery, tenantId: new mongoose.Types.ObjectId(req.tenantId) };
    const summary = await StockLedger.aggregate([
      { $match: summaryMatch },
      {
        $group: {
          _id: '$type',
          totalQuantity: { $sum: { $abs: '$quantity' } },
          count: { $sum: 1 }
        }
      }
    ]);
    
    const stockIn  = summary.find(s => s._id === 'IN')  || { totalQuantity: 0, count: 0 };
    const stockOut = summary.find(s => s._id === 'OUT') || { totalQuantity: 0, count: 0 };
    
    res.json({
      summary: {
        totalStockIn: stockIn.totalQuantity,
        totalStockOut: stockOut.totalQuantity,
        stockInCount: stockIn.count,
        stockOutCount: stockOut.count,
        totalTransactions: stockIn.count + stockOut.count
      },
      entries,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / parseInt(limit))
      }
    });
  } catch (error) {
    console.error('Error fetching own activity:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

/**
 * GET /api/reports/my-products
 * Get products handled by logged-in Manager or User
 */
router.get('/my-products', requireAuth, async (req, res) => {
  try {
    const { startDate, endDate } = req.query;
    const userObjectId = new mongoose.Types.ObjectId(req.userId);

    const matchQuery = { createdBy: userObjectId, tenantId: new mongoose.Types.ObjectId(req.tenantId) };
    
    if (startDate || endDate) {
      matchQuery.createdAt = {};
      if (startDate) matchQuery.createdAt.$gte = new Date(startDate);
      if (endDate) matchQuery.createdAt.$lte = new Date(endDate + 'T23:59:59.999Z');
    }
    
    const productStats = await StockLedger.aggregate([
      { $match: matchQuery },
      {
        $group: {
          _id: { productId: '$productId', type: '$type' },
          totalQuantity: { $sum: { $abs: '$quantity' } },
          count: { $sum: 1 }
        }
      },
      {
        $lookup: {
          from: 'items',
          localField: '_id.productId',
          foreignField: '_id',
          as: 'product'
        }
      },
      { $unwind: '$product' },
      {
        $group: {
          _id: '$_id.productId',
          productName: { $first: '$product.name' },
          shortName: { $first: '$product.shortName' },
          stats: {
            $push: {
              type: '$_id.type',
              quantity: '$totalQuantity',
              count: '$count'
            }
          }
        }
      }
    ]);
    
    // Format results
    const formatted = productStats.map(p => {
      const inStat = p.stats.find(s => s.type === 'IN') || { quantity: 0, count: 0 };
      const outStat = p.stats.find(s => s.type === 'OUT') || { quantity: 0, count: 0 };
      
      return {
        productId: p._id,
        productName: p.productName,
        shortName: p.shortName,
        stockIn: inStat.quantity,
        stockOut: outStat.quantity,
        transactions: inStat.count + outStat.count
      };
    });
    
    // Sort by transactions
    formatted.sort((a, b) => b.transactions - a.transactions);
    
    res.json(formatted);
  } catch (error) {
    console.error('Error fetching own products:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

/**
 * GET /api/reports/my-dashboard
 * Dashboard stats for Manager/User (own data only)
 */
router.get('/my-dashboard', requireAuth, async (req, res) => {
  try {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const userObjectId = new mongoose.Types.ObjectId(req.userId);
    const tenantFilter = req.tenantId ? { tenantId: req.tenantId } : {};
    const tenantAggFilter = req.tenantId && mongoose.Types.ObjectId.isValid(req.tenantId)
      ? { tenantId: new mongoose.Types.ObjectId(req.tenantId) }
      : {};

    // Get own activity counts
    const [totalActivity, todayActivity, productCount] = await Promise.all([
      // Total activity
      StockLedger.aggregate([
        { $match: { createdBy: userObjectId, ...tenantAggFilter } },
        { $group: { 
          _id: '$type', 
          count: { $sum: 1 }, 
          quantity: { $sum: { $abs: '$quantity' } } 
        }}
      ]),
      // Today's activity
      StockLedger.aggregate([
        { $match: { createdBy: userObjectId, createdAt: { $gte: today }, ...tenantAggFilter } },
        { $group: { 
          _id: '$type', 
          count: { $sum: 1 }, 
          quantity: { $sum: { $abs: '$quantity' } } 
        }}
      ]),
      // Unique products handled
      StockLedger.distinct('productId', { createdBy: userObjectId, ...tenantFilter })
    ]);
    
    const inTotal = totalActivity.find(a => a._id === 'IN') || { count: 0, quantity: 0 };
    const outTotal = totalActivity.find(a => a._id === 'OUT') || { count: 0, quantity: 0 };
    const inToday = todayActivity.find(a => a._id === 'IN') || { count: 0, quantity: 0 };
    const outToday = todayActivity.find(a => a._id === 'OUT') || { count: 0, quantity: 0 };
    
    res.json({
      total: {
        stockIn: { count: inTotal.count, quantity: inTotal.quantity },
        stockOut: { count: outTotal.count, quantity: outTotal.quantity },
        transactions: inTotal.count + outTotal.count
      },
      today: {
        stockIn: { count: inToday.count, quantity: inToday.quantity },
        stockOut: { count: outToday.count, quantity: outToday.quantity },
        transactions: inToday.count + outToday.count
      },
      productsHandled: productCount.length
    });
  } catch (error) {
    console.error('Error fetching own dashboard:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// ============================================================
// COMPREHENSIVE ADMIN DASHBOARD (Admin Only)
// Provides all data for admin dashboard overview
// ============================================================

/**
 * GET /api/reports/admin-dashboard or /api/reports/dashboard
 * Comprehensive dashboard data for admin including all stats, charts, alerts
 */
const handleAdminDashboard = async (req, res) => {
  // Cache check — serve stale-safe snapshot if available (keyed by tenant and user)
  const cacheKey = `${req.tenantId || 'global'}:admin-dashboard:${req.userId}`;
  const cached = await getCached(cacheKey);
  if (cached) return res.json(cached);

  try {
    const Company = require('../models/Company');
    const mongoose = require('mongoose');
    const tenantFilter = req.tenantId ? { tenantId: req.tenantId } : {};
    const tenantAggFilter = req.tenantId && mongoose.Types.ObjectId.isValid(req.tenantId)
      ? { tenantId: new mongoose.Types.ObjectId(req.tenantId) }
      : {};
    
    // Date calculations
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const thirtyDaysAgo = new Date(today);
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
    const sevenDaysAgo = new Date(today);
    sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);
    
    // ========== STAT CARDS ==========
    const [
      totalProducts,
      totalCompanies,
      totalManagers,
      totalUsers,
      serialEnabledProducts,
      activeCompanies
    ] = await Promise.all([
      Item.countDocuments({ isActive: true, ...tenantFilter }),
      Company.countDocuments({ isActive: true, ...tenantFilter }),
      User.countDocuments({ role: 'MANAGER', isActive: true, ...tenantFilter }),
      User.countDocuments({ role: 'USER', isActive: true, ...tenantFilter }),
      Item.countDocuments({ isActive: true, 'serialPolicy.enableSerial': true, ...tenantFilter }),
      Company.countDocuments({ isActive: true, ...tenantFilter })
    ]);
    
    // Get total stock count from StockLedger (IN - OUT = current stock)
    const stockAgg = await StockLedger.aggregate([
      { $match: { isDeleted: { $ne: true }, ...tenantAggFilter } },
      {
        $group: {
          _id: '$productId',
          totalIn: { $sum: { $cond: [{ $eq: ['$type', 'IN'] }, '$quantity', 0] } },
          totalOut: { $sum: { $cond: [{ $eq: ['$type', 'OUT'] }, '$quantity', 0] } }
        }
      },
      {
        $addFields: {
          currentStock: { $subtract: ['$totalIn', '$totalOut'] }
        }
      },
      { $match: { currentStock: { $gt: 0 } } },
      {
        $group: {
          _id: null,
          totalQuantity: { $sum: '$currentStock' },
          uniqueProducts: { $sum: 1 }
        }
      }
    ]);
    const totalStockItems = stockAgg[0]?.totalQuantity || 0;
    const productsInStock = stockAgg[0]?.uniqueProducts || 0;
    
    // ========== TODAY'S STOCK IN/OUT ==========
    const todayStockAgg = await StockLedger.aggregate([
      { $match: { createdAt: { $gte: today }, ...tenantAggFilter } },
      {
        $group: {
          _id: '$type',
          totalQuantity: { $sum: { $abs: '$quantity' } },
          count: { $sum: 1 }
        }
      }
    ]);
    const stockInToday = todayStockAgg.find(s => s._id === 'IN') || { totalQuantity: 0, count: 0 };
    const stockOutToday = todayStockAgg.find(s => s._id === 'OUT') || { totalQuantity: 0, count: 0 };
    
    // ========== ACTIVE COUNTS ==========
    const [activeManagers, activeUsers, activeProducts] = await Promise.all([
      User.countDocuments({ role: 'MANAGER', isActive: true, ...tenantFilter }),
      User.countDocuments({ role: 'USER', isActive: true, ...tenantFilter }),
      Item.countDocuments({ isActive: true, ...tenantFilter })
    ]);
    
    // ========== STOCK MOVEMENT CHART (Last 7 days) ==========
    const stockMovementData = await StockLedger.aggregate([
      { $match: { createdAt: { $gte: sevenDaysAgo }, ...tenantAggFilter } },
      {
        $group: {
          _id: {
            date: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } },
            type: '$type'
          },
          total: { $sum: { $abs: '$quantity' } }
        }
      },
      { $sort: { '_id.date': 1 } }
    ]);
    
    // Format for chart
    const stockMovementChart = {
      labels: [],
      stockIn: [],
      stockOut: []
    };
    
    // Generate all dates in range (last 7 days)
    for (let d = new Date(sevenDaysAgo); d <= today; d.setDate(d.getDate() + 1)) {
      const dateStr = d.toISOString().split('T')[0];
      stockMovementChart.labels.push(dateStr);
      
      const inData = stockMovementData.find(s => s._id.date === dateStr && s._id.type === 'IN');
      const outData = stockMovementData.find(s => s._id.date === dateStr && s._id.type === 'OUT');
      
      stockMovementChart.stockIn.push(inData?.total || 0);
      stockMovementChart.stockOut.push(outData?.total || 0);
    }
    
    // ========== PRODUCT-WISE STOCK CHART ==========
    // Calculate from StockLedger (IN adds, OUT subtracts)
    const productWiseStock = await StockLedger.aggregate([
      { $match: { isDeleted: { $ne: true }, ...tenantAggFilter } },
      {
        $group: {
          _id: '$productId',
          totalIn: {
            $sum: {
              $cond: [{ $eq: ['$type', 'IN'] }, '$quantity', 0]
            }
          },
          totalOut: {
            $sum: {
              $cond: [{ $eq: ['$type', 'OUT'] }, '$quantity', 0]
            }
          }
        }
      },
      {
        $addFields: {
          currentStock: { $subtract: ['$totalIn', '$totalOut'] }
        }
      },
      { $match: { currentStock: { $gt: 0 } } },
      {
        $lookup: {
          from: 'items',
          localField: '_id',
          foreignField: '_id',
          as: 'product'
        }
      },
      { $unwind: '$product' },
      {
        $project: {
          _id: 1,
          name: '$product.name',
          shortName: '$product.shortName',
          totalStock: '$currentStock'
        }
      },
      { $sort: { totalStock: -1 } },
      { $limit: 10 }
    ]);
    
    const productWiseChart = {
      labels: productWiseStock.map(p => p.shortName || p.name),
      data: productWiseStock.map(p => p.totalStock)
    };
    
    // ========== MANAGER ACTIVITY (Last 7 days) ==========
    const managerActivityData = await StockLedger.aggregate([
      {
        $match: {
          createdAt: { $gte: sevenDaysAgo },
          createdByRole: 'MANAGER',
          ...tenantAggFilter
        }
      },
      {
        $group: {
          _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } },
          transactions: { $sum: 1 },
          quantity: { $sum: { $abs: '$quantity' } }
        }
      },
      { $sort: { _id: 1 } }
    ]);
    
    const managerActivityChart = {
      labels: [],
      transactions: [],
      quantity: []
    };
    
    for (let d = new Date(sevenDaysAgo); d <= today; d.setDate(d.getDate() + 1)) {
      const dateStr = d.toISOString().split('T')[0];
      managerActivityChart.labels.push(dateStr);
      
      const dayData = managerActivityData.find(m => m._id === dateStr);
      managerActivityChart.transactions.push(dayData?.transactions || 0);
      managerActivityChart.quantity.push(dayData?.quantity || 0);
    }
    
    // ========== USER ACTIVITY (Last 7 days) ==========
    const userActivityData = await StockLedger.aggregate([
      {
        $match: {
          createdAt: { $gte: sevenDaysAgo },
          createdByRole: 'USER',
          ...tenantAggFilter
        }
      },
      {
        $group: {
          _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } },
          transactions: { $sum: 1 },
          quantity: { $sum: { $abs: '$quantity' } }
        }
      },
      { $sort: { _id: 1 } }
    ]);
    
    const userActivityChart = {
      labels: [],
      transactions: [],
      quantity: []
    };
    
    for (let d = new Date(sevenDaysAgo); d <= today; d.setDate(d.getDate() + 1)) {
      const dateStr = d.toISOString().split('T')[0];
      userActivityChart.labels.push(dateStr);
      
      const dayData = userActivityData.find(u => u._id === dateStr);
      userActivityChart.transactions.push(dayData?.transactions || 0);
      userActivityChart.quantity.push(dayData?.quantity || 0);
    }
    
    // ========== LOW STOCK ALERTS ==========
    // Calculate current stock from StockLedger
    const lowStockProducts = await StockLedger.aggregate([
      { $match: { isDeleted: { $ne: true }, ...tenantAggFilter } },
      {
        $group: {
          _id: '$productId',
          totalIn: { $sum: { $cond: [{ $eq: ['$type', 'IN'] }, '$quantity', 0] } },
          totalOut: { $sum: { $cond: [{ $eq: ['$type', 'OUT'] }, '$quantity', 0] } }
        }
      },
      {
        $addFields: {
          currentStock: { $subtract: ['$totalIn', '$totalOut'] }
        }
      },
      {
        $lookup: {
          from: 'items',
          localField: '_id',
          foreignField: '_id',
          as: 'product'
        }
      },
      { $unwind: '$product' },
      {
        $match: {
          $expr: { $lte: ['$currentStock', { $ifNull: ['$product.reorderLevel', 10] }] },
          'product.isActive': true
        }
      },
      {
        $project: {
          productId: '$_id',
          productName: '$product.name',
          shortName: '$product.shortName',
          currentStock: 1,
          reorderLevel: { $ifNull: ['$product.reorderLevel', 10] },
          unit: '$product.unit'
        }
      },
      { $sort: { currentStock: 1 } },
      { $limit: 20 }
    ]);
    
    // ========== RECENT ACTIVITY (Last 20 transactions) ==========
    const recentActivity = await StockLedger.find({
      createdByRole: { $in: ['MANAGER', 'USER'] }, // Exclude ADMIN activity for this overview
      ...tenantFilter
    })
      .populate('productId', 'name shortName')
      .populate('createdBy', 'name role')
      .sort({ createdAt: -1 })
      .limit(20)
      .lean();
    
    // Format recent activity
    const formattedRecentActivity = recentActivity.map(a => ({
      _id: a._id,
      type: a.type,
      quantity: a.quantity,
      productName: a.productId?.name || 'Unknown',
      shortName: a.productId?.shortName || '',
      userName: a.createdBy?.name || 'Unknown',
      userRole: a.createdBy?.role || 'Unknown',
      companyName: a.type === 'IN' ? a.supplierName : a.buyerName,
      timestamp: a.createdAt,
      serialNumbers: a.serialNumbers?.slice(0, 3) // Show first 3
    }));
    
    // ========== TOP PERFORMERS (Managers & Users) ==========
    const topPerformers = await StockLedger.aggregate([
      { $match: { createdAt: { $gte: thirtyDaysAgo }, createdByRole: { $in: ['MANAGER', 'USER'] }, ...tenantAggFilter } },
      {
        $group: {
          _id: '$createdBy',
          transactions: { $sum: 1 },
          totalQuantity: { $sum: { $abs: '$quantity' } }
        }
      },
      { $sort: { transactions: -1 } },
      { $limit: 5 },
      {
        $lookup: {
          from: 'users',
          localField: '_id',
          foreignField: '_id',
          as: 'user'
        }
      },
      { $unwind: '$user' },
      {
        $project: {
          name: '$user.name',
          role: '$user.role',
          transactions: 1,
          totalQuantity: 1
        }
      }
    ]);
    
    // Format recent transactions array for frontend line chart
    const recentTransactions = stockMovementChart.labels.map((date, idx) => ({
      date,
      in: stockMovementChart.stockIn[idx] || 0,
      out: stockMovementChart.stockOut[idx] || 0,
    }));

    // Format top moving items for frontend bar chart
    const topMovingItems = productWiseStock.map(p => ({
      name: p.shortName || p.name,
      totalIn: p.totalStock || 0,
      totalOut: 0,
      net: p.totalStock || 0
    }));

    // Format low stock items
    const lowStockItems = lowStockProducts.map(p => ({
      id: p._id,
      name: p.name,
      currentStock: p.currentStock || 0,
      threshold: p.lowStockThreshold || 10
    }));

    // ========== SUMMARY RESPONSE ==========
    const responseData = {
      // Normalized top-level fields for frontend analytics
      totalStock: totalStockItems,
      totalItems: totalProducts,
      totalValue: totalStockItems * 150, // estimated portfolio valuation
      recentTransactions,
      topMovingItems,
      lowStockItems,

      // Detailed structures for dashboard panels
      stats: {
        totalProducts,
        activeProducts,
        totalCompanies,
        activeCompanies,
        totalStockItems,
        productsInStock,
        totalManagers,
        activeManagers,
        totalUsers,
        activeUsers,
        serialEnabledProducts,
        stockInToday: stockInToday.totalQuantity,
        stockOutToday: stockOutToday.totalQuantity,
        stockInTodayCount: stockInToday.count,
        stockOutTodayCount: stockOutToday.count
      },
      charts: {
        stockMovement: stockMovementChart,
        productWise: productWiseChart,
        managerActivity: managerActivityChart,
        userActivity: userActivityChart
      },
      lowStockAlerts: lowStockProducts,
      recentActivity: formattedRecentActivity,
      topPerformers
    };
    await setCache(cacheKey, responseData);
    return res.json(responseData);
  } catch (error) {
    console.error('Error fetching admin dashboard:', error);
    res.status(500).json({ message: 'Server error' });
  }
};

router.get('/admin-dashboard', requireAuth, requireRole(['ADMIN', 'SUPER_ADMIN']), handleAdminDashboard);
router.get('/dashboard', requireAuth, requireRole(['ADMIN', 'SUPER_ADMIN', 'MANAGER']), handleAdminDashboard);
router.get('/dashboard-stats', requireAuth, requireRole(['ADMIN', 'SUPER_ADMIN']), handleAdminDashboard);

// ============================================================
// GET /api/reports/kpis — Financial & Operational KPIs
// ============================================================
// Returns: stock valuation at cost & retail, gross margin %,
// dead stock identification, stockout risk, open order pipeline.
// period query param: 7d | 30d | 90d | ytd (default: 30d)
// ============================================================
router.get('/kpis', requireAuth, requireRole(['ADMIN', 'SUPER_ADMIN']), async (req, res) => {
  const cacheKey = `${req.tenantId || 'global'}:kpis:${req.query.period || '30d'}`;
  const cached = await getCached(cacheKey);
  if (cached) return res.json(cached);

  try {
    const PurchaseOrder = require('../models/PurchaseOrder');
    const SalesOrder    = require('../models/SalesOrder');
    const tenantFilter  = req.tenantId ? { tenantId: req.tenantId } : {};
    const tenantAggFilter = req.tenantId && mongoose.Types.ObjectId.isValid(req.tenantId)
      ? { tenantId: new mongoose.Types.ObjectId(req.tenantId) }
      : {};

    // ── Determine dead stock window from period param ──────
    const period = req.query.period || '30d';
    let deadStockDays = 30;
    const now = new Date();
    if (period === '7d')  deadStockDays = 7;
    if (period === '30d') deadStockDays = 30;
    if (period === '90d') deadStockDays = 90;
    if (period === 'ytd') {
      deadStockDays = Math.ceil((now - new Date(now.getFullYear(), 0, 1)) / 86400000);
    }
    const deadStockSince = new Date(now.getTime() - deadStockDays * 86400000);

    // ── 1. Current stock per product with financial valuation ──
    const valuationPipeline = [
      { $match: { isDeleted: { $ne: true }, ...tenantAggFilter } },
      {
        $group: {
          _id: '$productId',
          totalIn:  { $sum: { $cond: [{ $eq: ['$type', 'IN'] }, '$quantity', 0] } },
          totalOut: { $sum: { $cond: [{ $eq: ['$type', 'OUT'] }, '$quantity', 0] } }
        }
      },
      { $addFields: { currentStock: { $subtract: ['$totalIn', '$totalOut'] } } },
      { $match: { currentStock: { $gt: 0 } } },
      {
        $lookup: {
          from: 'items',
          let:  { pid: '$_id' },
          pipeline: [
            { $match: { $expr: { $and: [{ $eq: ['$_id', '$$pid'] }, { $ne: ['$isActive', false] }] } } },
            { $project: { purchasePrice: 1, salesPrice: 1, name: 1, lowStockThreshold: 1 } }
          ],
          as: 'item'
        }
      },
      { $unwind: '$item' },
      {
        $group: {
          _id: null,
          valuationAtCost:   { $sum: { $multiply: ['$currentStock', { $ifNull: ['$item.purchasePrice', 0] }] } },
          valuationAtRetail: { $sum: { $multiply: ['$currentStock', { $ifNull: ['$item.salesPrice', 0] }] } },
          totalStockUnits:   { $sum: '$currentStock' },
          productCount:      { $sum: 1 }
        }
      }
    ];

    // ── 2. Dead stock: products with stock > 0 but no OUT in past N days ──
    const recentOutProductIds = await StockLedger.distinct('productId', {
      type: 'OUT',
      createdAt: { $gte: deadStockSince },
      ...tenantFilter
    });

    const deadStockPipeline = [
      { $match: { isDeleted: { $ne: true }, ...tenantAggFilter } },
      {
        $group: {
          _id: '$productId',
          totalIn:  { $sum: { $cond: [{ $eq: ['$type', 'IN'] }, '$quantity', 0] } },
          totalOut: { $sum: { $cond: [{ $eq: ['$type', 'OUT'] }, '$quantity', 0] } }
        }
      },
      { $addFields: { currentStock: { $subtract: ['$totalIn', '$totalOut'] } } },
      { $match: { currentStock: { $gt: 0 }, _id: { $nin: recentOutProductIds } } },
      {
        $lookup: {
          from: 'items',
          let:  { pid: '$_id' },
          pipeline: [
            { $match: { $expr: { $and: [{ $eq: ['$_id', '$$pid'] }, { $ne: ['$isActive', false] }] } } },
            { $project: { purchasePrice: 1, name: 1, shortName: 1 } }
          ],
          as: 'item'
        }
      },
      { $unwind: { path: '$item', preserveNullAndEmptyArrays: true } },
      {
        $group: {
          _id: null,
          itemCount:      { $sum: 1 },
          trappedCapital: { $sum: { $multiply: ['$currentStock', { $ifNull: ['$item.purchasePrice', 0] }] } }
        }
      }
    ];

    // ── 3. Stockout risk: products with stock <= lowStockThreshold ──
    const stockoutPipeline = [
      { $match: { isDeleted: { $ne: true }, ...tenantAggFilter } },
      {
        $group: {
          _id: '$productId',
          totalIn:  { $sum: { $cond: [{ $eq: ['$type', 'IN'] }, '$quantity', 0] } },
          totalOut: { $sum: { $cond: [{ $eq: ['$type', 'OUT'] }, '$quantity', 0] } }
        }
      },
      { $addFields: { currentStock: { $subtract: ['$totalIn', '$totalOut'] } } },
      {
        $lookup: {
          from: 'items',
          let:  { pid: '$_id' },
          pipeline: [
            { $match: { $expr: { $and: [{ $eq: ['$_id', '$$pid'] }, { $ne: ['$isActive', false] }] } } },
            { $project: { lowStockThreshold: 1, name: 1, shortName: 1 } }
          ],
          as: 'item'
        }
      },
      { $unwind: '$item' },
      {
        $match: {
          $expr: {
            $lte: ['$currentStock', { $ifNull: ['$item.lowStockThreshold', 10] }]
          }
        }
      },
      {
        $project: {
          _id: 0,
          productId: '$_id',
          name: '$item.name',
          shortName: '$item.shortName',
          currentStock: 1,
          threshold: { $ifNull: ['$item.lowStockThreshold', 10] }
        }
      },
      { $sort: { currentStock: 1 } },
      { $limit: 10 }
    ];

    // ── 4. Open order pipeline ─────────────────────────────
    const [
      valuationResult,
      deadStockResult,
      stockoutItems,
      pendingPOs,
      pendingSOs
    ] = await Promise.all([
      StockLedger.aggregate(valuationPipeline),
      StockLedger.aggregate(deadStockPipeline),
      StockLedger.aggregate(stockoutPipeline),
      PurchaseOrder.aggregate([
        { $match: { status: { $in: ['draft', 'approved', 'sent'] }, ...tenantAggFilter } },
        { $group: { _id: null, count: { $sum: 1 }, totalValue: { $sum: '$totalValue' } } }
      ]),
      SalesOrder.aggregate([
        { $match: { status: { $in: ['draft', 'confirmed', 'picking'] }, ...tenantAggFilter } },
        { $group: { _id: null, count: { $sum: 1 }, totalValue: { $sum: '$totalValue' } } }
      ])
    ]);

    // ── Compute margin ─────────────────────────────────────
    const val = valuationResult[0] || { valuationAtCost: 0, valuationAtRetail: 0, totalStockUnits: 0, productCount: 0 };
    const potentialMarginPercent = val.valuationAtRetail > 0
      ? parseFloat((((val.valuationAtRetail - val.valuationAtCost) / val.valuationAtRetail) * 100).toFixed(1))
      : 0;

    const kpis = {
      period,
      financials: {
        valuationAtCost:       parseFloat((val.valuationAtCost || 0).toFixed(2)),
        valuationAtRetail:     parseFloat((val.valuationAtRetail || 0).toFixed(2)),
        potentialMarginPercent,
        totalStockUnits:       val.totalStockUnits || 0,
        productCount:          val.productCount    || 0
      },
      deadStock: {
        itemCount:      deadStockResult[0]?.itemCount      || 0,
        trappedCapital: parseFloat((deadStockResult[0]?.trappedCapital || 0).toFixed(2)),
        windowDays:     deadStockDays
      },
      stockoutRisk: {
        criticalCount: stockoutItems.length,
        items:         stockoutItems
      },
      pipeline: {
        pendingPOs: {
          count:      pendingPOs[0]?.count      || 0,
          totalValue: parseFloat((pendingPOs[0]?.totalValue || 0).toFixed(2))
        },
        pendingSOs: {
          count:      pendingSOs[0]?.count      || 0,
          totalValue: parseFloat((pendingSOs[0]?.totalValue || 0).toFixed(2))
        }
      }
    };

    await setCache(cacheKey, kpis);
    res.json(kpis);
  } catch (error) {
    console.error('Error fetching KPIs:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// ============================================================
// USER/MANAGER SELF-SERVICE REPORTS
// ============================================================

/**
 * GET /api/reports/user-stats
 * Get current user's activity statistics
 */
router.get('/user-stats', requireAuth, async (req, res) => {
  try {
    const userId = req.user._id;
    const tenantFilter = { tenantId: req.tenantId };

    // Count stock IN entries by this user
    const stockInCount = await StockLedger.countDocuments({
      createdBy: userId,
      type: 'IN',
      ...tenantFilter
    });

    // Count stock OUT entries by this user
    const stockOutCount = await StockLedger.countDocuments({
      createdBy: userId,
      type: 'OUT',
      ...tenantFilter
    });

    // Count companies added by this user (if they have a createdBy field)
    let companiesAdded = 0;
    try {
      const Company = require('../models/Company');
      companiesAdded = await Company.countDocuments({ createdBy: userId, ...tenantFilter });
    } catch (e) {
      // Company model might not have createdBy field
    }

    // Count users managed by this user (only for managers)
    let usersManaged = 0;
    if (req.user.role === 'MANAGER' || req.user.role === 'ADMIN' || req.user.role === 'SUPER_ADMIN') {
      usersManaged = await User.countDocuments({ createdBy: userId, ...tenantFilter });
    }

    res.json({
      stockInCount,
      stockOutCount,
      companiesAdded,
      usersManaged
    });

  } catch (error) {
    console.error('Error fetching user stats:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

/**
 * GET /api/reports/user-activity
 * Get current user's recent activity
 * Query params: limit (default 10)
 */
router.get('/user-activity', requireAuth, async (req, res) => {
  try {
    const userId = req.user._id;
    const limit = parseInt(req.query.limit) || 10;
    const tenantFilter = { tenantId: req.tenantId };

    const activities = await StockLedger.find({ createdBy: userId, ...tenantFilter })
      .populate('productId', 'name shortName')
      .sort({ createdAt: -1 })
      .limit(limit);

    const formattedActivities = activities.map(activity => ({
      type: activity.type,
      quantity: activity.quantity,
      productName: activity.productId?.name || 'Unknown Product',
      date: activity.createdAt,
      description: `Stock ${activity.type} - ${activity.quantity} units of ${activity.productId?.name || 'Product'}`
    }));

    res.json(formattedActivities);

  } catch (error) {
    console.error('Error fetching user activity:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

/**
 * GET /api/reports/manager-dashboard
 * Comprehensive dashboard data for managers including stats, charts, alerts
 */
router.get('/manager-dashboard', requireAuth, requireRole(['MANAGER', 'ADMIN']), async (req, res) => {
  // Cache check — keyed per-tenant and user so each manager sees their own data
  const cacheKey = `${req.tenantId || 'global'}:manager-dashboard:${req.userId}`;
  const cached = await getCached(cacheKey);
  if (cached) return res.json(cached);

  try {
    const Company = require('../models/Company');
    const tenantFilter = req.tenantId ? { tenantId: req.tenantId } : {};
    const tenantAggFilter = req.tenantId && mongoose.Types.ObjectId.isValid(req.tenantId)
      ? { tenantId: new mongoose.Types.ObjectId(req.tenantId) }
      : {};
    
    // Date calculations
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const tomorrow = new Date(today);
    tomorrow.setDate(tomorrow.getDate() + 1);
    const sevenDaysAgo = new Date(today);
    sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 6); // 6 days ago + today = 7 days
    
    // Get manager's ID as ObjectId
    const managerId = new mongoose.Types.ObjectId(req.user._id);
    
    // ========== STAT CARDS ==========
    const [
      totalProducts,
      totalUsers,
    ] = await Promise.all([
      Item.countDocuments({ isActive: true, ...tenantFilter }),
      User.countDocuments({ role: 'USER', createdBy: managerId, isActive: true, ...tenantFilter }),
    ]);
    
    // ========== TODAY'S STOCK IN/OUT (All entries, not just manager's) ==========
    const todayStockAgg = await StockLedger.aggregate([
      { 
        $match: { 
          createdAt: { $gte: today, $lt: tomorrow },
          ...tenantAggFilter
        } 
      },
      {
        $group: {
          _id: '$type',
          totalQuantity: { $sum: { $abs: '$quantity' } },
          count: { $sum: 1 }
        }
      }
    ]);
    const stockInToday = todayStockAgg.find(s => s._id === 'IN') || { totalQuantity: 0, count: 0 };
    const stockOutToday = todayStockAgg.find(s => s._id === 'OUT') || { totalQuantity: 0, count: 0 };
    
    // ========== STOCK MOVEMENT CHART (Last 7 days - All data) ==========
    const stockMovementData = await StockLedger.aggregate([
      { $match: { createdAt: { $gte: sevenDaysAgo }, ...tenantAggFilter } },
      {
        $group: {
          _id: {
            date: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } },
            type: '$type'
          },
          total: { $sum: { $abs: '$quantity' } }
        }
      },
      { $sort: { '_id.date': 1 } }
    ]);
    
    // Format for chart
    const stockMovementChart = {
      labels: [],
      stockIn: [],
      stockOut: []
    };
    
    // Generate all dates in range (last 7 days) - use a copy of the date
    const startDate = new Date(sevenDaysAgo);
    const endDate = new Date(today);
    for (let d = new Date(startDate); d <= endDate; d.setDate(d.getDate() + 1)) {
      const dateStr = d.toISOString().split('T')[0];
      stockMovementChart.labels.push(dateStr);
      
      const inData = stockMovementData.find(s => s._id.date === dateStr && s._id.type === 'IN');
      const outData = stockMovementData.find(s => s._id.date === dateStr && s._id.type === 'OUT');
      
      stockMovementChart.stockIn.push(inData?.total || 0);
      stockMovementChart.stockOut.push(outData?.total || 0);
    }
    
    // ========== PRODUCT-WISE STOCK CHART (Top 5) ==========
    const productWiseStock = await StockLedger.aggregate([
      { $match: { isDeleted: { $ne: true }, ...tenantAggFilter } },
      {
        $group: {
          _id: '$productId',
          totalIn: { $sum: { $cond: [{ $eq: ['$type', 'IN'] }, '$quantity', 0] } },
          totalOut: { $sum: { $cond: [{ $eq: ['$type', 'OUT'] }, '$quantity', 0] } }
        }
      },
      {
        $addFields: {
          currentStock: { $subtract: ['$totalIn', '$totalOut'] }
        }
      },
      { $match: { currentStock: { $gt: 0 } } },
      {
        $lookup: {
          from: 'items',
          localField: '_id',
          foreignField: '_id',
          as: 'product'
        }
      },
      { $unwind: '$product' },
      {
        $project: {
          _id: 1,
          name: '$product.name',
          shortName: '$product.shortName',
          totalStock: '$currentStock'
        }
      },
      { $sort: { totalStock: -1 } },
      { $limit: 5 }
    ]);
    
    const productWiseChart = {
      labels: productWiseStock.map(p => p.shortName || p.name),
      data: productWiseStock.map(p => p.totalStock)
    };
    
    // ========== LOW STOCK ALERTS ==========
    const lowStockProducts = await StockLedger.aggregate([
      { $match: { isDeleted: { $ne: true }, ...tenantAggFilter } },
      {
        $group: {
          _id: '$productId',
          totalIn: { $sum: { $cond: [{ $eq: ['$type', 'IN'] }, '$quantity', 0] } },
          totalOut: { $sum: { $cond: [{ $eq: ['$type', 'OUT'] }, '$quantity', 0] } }
        }
      },
      {
        $addFields: {
          currentStock: { $subtract: ['$totalIn', '$totalOut'] }
        }
      },
      {
        $lookup: {
          from: 'items',
          localField: '_id',
          foreignField: '_id',
          as: 'product'
        }
      },
      { $unwind: '$product' },
      {
        $match: {
          $expr: { $lte: ['$currentStock', { $ifNull: ['$product.reorderLevel', 10] }] },
          'product.isActive': true
        }
      },
      {
        $project: {
          productId: '$_id',
          productName: '$product.name',
          shortName: '$product.shortName',
          currentStock: 1,
          reorderLevel: { $ifNull: ['$product.reorderLevel', 10] }
        }
      },
      { $sort: { currentStock: 1 } },
      { $limit: 10 }
    ]);
    
    // ========== RECENT ACTIVITY (Last 10 transactions) ==========
    const recentActivity = await StockLedger.find({ ...tenantFilter })
      .populate('productId', 'name shortName')
      .populate('createdBy', 'name role')
      .sort({ createdAt: -1 })
      .limit(10)
      .lean();
    
    const formattedRecentActivity = recentActivity.map(a => ({
      _id: a._id,
      type: a.type,
      quantity: a.quantity,
      productName: a.productId?.name || 'Unknown',
      shortName: a.productId?.shortName || '',
      userName: a.createdBy?.name || 'Unknown',
      userRole: a.createdBy?.role || 'Unknown',
      timestamp: a.createdAt
    }));
    
    // ========== SUMMARY RESPONSE ==========
    const responseData = {
      stats: {
        totalProducts,
        totalUsers,
        stockInToday: stockInToday.totalQuantity,
        stockOutToday: stockOutToday.totalQuantity
      },
      charts: {
        stockMovement: stockMovementChart,
        productWise: productWiseChart
      },
      lowStockAlerts: lowStockProducts,
      recentActivity: formattedRecentActivity
    };
    await setCache(cacheKey, responseData);
    return res.json(responseData);
  } catch (error) {
    console.error('Error fetching manager dashboard:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// ============================================================
// CSV EXPORT
// ============================================================

/**
 * GET /api/reports/export - Export comprehensive data to CSV
 * Download a CSV file.
 *
 * Query params:
 *   type       - 'stock-ledger' | 'user-activity' | 'products'  (required)
 *   startDate  - ISO date string, e.g. 2026-01-01 (optional)
 *   endDate    - ISO date string, e.g. 2026-03-01 (optional)
 *   userId     - ObjectId string — filter by user (stock-ledger only, optional)
 */
router.get('/export', requireAuth, requireRole(['ADMIN', 'SUPER_ADMIN']), async (req, res) => {
  try {
    const { type, startDate, endDate, userId, format } = req.query;
    const tenantFilter = req.tenantId ? { tenantId: req.tenantId } : {};
    const tenantAggFilter = req.tenantId && mongoose.Types.ObjectId.isValid(req.tenantId)
      ? { tenantId: new mongoose.Types.ObjectId(req.tenantId) }
      : {};

    const allowedTypes = ['stock-ledger', 'user-activity', 'products', 'low-stock'];
    if (!allowedTypes.includes(type)) {
      return res.status(400).json({ message: `type must be one of: ${allowedTypes.join(', ')}` });
    }

    // Escape a single CSV cell
    const cell = (v) => {
      if (v === null || v === undefined) return '';
      const s = String(v);
      return s.includes(',') || s.includes('"') || s.includes('\n')
        ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const csvRow = (cols) => cols.map(cell).join(',');

    let headers = [];
    let rows    = [];

    // ── stock-ledger ───────────────────────────────────────────
    if (type === 'stock-ledger') {
      const match = { ...tenantFilter };
      if (startDate) match.createdAt = { $gte: new Date(startDate) };
      if (endDate)   match.createdAt = { ...(match.createdAt || {}), $lte: new Date(endDate + 'T23:59:59.999Z') };
      if (userId && mongoose.Types.ObjectId.isValid(userId)) {
        match.createdBy = new mongoose.Types.ObjectId(userId);
      }

      const ledger = await StockLedger.find(match)
        .populate('productId', 'name sku')
        .populate('createdBy', 'name email role')
        .sort({ createdAt: -1 })
        .limit(10000)
        .lean();

      headers = ['Date', 'Type', 'Product Name', 'SKU', 'Quantity', 'User Name', 'User Email', 'User Role'];
      rows = ledger.map(l => csvRow([
        l.createdAt?.toISOString(),
        l.type,
        l.productId?.name,
        l.productId?.sku,
        l.quantity,
        l.createdBy?.name,
        l.createdBy?.email,
        l.createdBy?.role
      ]));
    }

    // ── user-activity ──────────────────────────────────────────
    if (type === 'user-activity') {
      const matchDate = { ...tenantAggFilter };
      if (startDate) matchDate.createdAt = { $gte: new Date(startDate) };
      if (endDate)   matchDate.createdAt = { ...(matchDate.createdAt || {}), $lte: new Date(endDate + 'T23:59:59.999Z') };

      const activity = await StockLedger.aggregate([
        { $match: matchDate },
        { $group: {
          _id:           { userId: '$createdBy', type: '$type' },
          count:         { $sum: 1 },
          totalQuantity: { $sum: { $abs: '$quantity' } },
          lastActivity:  { $max: '$createdAt' }
        }},
        { $lookup: { from: 'users', localField: '_id.userId', foreignField: '_id', as: 'user' }},
        { $unwind: { path: '$user', preserveNullAndEmpty: true }},
        { $sort: { lastActivity: -1 } }
      ]);

      headers = ['User Name', 'User Email', 'User Role', 'Action Type', 'Count', 'Total Quantity', 'Last Activity'];
      rows = activity.map(a => csvRow([
        a.user?.name,
        a.user?.email,
        a.user?.role,
        a._id.type,
        a.count,
        a.totalQuantity,
        a.lastActivity?.toISOString()
      ]));
    }

    // ── products ───────────────────────────────────────────────
    if (type === 'products') {
      const matchDate = { ...tenantAggFilter };
      if (startDate) matchDate.createdAt = { $gte: new Date(startDate) };
      if (endDate)   matchDate.createdAt = { ...(matchDate.createdAt || {}), $lte: new Date(endDate + 'T23:59:59.999Z') };

      const products = await StockLedger.aggregate([
        { $match: matchDate },
        { $group: {
          _id:           { productId: '$productId', type: '$type' },
          count:         { $sum: 1 },
          totalQuantity: { $sum: { $abs: '$quantity' } }
        }},
        { $lookup: { from: 'items', localField: '_id.productId', foreignField: '_id', as: 'product' }},
        { $unwind: { path: '$product', preserveNullAndEmpty: true }},
        { $sort: { '_id.productId': 1 } }
      ]);

      headers = ['Product Name', 'SKU', 'Action Type', 'Transaction Count', 'Total Quantity'];
      rows = products.map(p => csvRow([
        p.product?.name,
        p.product?.sku,
        p._id.type,
        p.count,
        p.totalQuantity
      ]));
    }

    // ── low-stock ──────────────────────────────────────────────
    if (type === 'low-stock') {
      const items = await Item.find({ ...tenantFilter, isDeleted: { $ne: true } })
        .select('name sku shortName category currentStock lowStockThreshold salesPrice')
        .sort({ currentStock: 1 })
        .lean();
      const lowItems = items.filter(i => (i.currentStock ?? 0) <= (i.lowStockThreshold ?? 10));
      headers = ['Product Name', 'SKU', 'Category', 'Current Stock', 'Low Stock Threshold', 'Status', 'Sales Price'];
      rows = lowItems.map(i => csvRow([
        i.name || i.shortName,
        i.sku || '—',
        i.category || 'General',
        i.currentStock ?? 0,
        i.lowStockThreshold ?? 10,
        (i.currentStock ?? 0) === 0 ? 'OUT_OF_STOCK' : 'CRITICAL_LOW',
        i.salesPrice ?? 0
      ]));
    }

    if (format === 'json') {
      const parsedData = rows.map(r => {
        const parts = r.split(',');
        const obj = {};
        headers.forEach((h, idx) => {
          obj[h] = parts[idx] ? parts[idx].replace(/^"|"$/g, '') : '';
        });
        return obj;
      });
      return res.json({
        success: true,
        type,
        count: parsedData.length,
        exportedAt: new Date().toISOString(),
        headers,
        data: parsedData
      });
    }

    const filename = `acustock-${type}-${new Date().toISOString().slice(0, 10)}.csv`;
    const csv = [csvRow(headers), ...rows].join('\r\n');

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send('\uFEFF' + csv); // UTF-8 BOM — ensures Excel opens it with correct encoding
  } catch (error) {
    console.error('CSV export error:', error);
    res.status(500).json({ message: 'Server error' });
  }
});

// ============================================================
// TALLY PRIME & ZOHO BOOKS XML DATA BRIDGE
// GET /api/reports/tally-xml
// Query: exportType = 'vouchers' | 'masters' | 'both', startDate, endDate
// ============================================================
router.get('/tally-xml', requireAuth, requireRole(['ADMIN', 'SUPER_ADMIN']), async (req, res) => {
  try {
    const { exportType = 'vouchers', startDate, endDate } = req.query;
    const tenantFilter = req.tenantId ? { tenantId: req.tenantId } : {};

    // Helper to format Date for Tally: YYYYMMDD
    const tallyDate = (d) => {
      const dt = d ? new Date(d) : new Date();
      const y = dt.getFullYear();
      const m = String(dt.getMonth() + 1).padStart(2, '0');
      const day = String(dt.getDate()).padStart(2, '0');
      return `${y}${m}${day}`;
    };

    // Helper to escape XML special chars
    const escapeXml = (unsafe) => {
      if (unsafe === null || unsafe === undefined) return '';
      return String(unsafe)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
    };

    let xmlMessages = [];

    // 1. Export Masters if requested
    if (exportType === 'masters' || exportType === 'both') {
      const items = await Item.find(tenantFilter).lean();
      for (const item of items) {
        const name = escapeXml(item.name || item.shortName || 'Inventory Item');
        const sku = escapeXml(item.sku || '');
        const uom = escapeXml(item.uom || 'PCS');
        const hsn = escapeXml(item.hsn || '');
        const openQty = item.openingStock || item.currentStock || 0;
        const rate = item.costPrice || item.purchasePrice || item.price || 0;
        const value = Math.round(openQty * rate);

        xmlMessages.push(`
    <TALLYMESSAGE xmlns:UDF="TallyUDF">
      <STOCKITEM NAME="${name}" ACTION="Create">
        <NAME>${name}</NAME>
        <PARTNO>${sku}</PARTNO>
        <BASEUNITS>${uom}</BASEUNITS>
        <GSTAPPLICABLE>&#4; Applicable</GSTAPPLICABLE>
        ${hsn ? `<HSNDETAILS><HSNCODE>${hsn}</HSNCODE></HSNDETAILS>` : ''}
        <OPENINGBALANCE>${openQty} ${uom}</OPENINGBALANCE>
        <OPENINGRATE>${rate}</OPENINGRATE>
        <OPENINGVALUE>${value}</OPENINGVALUE>
      </STOCKITEM>
    </TALLYMESSAGE>`);
      }
    }

    // 2. Export Vouchers if requested
    if (exportType === 'vouchers' || exportType === 'both') {
      const match = { ...tenantFilter };
      if (startDate) match.createdAt = { $gte: new Date(startDate) };
      if (endDate) match.createdAt = { ...(match.createdAt || {}), $lte: new Date(endDate + 'T23:59:59.999Z') };

      const entries = await StockLedger.find(match)
        .populate('productId', 'name sku uom hsn costPrice salesPrice')
        .populate('warehouseId', 'name code')
        .populate('createdBy', 'name')
        .sort({ createdAt: 1 })
        .limit(5000)
        .lean();

      for (const entry of entries) {
        const isReceipt = entry.type === 'IN';
        const vchType = isReceipt ? 'Receipt Note' : 'Delivery Note';
        const dateStr = tallyDate(entry.createdAt);
        const vchNum = escapeXml(entry.reference || `ACU-${entry._id.toString().slice(-6).toUpperCase()}`);
        const party = escapeXml(entry.supplier || entry.customerName || (isReceipt ? 'Sundry Creditor' : 'Cash / Sundry Debtor'));
        const itemName = escapeXml(entry.productId?.name || 'Stock Item');
        const uom = escapeXml(entry.productId?.uom || 'PCS');
        const qty = Math.abs(entry.quantity || 1);
        const rate = isReceipt
          ? (entry.productId?.costPrice || 100)
          : (entry.productId?.salesPrice || entry.productId?.costPrice || 100);
        const amount = Math.round(qty * rate);
        const godown = escapeXml(entry.warehouseId?.name || 'Main Warehouse');
        const batchName = escapeXml(entry.lotNumber || 'Primary Lot');

        xmlMessages.push(`
    <TALLYMESSAGE xmlns:UDF="TallyUDF">
      <VOUCHER VCHTYPE="${vchType}" ACTION="Create">
        <DATE>${dateStr}</DATE>
        <VOUCHERTYPENAME>${vchType}</VOUCHERTYPENAME>
        <VOUCHERNUMBER>${vchNum}</VOUCHERNUMBER>
        <PARTYNAME>${party}</PARTYNAME>
        <NARRATION>AcuStock Ledger Move: ${escapeXml(entry.notes || entry.type)} by ${escapeXml(entry.createdBy?.name || 'Admin')}</NARRATION>
        <ALLINVENTORYENTRIES.LIST>
          <STOCKITEMNAME>${itemName}</STOCKITEMNAME>
          <RATE>${rate}/${uom}</RATE>
          <AMOUNT>${isReceipt ? -amount : amount}</AMOUNT>
          <ACTUALQTY>${qty} ${uom}</ACTUALQTY>
          <BILLEDQTY>${qty} ${uom}</BILLEDQTY>
          <BATCHALLOCATIONS.LIST>
            <GODOWNNAME>${godown}</GODOWNNAME>
            <BATCHNAME>${batchName}</BATCHNAME>
            <AMOUNT>${isReceipt ? -amount : amount}</AMOUNT>
            <ACTUALQTY>${qty} ${uom}</ACTUALQTY>
            <BILLEDQTY>${qty} ${uom}</BILLEDQTY>
          </BATCHALLOCATIONS.LIST>
        </ALLINVENTORYENTRIES.LIST>
      </VOUCHER>
    </TALLYMESSAGE>`);
      }
    }

    const tallyEnvelope = `<?xml version="1.0" encoding="UTF-8"?>
<ENVELOPE>
  <HEADER>
    <TALLYREQUEST>Import Data</TALLYREQUEST>
  </HEADER>
  <BODY>
    <IMPORTDATA>
      <REQUESTDESC>
        <REPORTNAME>All Masters</REPORTNAME>
        <STATICVARIABLES>
          <SVCURRENTCOMPANY>AcuStock Enterprise</SVCURRENTCOMPANY>
        </STATICVARIABLES>
      </REQUESTDESC>
      <REQUESTDATA>${xmlMessages.join('')}
      </REQUESTDATA>
    </IMPORTDATA>
  </BODY>
</ENVELOPE>`;

    const fileName = `tally-prime-${exportType}-${new Date().toISOString().slice(0, 10)}.xml`;
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.send(tallyEnvelope);
  } catch (err) {
    console.error('Tally XML export error:', err);
    res.status(500).json({ message: 'Failed to generate Tally XML', error: err.message });
  }
});

const { getGstr1Export, reconcileGstr2bEntries } = require('../services/gstComplianceService');
const VendorBill = require('../models/VendorBill');

// GET /api/reports/gstr-1 - GSTR-1 B2B/B2CS/CDNR/HSN export
router.get('/gstr-1', requireAuth, requireRole(['ADMIN', 'SUPER_ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const data = await getGstr1Export({
      tenantId: req.tenantId,
      fromDate: req.query.fromDate,
      toDate: req.query.toDate,
    });
    res.json({ success: true, ...data });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/reports/gstr-2b/reconcile - Reconcile uploaded GSTR-2B JSON against VendorBills
router.post('/gstr-2b/reconcile', requireAuth, requireRole(['ADMIN', 'SUPER_ADMIN', 'MANAGER']), async (req, res) => {
  try {
    const entries = Array.isArray(req.body?.entries) ? req.body.entries : [];
    const vendorBills = await VendorBill.find({ tenantId: req.tenantId }).populate('supplierId', 'gstin name').lean();
    const result = reconcileGstr2bEntries({ vendorBills, gstr2bEntries: entries });
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;