const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');

function passwordChangeKey() {
  return crypto.createHmac('sha256', process.env.JWT_SECRET).update('password-change-session-v1').digest();
}

function issuePasswordChangeSession(user, res) {
  const token = jwt.sign({ _id: user._id, tokenVersion: user.tokenVersion || 0 }, passwordChangeKey(), {
    audience: 'password-change', expiresIn: '10m'
  });
  res.cookie('authToken', token, {
    httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'strict', path: '/', maxAge: 600000
  });
  return res.json({
    success: true, code: 'FORCE_PASSWORD_RESET', forcePasswordReset: true,
    message: 'Password reset required. Please change your password.',
    user: { id: user._id, name: user.name, role: user.role, email: user.email, phone: user.phone }
  });
}

function verifyPasswordChangeSession(token) {
  return jwt.verify(token, passwordChangeKey(), { audience: 'password-change', algorithms: ['HS256'] });
}

module.exports = { issuePasswordChangeSession, verifyPasswordChangeSession };
