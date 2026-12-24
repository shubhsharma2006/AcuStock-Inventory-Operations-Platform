'use strict';
const mongoose = require('mongoose');
const Company = require('../models/Company');
const User = require('../models/User');
const { scope } = require('../middleware/businessActions');
const { resolveAllModulesForUser } = require('../middleware/requireModuleAccess');

const id = mongoose.Schema.Types.ObjectId;
const schema = new mongoose.Schema({
  tenantId: {type:id,required:true},
  userId: {type:id,required:true},
  state: {type:String,default:'pending',enum:['pending','done','denied','too_large']},
  ids: [id],
  createdAt: {type:Date,default:Date.now,expires:3600},
});
schema.index({state:1,createdAt:1});
const ExportJob = mongoose.model('CustomerExport',schema);

function customerRows(tenantId,user,ids,projection = 'name email phone') {
  const filter = {tenantId, ...scope({user}), type:{$in:['BUYER','CUSTOMER']}, isActive:true};
  if (ids) filter._id = {$in:ids};
  return Company.find(filter).select(projection).sort({_id:1}).limit(5001).lean();
}

// Keep only IDs so download can reapply current access and fetch fresh contact fields.
async function processExport() {
  const job = await ExportJob.findOne({state:'pending'}).sort({createdAt:1}).lean();
  if (!job) return;
  const {tenantId,userId} = job;
  const user = await User.findOne({_id:userId,tenantId,isActive:true,isDeleted:{$ne:true},employmentStatus:'ACTIVE'});
  const policy = user && await resolveAllModulesForUser(tenantId,userId,user.role);
  let state = 'denied';
  let ids = [];
  if (policy?.actions?.['crm.customer.export']) {
    const rows = await customerRows(tenantId,user,null,'_id');
    state = rows.length > 5000 ? 'too_large' : 'done';
    if (state === 'done') ids = rows.map(row => row._id);
  }
  await ExportJob.updateOne({_id:job._id,tenantId,state:'pending'},{$set:{state,ids}});
}
module.exports = { ExportJob, customerRows, processExport };
