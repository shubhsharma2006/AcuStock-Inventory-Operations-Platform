'use strict';
const User = require('../../models/User');
const Tenant = require('../../models/Tenant');
const reject = (message,statusCode = 403) => { throw Object.assign(new Error(message),{statusCode}); };

async function verifyPrescription({tenantId,userId,mayVerifyPrescription,customerMeta,session,now}) {
  if (!mayVerifyPrescription || process.env.PHARMACY_DISPENSING_APPROVED !== 'true') {
    reject('Restricted dispensing requires approved configuration and pharmacist access.');
  }
  if (customerMeta?.verified !== true ||
      !['patientName','doctorName','prescriptionRef'].every(k => typeof customerMeta[k] === 'string' && customerMeta[k].trim())) {
    reject('Confirm the prescription and provide patient, prescriber and prescription reference.',400);
  }
  const licensed = await User.exists({_id:userId,tenantId,isActive:true,isDeleted:{$ne:true},
    employmentStatus:'ACTIVE','pharmacyCredentials.isLicensedPharmacist':true,
    'pharmacyCredentials.registrationNumber':/\S/,
    'pharmacyCredentials.verifiedByAdminId':{$type:'objectId',$ne:userId},
    'pharmacyCredentials.verifiedByAdminAt':{$type:'date',$lte:now},
    'pharmacyCredentials.licenseValidUntil':{$gt:now},
  }).session(session);
  if (!licensed) reject('A verified pharmacist with a current licence is required.');
  const approved = await Tenant.exists({_id:tenantId,isActive:true,'complianceProfile.drugLicenseNo':/\S/,
    'complianceProfile.drugLicenseExpiry':{$gt:now}}).session(session);
  if (!approved) reject('Review the pharmacy licence before dispensing.');
  return {verifiedBy:userId,verifiedAt:now};
}
module.exports = {verifyPrescription};
