'use strict';
const {
  getDb, ok, fail, methodNotAllowed, parseBody, wrap,
  authenticateSeller, nowIso
} = require('./_shared');

const MIN_WITHDRAWAL = 1000;

/**
 * POST /api/wallet-withdrawal-request
 * Atomically checks the balance, reserves the amount and queues a request
 * for manual review. Funds can never be reserved twice.
 */
exports.handler = wrap(async (event) => {
  if (event.httpMethod !== 'POST') return methodNotAllowed('POST');
  const body = parseBody(event);
  const db = getDb();
  const seller = await authenticateSeller(db, body);
  const key = String(seller.sellerId || seller.firestoreId);

  const amount = Number(body.amount);
  if (!Number.isInteger(amount) || amount < MIN_WITHDRAWAL) {
    return fail(400, `Enter a whole-naira amount of at least ₦${MIN_WITHDRAWAL.toLocaleString()}.`);
  }

  const bankSnap = await db.collection('vendorBankAccounts').doc(key).get();
  if (!bankSnap.exists) return fail(400, 'Please save your bank details before requesting a withdrawal.');
  const bank = bankSnap.data();

  const walletRef = db.collection('vendorWallets').doc(key);
  const requestRef = db.collection('withdrawalRequests').doc();
  const ledgerRef = db.collection('walletTransactions').doc();

  await db.runTransaction(async (t) => {
    const walletSnap = await t.get(walletRef);
    const available = walletSnap.exists ? Number(walletSnap.data().availableBalance || 0) : 0;
    if (available < amount) {
      const err = new Error(`Insufficient available balance. You have ₦${available.toLocaleString()}.`);
      err.statusCode = 400;
      throw err;
    }
    const createdAt = nowIso();
    t.set(walletRef, { sellerId: key, availableBalance: available - amount, updatedAt: createdAt }, { merge: true });
    t.set(requestRef, {
      sellerId: key,
      sellerName: seller.business || seller.name || '',
      sellerPhone: seller.phone || '',
      amount,
      bankAccount: {
        accountName: bank.accountName,
        bankName: bank.bankName,
        accountNumber: bank.accountNumber
      },
      status: 'pending_review',
      createdAt
    });
    t.set(ledgerRef, {
      sellerId: key,
      type: 'withdrawal_reserve',
      direction: 'debit',
      amount,
      status: 'reserved',
      requestId: requestRef.id,
      description: 'Withdrawal requested',
      createdAt
    });
  });

  return ok({ requestId: requestRef.id, amount });
});
