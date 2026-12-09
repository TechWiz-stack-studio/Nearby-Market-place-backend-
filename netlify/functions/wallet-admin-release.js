'use strict';
const {
  getDb, ok, fail, methodNotAllowed, parseBody, wrap,
  requireAdmin, findSeller, nowIso
} = require('./_shared');

/**
 * POST /api/wallet-admin-release   (Authorization: Bearer <admin token>)
 * Credits sellers for a PAID order that has been marked Completed.
 * Idempotent: each (order, seller) credit uses a deterministic ledger ID.
 */
exports.handler = wrap(async (event) => {
  if (event.httpMethod !== 'POST') return methodNotAllowed('POST');
  requireAdmin(event);

  const { orderId } = parseBody(event);
  if (!orderId) return fail(400, 'orderId is required.');
  const db = getDb();

  let orderDoc = await db.collection('orders').doc(String(orderId)).get();
  if (!orderDoc.exists) {
    const q = await db.collection('orders').where('id', '==', String(orderId)).limit(1).get();
    if (q.empty) return fail(404, 'Order not found.');
    orderDoc = q.docs[0];
  }
  const order = orderDoc.data();

  if (order.paymentStatus !== 'paid') return fail(400, 'This order has no verified payment.');
  if (order.status !== 'Completed') return fail(400, 'Order must be marked Completed before earnings are released.');

  // Group the seller's product subtotal (delivery and service fee excluded).
  const perSeller = new Map();
  (order.items || []).forEach((i) => {
    if (!i.sellerId) return;
    const k = String(i.sellerId);
    perSeller.set(k, (perSeller.get(k) || 0) + Number(i.price || 0) * Number(i.qty || 1));
  });
  if (!perSeller.size) return fail(400, 'This order has no seller items to release.');

  let released = 0;
  let creditedAny = false;
  const skipped = [];

  for (const [rawSellerId, amount] of perSeller) {
    const seller = await findSeller(db, rawSellerId);
    if (!seller) { skipped.push(rawSellerId); continue; }
    const key = String(seller.sellerId || seller.firestoreId);
    const ledgerRef = db.collection('walletTransactions').doc(`release_${orderDoc.id}_${key}`.replace(/\//g, '_'));
    const walletRef = db.collection('vendorWallets').doc(key);

    const credited = await db.runTransaction(async (t) => {
      const [ledgerSnap, walletSnap] = await Promise.all([t.get(ledgerRef), t.get(walletRef)]);
      if (ledgerSnap.exists) return false;
      const available = walletSnap.exists ? Number(walletSnap.data().availableBalance || 0) : 0;
      const createdAt = nowIso();
      t.set(walletRef, { sellerId: key, availableBalance: available + amount, updatedAt: createdAt }, { merge: true });
      t.set(ledgerRef, {
        sellerId: key,
        type: 'earning_release',
        direction: 'credit',
        amount,
        status: 'posted',
        orderId: order.id || orderDoc.id,
        description: `Earnings for order #${order.id || orderDoc.id}`,
        createdAt
      });
      return true;
    });
    if (credited) { released += amount; creditedAny = true; }
  }

  return ok({ released, alreadyReleased: !creditedAny && skipped.length === 0, skippedSellers: skipped });
});
