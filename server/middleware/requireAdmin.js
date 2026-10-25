/**
 * Express middleware that requires an authenticated admin session.
 * Returns 401 if the request does not have a valid admin session.
 */
function requireAdmin(req, res, next) {
  if (!req.session || !req.session.adminId) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  next();
}

module.exports = requireAdmin;

