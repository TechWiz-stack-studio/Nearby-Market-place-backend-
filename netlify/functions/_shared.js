'use strict';
/**
 * Shared helpers for all NEARBUY Netlify Functions.
 * Secrets are read ONLY from Netlify environment variables.
 */
const crypto = require('crypto');
const admin = require('firebase-admin');

// ------------------------------------------------------------------
// Firebase Admin
// ------------------------------------------------------------------
function getDb() {
  if (!admin.apps.length) {
    const projectId = process.env.FIREBASE_PROJECT_ID;
    const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
    let privateKey = process.env.FIREBASE_PRIVATE_KEY;
    if (!projectId || !clientEmail || !privateKey) {
      const err = new Error('Server is missing Firebase configuration (FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY).');
      err.statusCode = 500;
      throw err;
    }
    // Netlify stores the key on one line with literal "\n" sequences.
    privateKey = privateKey.replace(/\\n/g, '\n').replace(/^"|"$/g, '');
    admin.initializeApp({
      credential: admin.credential.cert({ projectId, clientEmail, privateKey })
    });
  }
  return admin.firestore();
}

// ------------------------------------------------------------------
// HTTP helpers
// ------------------------------------------------------------------
const JSON_HEADERS = {
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store'
};

function json(statusCode, body) {
  return { statusCode, headers: JSON_HEADERS, body: JSON.stringify(body) };
}

function ok(data, extra) {
  return json(200, Object.assign({ status: true, data }, extra || {}));
}

function fail(statusCode, message, extra) {
  return json(statusCode, Object.assign({ status: false, message }, extra || {}));
}

function methodNotAllowed(allowed) {
  return {
    statusCode: 405,
    headers: Object.assign({ Allow: allowed }, JSON_HEADERS),
    body: JSON.stringify({ status: false, message: 'Method not allowed' })
  };
}

function parseBody(event) {
  try {
    const raw = event.isBase64Encoded
      ? Buffer.from(event.body || '', 'base64').toString('utf8')
      : (event.body || '');
    return raw ? JSON.parse(raw) : {};
  } catch (_) {
    const err = new Error('Invalid JSON body.');
    err.statusCode = 400;
    throw err;
  }
}

function rawBody(event) {
  return event.isBase64Encoded
    ? Buffer.from(event.body || '', 'base64').toString('utf8')
    : (event.body || '');
}

/** Wrap a handler so thrown errors become clean JSON responses. */
function wrap(fn) {
  return async (event, context) => {
    try {
      return await fn(event, context);
    } catch (error) {
      const code = error.statusCode || 500;
      if (code >= 500) console.error('[nearbuy] function error:', error);
      return fail(code, code >= 500 && !error.statusCode ? 'Server error. Please try again.' : error.message);
    }
  };
}

// ------------------------------------------------------------------
// Misc utilities
// ------------------------------------------------------------------
const normalizePhone = (p) => String(p || '').replace(/\D/g, '');
const nowIso = () => new Date().toISOString();
const sha256Hex = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  if (x.length !== y.length) return false;
  return crypto.timingSafeEqual(x, y);
}

function siteBaseUrl(event) {
  if (process.env.URL) return process.env.URL.replace(/\/$/, '');
  const host = event.headers && (event.headers['x-forwarded-host'] || event.headers.host);
  return host ? `https://${host}` : '';
}

// ------------------------------------------------------------------
// Paystack
// ------------------------------------------------------------------
async function paystack(path, options) {
  const secret = process.env.PAYSTACK_SECRET_KEY;
  if (!secret) {
    const err = new Error('Server is missing PAYSTACK_SECRET_KEY.');
    err.statusCode = 500;
    throw err;
  }
  const response = await fetch(`https://api.paystack.co${path}`, Object.assign({}, options, {
    headers: Object.assign({
      Authorization: `Bearer ${secret}`,
      'Content-Type': 'application/json'
    }, (options && options.headers) || {})
  }));
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.status === false) {
    const err = new Error(data.message || `Paystack request failed (${response.status}).`);
    err.statusCode = response.status >= 500 ? 502 : 400;
    throw err;
  }
  return data;
}

// ------------------------------------------------------------------
// Pricing — always recalculated on the server from Firestore.
// Mirrors the storefront formula: service fee = N100 per unit,
// delivery = N1,500 in Lagos, N3,500 elsewhere.
// ------------------------------------------------------------------
const SERVICE_FEE_PER_UNIT = 100;
const DELIVERY_LAGOS = 1500;
const DELIVERY_OUTSIDE = 3500;

