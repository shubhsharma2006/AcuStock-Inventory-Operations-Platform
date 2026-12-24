'use strict';
const router = require('express').Router();
const mongoose = require('mongoose');
const { catalog, templates, CustomRole } = require('../core/permissions/business');
const { requireAuth, requireRole } = require('../middleware/auth');
const { requireModuleAccess } = require('../middleware/requireModuleAccess');
const User = require('../models/User');
const { logBusinessEvent } = require('../utils/auditHelper');

router.use(requireAuth, requireRole(['ADMIN','SUPER_ADMIN']), requireModuleAccess('users','FULL_ACCESS'));
router.use((req,res,next) => {
  res.set('Cache-Control','no-store');
  if (!req.tenantId || req.isImpersonated || req.moduleAccess === 'READ_ONLY') return res.sendStatus(403);
  next();
});
router.get('/', async (req,res,next) => {
  try {
    const roles = await CustomRole.find({tenantId:req.tenantId}).sort({name:1}).lean();
    res.json({roles,catalog,templates});
  } catch (e) { next(e); }
});
async function save(req,res,next) {
  const { name,actions,members,version } = req.body || {};
  const { tenantId,userId } = req;
  if (typeof name !== 'string' || !name.trim() || name.length > 60 ||
      !Array.isArray(actions) || actions.some(key => !catalog.some(x => x.key === key)) ||
      !Array.isArray(members) || members.length > 500 || members.some(id => !mongoose.isObjectIdOrHexString(id)) ||
      (req.params.id && !mongoose.isObjectIdOrHexString(req.params.id))) {
    return res.status(400).json({error:'Check role name, actions and members.'});
  }
  try {
    const role = req.params.id ? await CustomRole.findOne({tenantId,_id:req.params.id}) : new CustomRole({tenantId});
    if (!role) return res.sendStatus(404);
    if (!role.isNew && role.__v !== version) return res.status(409).json({error:'Reload this role before saving.'});
    const found = await User.countDocuments({tenantId,_id:{$in:members},role:{$in:['MANAGER','USER']},isDeleted:{$ne:true}});
    if (found !== members.length) return res.status(400).json({error:'Select distinct staff members in this business.'});
    const before = {name:role.name,actions:[...role.actions],members:[...role.members]};
    role.set({ name:name.trim(),actions:[...new Set(actions)],members,updatedBy:userId });
    await role.save();
    await logBusinessEvent({req,action:'PERMISSION_UPDATED',entityType:'Permission',entityId:role._id,
      changes:{before,after:{name:role.name,actions:role.actions,members:role.members,
        assigned:members.filter(id=>!before.members.some(old=>String(old)===id)),
        revoked:before.members.filter(id=>!members.includes(String(id)))}}});
    global.emitRealTimeUpdate?.('governance:revoked',{tenantId,message:'Staff access changed'},'all');
    res.json({role});
  } catch (e) {
    if (e.code === 11000 || e.name === 'VersionError') return res.status(409).json({error:'Role changed or a name or staff member is already assigned.'});
    next(e);
  }
}
router.put('/credentials/:userId',async (req,res,next)=>{
  try {
    const {userId}=req.params;
    const {registrationNumber,validUntil,revoke}=req.body || {};
    if (!mongoose.isObjectIdOrHexString(userId) || String(req.userId)===userId) return res.sendStatus(400);
    const expiry=new Date(validUntil);
    if (revoke!==true && (typeof registrationNumber!=='string' || !registrationNumber.trim() ||
        registrationNumber.length>80 || !(expiry>new Date()))) {
      return res.status(400).json({error:'Provide registration and future expiry.'});
    }
    const credentials=revoke===true ? {isLicensedPharmacist:false} : {
      isLicensedPharmacist:true,registrationNumber:registrationNumber.trim(),licenseValidUntil:expiry,
      verifiedByAdminId:req.userId,verifiedByAdminAt:new Date(),
    };
    const result=await User.updateOne({_id:userId,tenantId:req.tenantId,isActive:true,role:{$in:['USER','MANAGER']}},
      {$set:{pharmacyCredentials:credentials}},{runValidators:true});
    if (!result.matchedCount) return res.sendStatus(404);
    await logBusinessEvent({req,action:'PERMISSION_UPDATED',entityType:'User',entityId:userId,
      changes:{pharmacistVerified:revoke!==true}});
    res.json({success:true});
  } catch(e){next(e);}
});
router.post('/',save);
router.put('/:id',save);
module.exports = router;
