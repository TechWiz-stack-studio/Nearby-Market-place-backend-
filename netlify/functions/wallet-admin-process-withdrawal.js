'use strict';
const {
  getDb, ok, fail, methodNotAllowed, parseBody, wrap,
  requireAdmin, nowIso
} = require('./_shared');

/**
 * POST /api/wallet-admin-process-withdrawal   (Authorization: Bearer <admin token>)
 * { requestId, action: 'paid' | 'failed', note }
 * 'paid'   -> admin has already made the bank transfer manually.
 * 'failed' -> the reserved amount is returned to the seller's balance.
 */
exports.handler = wrap(async (event) => {
  if (event.httpMethod !== 'POST') return methodNotAllowed('POST');
  requireAdmin(event);

  const { requestId, action, note } = parseBody(event);
  if (!requestId) return fail(400, 'requestId is required.');
  if (!['paid', 'failed'].includes(action)) return fail(400, 'action must be "paid" or "failed".');

  const db = getDb();
  const requestRef = db.collection('withdrawalRequests').doc(String(requestId));

  const result = await db.runTransaction(async (t) => {
    const reqSnap = await t.get(requestRef);
    if (!reqSnap.exists) { const e = new Error('Withdrawal request not found.'); e.statusCode = 404; throw e; }
    const req = reqSnap.data();
    if (['paid', 'failed'].includes(req.status)) {
      const e = new Error(`This request is already marked ${req.status}.`); e.statusCode = 409; throw e;
    }

    const at = nowIso();
    const cleanNote = String(note || '').slice(0, 300);

    if (action === 'paid') {
      t.update(requestRef, { status: 'paid', processedAt: at, adminNote: cleanNote });
      t.set(db.collection('walletTransactions').doc(), {
        sellerId: req.sellerId, type: 'withdrawal_paid', direction: 'info',
        amount: req.amount, status: 'paid', requestId: requestRef.id,
        description: 'Withdrawal paid out', createdAt: at
      });
      return { status: 'paid' };
    }

    // failed: reverse the reservation
    const walletRef = db.collection('vendorWallets').doc(String(req.sellerId));
    const walletSnap = await t.get(walletRef);
    const available = walletSnap.exists ? Number(walletSnap.data().availableBalance || 0) : 0;
    t.set(walletRef, { sellerId: req.sellerId, availableBalance: available + Number(req.amount), updatedAt: at }, { merge: true });
    t.update(requestRef, { status: 'failed', processedAt: at, adminNote: cleanNote });
    t.set(db.collection('walletTransactions').doc(), {
      sellerId: req.sellerId, type: 'withdrawal_reversal', direction: 'credit',
      amount: req.amount, status: 'posted', requestId: requestRef.id,
      description: 'Withdrawal failed — amount returned', createdAt: at
    });
    return { status: 'failed' };
  });

  return ok(result);
});
