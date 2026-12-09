'use strict';
const {
  getDb, ok, methodNotAllowed, parseBody, wrap,
  authenticateSeller, sellerIdentifiers
} = require('./_shared');

/** POST /api/wallet-summary — seller balance, pending earnings, bank, history. */
exports.handler = wrap(async (event) => {
  if (event.httpMethod !== 'POST') return methodNotAllowed('POST');
  const db = getDb();
  const seller = await authenticateSeller(db, parseBody(event));
  const key = String(seller.sellerId || seller.firestoreId);
  const ids = sellerIdentifiers(seller);

  const [walletSnap, bankSnap, txSnap, wdSnap, orderSnap] = await Promise.all([
    db.collection('vendorWallets').doc(key).get(),
    db.collection('vendorBankAccounts').doc(key).get(),
    db.collection('walletTransactions').where('sellerId', '==', key).get(),
    db.collection('withdrawalRequests').where('sellerId', '==', key).get(),
    db.collection('orders').where('sellerIds', 'array-contains-any', ids.slice(0, 10)).get()
  ]);

  // Pending = seller's product subtotal on PAID orders not yet Completed.
  const idSet = new Set(ids);
  let pendingEarnings = 0;
  orderSnap.forEach((d) => {
    const o = d.data();
    if (o.paymentStatus !== 'paid' || ['Completed', 'Rejected'].includes(o.status)) return;
    (o.items || []).forEach((i) => {
      if (idSet.has(String(i.sellerId))) pendingEarnings += Number(i.price || 0) * Number(i.qty || 1);
    });
  });

  const byNewest = (a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0);
  const transactions = txSnap.docs.map((d) => Object.assign({ id: d.id }, d.data())).sort(byNewest).slice(0, 50);
  const withdrawals = wdSnap.docs.map((d) => Object.assign({ id: d.id }, d.data())).sort(byNewest).slice(0, 20);

  return ok({
    availableBalance: walletSnap.exists ? Number(walletSnap.data().availableBalance || 0) : 0,
    pendingEarnings,
    bankAccount: bankSnap.exists ? bankSnap.data() : null,
    transactions,
    withdrawals
  });
});