async function findProduct(db, rawId) {
  if (rawId === undefined || rawId === null || rawId === '') return null;
  const id = String(rawId);
  if (!id.includes('/')) {
    const byDocId = await db.collection('products').doc(id).get();
    if (byDocId.exists) return Object.assign({ firestoreId: byDocId.id }, byDocId.data());
  }
  const candidates = [id];
  if (/^\d+$/.test(id)) candidates.push(Number(id));
  for (const value of candidates) {
    const snap = await db.collection('products').where('id', '==', value).limit(1).get();
    if (!snap.empty) {
      const d = snap.docs[0];
      return Object.assign({ firestoreId: d.id }, d.data());
    }
  }
  return null;
}

async function priceCart(db, items, state) {
  if (!Array.isArray(items) || items.length === 0) {
    const err = new Error('Your cart is empty.');
    err.statusCode = 400;
    throw err;
  }
  if (items.length > 50) {
    const err = new Error('Too many items in one order.');
    err.statusCode = 400;
    throw err;
  }

  const lines = [];
  for (const item of items) {
    const qty = Number(item && item.qty);
    if (!Number.isInteger(qty) || qty < 1 || qty > 100) {
      const err = new Error('Invalid item quantity.');
      err.statusCode = 400;
      throw err;
    }
    const product = await findProduct(db, item.productId || item.id);
    if (!product) {
      const err = new Error(`"${(item && item.name) || 'An item'}" is no longer available. Please remove it from your cart.`);
      err.statusCode = 409;
      throw err;
    }
    const price = Number(product.price);
    if (!Number.isFinite(price) || price <= 0) {
      const err = new Error(`"${product.name || 'An item'}" has no valid price.`);
      err.statusCode = 409;
      throw err;
    }
    lines.push({
      id: product.id !== undefined ? product.id : product.firestoreId,
      productId: product.firestoreId,
      name: product.name || (item && item.name) || 'Product',
      price,
      qty,
      sellerId: product.sellerId || '',
      sellerName: product.sellerName || product.business || product.brand || ''
    });
  }

  const subtotal = lines.reduce((s, l) => s + l.price * l.qty, 0);
  const totalQuantity = lines.reduce((s, l) => s + l.qty, 0);
  const serviceFee = totalQuantity * SERVICE_FEE_PER_UNIT;
  const delivery = state === 'Lagos' ? DELIVERY_LAGOS : DELIVERY_OUTSIDE;
  const total = subtotal + serviceFee + delivery;
  return { lines, subtotal, serviceFee, delivery, total };
}

// ------------------------------------------------------------------
// Orders & payment confirmation
// ------------------------------------------------------------------
async function findOrderByReference(db, reference) {
  const snap = await db.collection('orders').where('ref', '==', String(reference)).limit(1).get();
  if (snap.empty) return null;
  return snap.docs[0];
}

/**
 * Atomically marks an order paid. Safe to call from verify AND webhook:
 * only the first caller flips the order and sends notifications.
 * Returns { newlyPaid: boolean, order }.
 */
async function markOrderPaid(db, orderRef, txn) {
  const outcome = await db.runTransaction(async (t) => {
    const snap = await t.get(orderRef);
    if (!snap.exists) {
      const err = new Error('Order not found.');
      err.statusCode = 404;
      throw err;
    }
    const order = snap.data();
    if (order.paymentStatus === 'paid') return { newlyPaid: false, order };

    const update = {
      paymentStatus: 'paid',
      paidAt: nowIso(),
      paystackTransactionId: txn.id || null,
      paidAmount: Number(txn.amount || 0) / 100,
      paymentChannel: txn.channel || null
    };
    // Only advance the status if the order is still awaiting payment.
    if (!order.status || order.status === 'Payment Pending Verification' || order.status === 'Placed') {
      update.status = 'Confirmed';
    }
    t.update(orderRef, update);
    return { newlyPaid: true, order: Object.assign({}, order, update) };
  });

  if (outcome.newlyPaid) {
    try {
      await notifyPaidOrder(db, outcome.order, orderRef.id);
    } catch (error) {
      console.error('[nearbuy] paid-order notifications failed:', error);
    }
  }
  return outcome;
}

