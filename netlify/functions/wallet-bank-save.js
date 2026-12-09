'use strict';
const {
  getDb, ok, fail, methodNotAllowed, parseBody, wrap,
  authenticateSeller, nowIso
} = require('./_shared');

/** POST /api/wallet-bank-save — verifies seller credentials, saves bank details. */
exports.handler = wrap(async (event) => {
  if (event.httpMethod !== 'POST') return methodNotAllowed('POST');
  const body = parseBody(event);
  const db = getDb();
  const seller = await authenticateSeller(db, body);
  const key = String(seller.sellerId || seller.firestoreId);

  const accountName = String(body.accountName || '').trim().slice(0, 120);
  const bankName = String(body.bankName || '').trim().slice(0, 120);
  const accountNumber = String(body.accountNumber || '').replace(/\s/g, '');

  if (!accountName || !bankName) return fail(400, 'Account name and bank name are required.');
  if (!/^\d{10}$/.test(accountNumber)) return fail(400, 'Account number must be 10 digits.');

  await db.collection('vendorBankAccounts').doc(key).set({
    sellerId: key,
    accountName,
    bankName,
    accountNumber,
    updatedAt: nowIso()
  });
  return ok({ saved: true });
});
