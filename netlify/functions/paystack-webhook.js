'use strict';
const crypto = require('crypto');
const {
  getDb, json, methodNotAllowed, rawBody, wrap,
  safeEqual, findOrderByReference, markOrderPaid, nowIso
} = require('./_shared');

/**
 * POST /api/paystack-webhook
 * Paystack's server-to-server notification and the source of truth for
 * payments (works even if the buyer closes the browser tab).
 * The request is trusted ONLY if the HMAC-SHA512 signature is valid.
 */
exports.handler = wrap(async (event) => {
  if (event.httpMethod !== 'POST') return methodNotAllowed('POST');

  const secret = process.env.PAYSTACK_SECRET_KEY;
  if (!secret) return json(500, { status: false, message: 'Server is missing PAYSTACK_SECRET_KEY.' });

  const raw = rawBody(event);
  const signature = (event.headers && (event.headers['x-paystack-signature'] || event.headers['X-Paystack-Signature'])) || '';
  const expected = crypto.createHmac('sha512', secret).update(raw).digest('hex');
  if (!signature || !safeEqual(signature, expected)) {
    return json(401, { status: false, message: 'Invalid signature.' });
  }

  let payload;
  try { payload = JSON.parse(raw); } catch (_) { return json(400, { status: false, message: 'Invalid JSON.' }); }

  // Acknowledge every other event type so Paystack stops retrying.
  if (payload.event !== 'charge.success') return json(200, { status: true, message: 'Ignored.' });

  const txn = payload.data || {};
  const db = getDb();
  const orderDoc = await findOrderByReference(db, txn.reference);
  if (!orderDoc) return json(200, { status: true, message: 'Order not found; ignored.' });
  const order = orderDoc.data();

  const expectedKobo = Math.round(Number(order.total) * 100);
  if (Number(txn.amount) !== expectedKobo || String(txn.currency || 'NGN') !== 'NGN') {
    await orderDoc.ref.update({
      paymentStatus: 'amount_mismatch',
      paymentFlag: `Webhook paid ${txn.amount} kobo, expected ${expectedKobo}`,
      flaggedAt: nowIso()
    });
    return json(200, { status: true, message: 'Amount mismatch flagged.' });
  }

  await markOrderPaid(db, orderDoc.ref, txn);
  return json(200, { status: true, message: 'OK' });
});
