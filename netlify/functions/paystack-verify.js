'use strict';
const {
  getDb, ok, fail, methodNotAllowed, wrap,
  paystack, findOrderByReference, markOrderPaid, nowIso
} = require('./_shared');

/**
 * GET /api/paystack-verify?reference=...
 * Asks Paystack for the real transaction status, checks the paid amount
 * against the order total, and (idempotently) marks the order paid.
 */
exports.handler = wrap(async (event) => {
  if (event.httpMethod !== 'GET') return methodNotAllowed('GET');

  const reference = String((event.queryStringParameters || {}).reference || '').trim();
  if (!reference || reference.length > 100) return fail(400, 'A payment reference is required.');

  const db = getDb();
  const orderDoc = await findOrderByReference(db, reference);
  if (!orderDoc) return fail(404, 'No order found for this payment reference.');
  const order = orderDoc.data();

  // Already confirmed (e.g. by the webhook): no need to ask Paystack again.
  if (order.paymentStatus === 'paid') {
    return ok({ status: 'success', orderId: order.id || orderDoc.id, alreadyPaid: true });
  }

  const result = await paystack(`/transaction/verify/${encodeURIComponent(reference)}`, { method: 'GET' });
  const txn = result.data || {};

  if (txn.status === 'success') {
    const expectedKobo = Math.round(Number(order.total) * 100);
    if (Number(txn.amount) !== expectedKobo || String(txn.currency || 'NGN') !== 'NGN') {
      await orderDoc.ref.update({
        paymentStatus: 'amount_mismatch',
        paymentFlag: `Paid ${txn.amount} kobo, expected ${expectedKobo}`,
        flaggedAt: nowIso()
      });
      return fail(409, 'Payment amount does not match the order total. Please contact NEARBUY support.');
    }
    const outcome = await markOrderPaid(db, orderDoc.ref, txn);
    return ok({ status: 'success', orderId: order.id || orderDoc.id, alreadyPaid: !outcome.newlyPaid });
  }

  if (txn.status === 'failed') {
    await orderDoc.ref.update({ paymentStatus: 'failed' }).catch(() => {});
    return ok({ status: 'failed', orderId: order.id || orderDoc.id });
  }

  // 'abandoned', 'ongoing', 'pending', 'processing', ...
  return ok({ status: txn.status || 'pending', orderId: order.id || orderDoc.id });
});
