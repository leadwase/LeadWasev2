// api/webhook/payment.js
// Reçoit les webhooks FeexPay (transaction.successful / transaction.failed, etc.).
// Doc : https://docs.feexpay.me (section Webhook — signature HMAC).
//
// Important : FeexPay n'envoie PAS de webhook pour B-MO (voir lib/feexpay.js, MOMO_NETWORKS.bmo.noWebhook).
// Pour B-MO, la finalisation se fait directement dans api/payments/confirm-otp.js.

import { verifyWebhookSignature, isSuccessStatus, isFailureStatus } from '../../lib/feexpay.js';
import { db, finalizePayment } from '../../lib/paymentCompletion.js';

// On désactive le bodyParser de Vercel : la vérification HMAC exige le corps BRUT exact,
// pas une version re-sérialisée par JSON.stringify (le moindre écart invalide la signature).
export const config = { api: { bodyParser: false } };

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).end();

  let rawBody;
  try {
    rawBody = await readRawBody(req);
  } catch (e) {
    console.error('❌ Webhook: lecture du corps échouée', e);
    return res.status(400).json({ error: 'Corps de requête illisible' });
  }

  // ── Vérification de signature HMAC ─────────────────────────────────────
  // Obligatoire dès que FEEXPAY_WEBHOOK_SECRET est configuré (recommandé en production).
  const secret = process.env.FEEXPAY_WEBHOOK_SECRET;
  if (secret) {
    const { valid, reason } = verifyWebhookSignature({
      rawBody,
      timestamp: req.headers['x-feexpay-timestamp'],
      deliveryId: req.headers['x-feexpay-delivery-id'],
      signatureHeader: req.headers['x-feexpay-signature'],
      secret,
    });
    if (!valid) {
      console.error('❌ Webhook FeexPay: signature invalide', reason);
      return res.status(401).json({ error: 'Signature invalide' });
    }
  } else {
    console.warn('⚠️ FEEXPAY_WEBHOOK_SECRET non configuré — signature non vérifiée. À activer avant mise en production.');
  }

  // ── Déduplication (nouvelles tentatives FeexPay réutilisent le même delivery-id) ──
  const deliveryId = req.headers['x-feexpay-delivery-id'];
  if (deliveryId) {
    const dedupeRef = db.collection('webhookDeliveries').doc(deliveryId);
    const dedupeDoc = await dedupeRef.get();
    if (dedupeDoc.exists) return res.status(200).json({ received: true, status: 'duplicate' });
    await dedupeRef.set({ receivedAt: new Date() });
  }

  let body;
  try {
    body = JSON.parse(rawBody.toString('utf8') || '{}');
  } catch {
    return res.status(400).json({ error: 'JSON invalide' });
  }

  try {
    // Format FeexPay (webhook) : { reference, status, amount, callback_info, ... }
    const rawStatus = body.status || '';
    const ok = isSuccessStatus(rawStatus);
    const ko = isFailureStatus(rawStatus);
    if (!ok && !ko) return res.json({ received: true, status: 'ignored' });

    // ── Retrouver le document payment ───────────────────────────────────
    // 1. callback_info = l'id du document payments/{id} fourni à l'initiation (chemin normal)
    // 2. reference = feexpayReference stocké à l'initiation (filet de sécurité)
    // 3. montant + plus ancien paiement "pending" (dernier recours, hérité de l'ancienne passerelle)
    let payDoc = null;
    const txId = body.callback_info;
    if (txId) {
      const d = await db.collection('payments').doc(txId).get();
      if (d.exists) payDoc = d;
    }
    if (!payDoc && body.reference) {
      const s = await db.collection('payments').where('feexpayReference', '==', body.reference).limit(1).get();
      if (!s.empty) payDoc = s.docs[0];
    }
    if (!payDoc && body.amount) {
      const s = await db.collection('payments')
        .where('status', '==', 'pending')
        .where('amount', '==', body.amount)
        .orderBy('createdAt', 'desc').limit(1).get();
      if (!s.empty) payDoc = s.docs[0];
    }
    if (!payDoc) return res.json({ received: true });

    const status = ok ? 'success' : 'failed';
    const result = await finalizePayment(payDoc, status, body.reference);

    res.json({ received: true, status, ...result });
  } catch (e) {
    console.error('❌ Webhook error:', e);
    res.status(500).json({ error: e.message });
  }
}
