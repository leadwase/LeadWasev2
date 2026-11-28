// api/payments/cancel.js
// POST /api/payments/cancel   { paymentId }
// Utilisé uniquement pour B-MO : si le client abandonne avant de confirmer l'OTP, le code
// expire après 1 minute sans possibilité de renvoi — mieux vaut annuler proprement côté
// FeexPay puis laisser le client relancer une nouvelle tentative depuis le début.

import { db } from '../../lib/firebaseAdmin.js';
import { limitOrReject } from '../../lib/rateLimit.js';
import { cancelBmo } from '../../lib/feexpay.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).end();
  if (await limitOrReject(req, res, 'payment-cancel', 20, 600)) return;

  try {
    const paymentId = String((req.body || {}).paymentId || '').trim();
    if (!paymentId) return res.status(400).json({ success: false, error: 'paymentId requis' });

    const payRef = db.collection('payments').doc(paymentId);
    const payDoc = await payRef.get();
    if (!payDoc.exists) return res.status(404).json({ success: false, error: 'Paiement introuvable' });
    const pay = payDoc.data();

    if (pay.network === 'bmo' && pay.feexpayReference && pay.status === 'pending') {
      await cancelBmo({ reference: pay.feexpayReference }).catch(() => {});
    }
    await payRef.update({ status: 'cancelled_by_user', updatedAt: new Date() });
    res.json({ success: true });
  } catch (e) {
    console.error('[payments/cancel]', e);
    res.status(500).json({ success: false, error: 'Erreur serveur' });
  }
}
