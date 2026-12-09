'use strict';
const { getDb, ok, methodNotAllowed, wrap, requireAdmin } = require('./_shared');

/** GET /api/wallet-admin-list-withdrawals   (Authorization: Bearer <admin token>) */
exports.handler = wrap(async (event) => {
  if (event.httpMethod !== 'GET') return methodNotAllowed('GET');
  requireAdmin(event);

  const snap = await getDb().collection('withdrawalRequests').orderBy('createdAt', 'desc').limit(100).get();
  return ok({ requests: snap.docs.map((d) => Object.assign({ id: d.id }, d.data())) });
});
