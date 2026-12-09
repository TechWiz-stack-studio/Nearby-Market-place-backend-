'use strict';
const crypto = require('crypto');
const {
  getDb, ok, fail, methodNotAllowed, parseBody, wrap,
  normalizePhone, nowIso, siteBaseUrl, paystack, priceCart
} = require('./_shared');

/**
 * POST /api/paystack-initialize
 * Re-prices the cart from Firestore, creates a pending order, then creates
 * the Paystack transaction. The browser never decides the amount.
 */
exports.handler = wrap(async (event) => {
  if (event.httpMethod !== 'POST') return methodNotAllowed('POST');

  const body = parseBody(event);
  const db = getDb();

  const email = String(body.email || '').trim();
  const state = String(body.state || '').trim();
  const lga = String(body.lga || '').trim();
  const address = String(body.address || '').trim();
  const note = String(body.note || '').trim().slice(0, 500);
  const phone = normalizePhone(body.userPhone);

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail(400, 'Please enter a valid email address.');
  if (!lga) return fail(400, 'Please enter your LGA / Area.');
  if (!address) return fail(400, 'Please enter your delivery address.');
  if (phone.length < 10) return fail(400, 'Please enter a valid phone number.');

  const priced = await priceCart(db, body.items, state);

  // If the browser's total differs, a price/fee changed since the cart loaded.
  if (body.total !== undefined && Number(body.total) !== priced.total) {
    return fail(409, 'Some prices have changed. Please refresh your cart and try again.', {
      expectedTotal: priced.total
    });
  }

  const orderId = `NB-${Date.now()}-${crypto.randomInt(1000, 9999)}`;
  const reference = `NBPAY-${orderId}`;
  const sellerIds = Array.from(new Set(priced.lines.map((l) => String(l.sellerId)).filter(Boolean)));

  const order = {
    id: orderId,
    ref: reference,
    userName: String(body.userName || '').slice(0, 120),
    userPhone: phone,
    phone,
    email,
    state,
    lga,
    address,
    note,
    items: priced.lines,
    sellerIds,
    subtotal: priced.subtotal,
    serviceFee: priced.serviceFee,
    delivery: priced.delivery,
    total: priced.total,
    currency: 'NGN',
    paymentMethod: 'paystack',
    paymentStatus: 'pending',
    status: 'Payment Pending Verification',
    createdAt: nowIso(),
    date: new Date().toLocaleDateString('en-NG')
  };

  // Order doc ID === order.id so the storefront and admin tools line up.
  await db.collection('orders').doc(orderId).set(order);

  const base = siteBaseUrl(event);
  let data;
  try {
    const result = await paystack('/transaction/initialize', {
      method: 'POST',
      body: JSON.stringify({
        email,
        amount: Math.round(priced.total * 100), // kobo
        currency: 'NGN',
        reference,
        callback_url: base ? `${base}/?payment=return` : undefined,
        metadata: { orderId, phone, custom_fields: [{ display_name: 'Order', variable_name: 'order_id', value: orderId }] }
      })
    });
    data = result.data;
  } catch (error) {
    // Don't leave an unpayable order behind.
    await db.collection('orders').doc(orderId).update({ paymentStatus: 'failed', status: 'Rejected', failureReason: 'initialize_failed' }).catch(() => {});
    throw error;
  }

  return ok({
    reference: data.reference || reference,
    access_code: data.access_code,
    authorization_url: data.authorization_url,
    orderId,
    amount: priced.total
  });
});
