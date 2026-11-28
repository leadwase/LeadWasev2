// api/payments/status.js
// GET /api/payments/status?paymentId=...
// Permet au front d'attendre la confirmation Mobile Money (MTN/Moov/Celtiis/Coris) pendant
// que le client valide sur son téléphone, en attendant le webhook FeexPay qui fait foi.

import { db } from '../../lib/firebaseAdmin.js';
import { limitOrReject } from '../../lib/rateLimit.js';

export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).end();
  if (await limitOrReject(req, res, 'payment-status', 120, 600)) return;

  const paymentId = String(req.query?.paymentId || '').trim();
  if (!paymentId) return res.status(400).json({ success: false, error: 'paymentId requis' });

  try {
    const snap = await db.collection('payments').doc(paymentId).get();
    if (!snap.exists) return res.status(404).json({ success: false, error: 'Paiement introuvable' });
    const p = snap.data();
    res.json({
      success: true,
      status: p.status || 'pending',
      method: p.method || null,
      network: p.network || null,
      requiresOtp: !!p.requiresOtp,
    });
  } catch (e) {
    console.error('[payments/status]', e);
    res.status(500).json({ success: false, error: 'Erreur serveur' });
  }
}
