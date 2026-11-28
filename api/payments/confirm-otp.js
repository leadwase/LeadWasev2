// api/payments/confirm-otp.js
// POST /api/payments/confirm-otp   { paymentId, otp }
//
// Étape 2 pour les réseaux à OTP (Coris, B-MO). Important : FeexPay n'envoie AUCUN webhook
// pour B-MO — la réponse de cet endpoint est donc la seule source de vérité pour ce réseau,
// et finalise directement le paiement (voir lib/paymentCompletion.js). Pour Coris, la
// finalisation se fait ici UNIQUEMENT si FeexPay renvoie déjà un statut final ; sinon le
// webhook (ou le polling de /api/payments/status) prendra le relais.

import { db } from '../../lib/firebaseAdmin.js';
import { limitOrReject } from '../../lib/rateLimit.js';
import { confirmCorisOtp, confirmBmoOtp, isSuccessStatus, isFailureStatus } from '../../lib/feexpay.js';
import { finalizePayment } from '../../lib/paymentCompletion.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).end();
  if (await limitOrReject(req, res, 'payment-confirm-otp', 10, 600)) return;

  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const paymentId = String(body.paymentId || '').trim();
    const otp = String(body.otp || '').trim();
    if (!paymentId || !otp) return res.status(400).json({ success: false, error: 'Paramètres invalides' });

    const payRef = db.collection('payments').doc(paymentId);
    const payDoc = await payRef.get();
    if (!payDoc.exists) return res.status(404).json({ success: false, error: 'Paiement introuvable' });
    const pay = payDoc.data();

    if (pay.status === 'success') return res.json({ success: true, status: 'success', alreadyProcessed: true });
    if (!pay.requiresOtp || !['coris', 'bmo'].includes(pay.network)) {
      return res.status(400).json({ success: false, error: 'Ce paiement ne nécessite pas de code OTP' });
    }

    let result;
    if (pay.network === 'coris') {
      result = await confirmCorisOtp({
        phoneNumber: pay.phoneNumber,
        amount: pay.amount,
        firstName: pay.firstName,
        lastName: pay.lastName,
        description: pay.description,
        callbackInfo: paymentId,
        otp,
      });
    } else {
      result = await confirmBmoOtp({ reference: pay.feexpayReference, otp });
    }

    await payRef.update({ lastGatewayStatus: result.status, updatedAt: new Date() });

    if (!result.ok) {
      return res.status(502).json({ success: false, error: result.message || 'Code invalide ou expiré' });
    }

    // B-MO : aucune autre confirmation n'arrivera jamais (pas de webhook) → on finalise ici.
    // Coris : si FeexPay renvoie déjà un statut final, pas besoin d'attendre le webhook.
    if (isSuccessStatus(result.status) || isFailureStatus(result.status)) {
      const freshDoc = await payRef.get();
      await finalizePayment(freshDoc, isSuccessStatus(result.status) ? 'success' : 'failed', result.reference);
      return res.json({ success: true, status: isSuccessStatus(result.status) ? 'success' : 'failed' });
    }

    // Coris encore PENDING : le client doit continuer à vérifier via /api/payments/status.
    return res.json({ success: true, status: 'pending' });
  } catch (e) {
    console.error('[payments/confirm-otp]', e);
    return res.status(500).json({ success: false, error: 'Erreur serveur' });
  }
}