async function notifyPaidOrder(db, order, orderDocId) {
  const batch = db.batch();
  const created = nowIso();
  const orderLabel = order.id || orderDocId;

  const buyerPhone = normalizePhone(order.userPhone || order.phone);
  if (buyerPhone) {
    batch.set(db.collection('notifications').doc(), {
      userPhone: buyerPhone,
      title: 'Payment confirmed',
      message: `Your payment for order #${orderLabel} was received. The seller is preparing your order.`,
      type: 'order',
      read: false,
      createdAt: created
    });
  }

  const sellers = new Set((order.items || []).map((i) => i.sellerId).filter(Boolean).map(String));
  sellers.forEach((sellerId) => {
    batch.set(db.collection('notifications').doc(), {
      sellerId,
      title: 'New paid order',
      message: `Order #${orderLabel} has been paid. Please prepare it for delivery/pickup.`,
      type: 'order',
      read: false,
      createdAt: created
    });
  });

  await batch.commit();
}

// ------------------------------------------------------------------
// Seller auth (phone + 4-digit PIN) with brute-force lockout
// ------------------------------------------------------------------
const MAX_PIN_ATTEMPTS = 5;
const LOCK_MINUTES = 15;

async function findSeller(db, sellerId) {
  if (!sellerId) return null;
  const key = String(sellerId);
  const snap = await db.collection('sellers').where('sellerId', '==', key).limit(1).get();
  if (!snap.empty) return Object.assign({ firestoreId: snap.docs[0].id }, snap.docs[0].data());
  if (!key.includes('/')) {
    const byDoc = await db.collection('sellers').doc(key).get();
    if (byDoc.exists) return Object.assign({ firestoreId: byDoc.id }, byDoc.data());
  }
  if (/^\d+$/.test(key)) {
    const byNum = await db.collection('sellers').where('id', '==', Number(key)).limit(1).get();
    if (!byNum.empty) return Object.assign({ firestoreId: byNum.docs[0].id }, byNum.docs[0].data());
  }
  return null;
}

async function authenticateSeller(db, body) {
  const { sellerId, phone, pin } = body || {};
  const bad = (msg, code) => { const e = new Error(msg); e.statusCode = code || 401; return e; };

  if (!sellerId || !phone || !/^\d{4}$/.test(String(pin || ''))) {
    throw bad('Seller ID, phone number and 4-digit PIN are required.', 400);
  }

  const attemptsRef = db.collection('sellerAuthAttempts').doc(String(sellerId).replace(/\//g, '_'));
  const attemptsSnap = await attemptsRef.get();
  const attempts = attemptsSnap.exists ? attemptsSnap.data() : {};
  if (attempts.lockedUntil && new Date(attempts.lockedUntil) > new Date()) {
    throw bad('Too many incorrect PIN attempts. Try again in a few minutes.', 429);
  }

  const seller = await findSeller(db, sellerId);
  const phoneOk = seller && normalizePhone(seller.phone) === normalizePhone(phone);
  const pinOk = seller && seller.pinHash && safeEqual(seller.pinHash, sha256Hex(pin));

  if (!seller || !phoneOk || !pinOk) {
    const count = (attempts.count || 0) + 1;
    const record = { count, updatedAt: nowIso() };
    if (count >= MAX_PIN_ATTEMPTS) {
      record.lockedUntil = new Date(Date.now() + LOCK_MINUTES * 60000).toISOString();
      record.count = 0;
    }
    await attemptsRef.set(record, { merge: true });
    throw bad('Invalid seller credentials.', 401);
  }
  if (seller.status && seller.status !== 'active') throw bad('This seller account is not active.', 403);

  if (attemptsSnap.exists) await attemptsRef.delete().catch(() => {});
  return seller;
}

// ------------------------------------------------------------------
// Admin token (wallet admin endpoints)
// ------------------------------------------------------------------
function requireAdmin(event) {
  const expected = process.env.NEARBUY_WALLET_ADMIN_TOKEN;
  if (!expected || expected.length < 16) {
    const err = new Error('Wallet admin token is not configured on the server.');
    err.statusCode = 500;
    throw err;
  }
  const header = (event.headers && (event.headers.authorization || event.headers.Authorization)) || '';
  const token = header.replace(/^Bearer\s+/i, '').trim();
  if (!token || !safeEqual(token, expected)) {
    const err = new Error('Unauthorized.');
    err.statusCode = 401;
    throw err;
  }
}

/** All identifiers an order item's sellerId might use for this seller. */
function sellerIdentifiers(seller) {
  return [seller.sellerId, seller.id, seller.firestoreId]
    .filter((v) => v !== undefined && v !== null && String(v) !== '')
    .map(String);
}

module.exports = {
  getDb, json, ok, fail, methodNotAllowed, parseBody, rawBody, wrap,
  normalizePhone, nowIso, sha256Hex, safeEqual, siteBaseUrl,
  paystack, priceCart, findProduct, findOrderByReference, markOrderPaid,
  findSeller, authenticateSeller, requireAdmin, sellerIdentifiers,
  admin
};
