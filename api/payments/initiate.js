// api/payments/initiate.js
// POST /api/payments/initiate
// Body : { paymentId, method: 'momo'|'card', network? (momo), phoneNumber, email?, city?, zip?, country? }
//
// Démarre le paiement FeexPay pour un document payments/{paymentId} déjà créé par
// api/orders/create.js, api/subscriptions/create.js ou api/profile/[id].js (buy-extra-card).
// Le montant n'est JAMAIS repris du client : toujours lu depuis le document payments existant.

import { db } from '../../lib/firebaseAdmin.js';
import { limitOrReject } from '../../lib/rateLimit.js';
import { MOMO_NETWORKS, initiateMomo, initiateCard, isSuccessStatus, isFailureStatus } from '../../lib/feexpay.js';
import { finalizePayment } from '../../lib/paymentCompletion.js';

// Construit une description + identité (prénom/nom/email) à partir du document lié
// (order ou subscription), pour ne pas dépendre de ce que le client renvoie.
async function describePayment(pay) {
  if (pay.orderId) {
    const ord = await db.collection('orders').doc(pay.orderId).get();
    if (!ord.exists) throw new Error('Commande introuvable');
    const o = ord.data();
    if (o.orderContext === 'extra_team_card') {
      return {
        description: `LeadWase — ${o.quantity} carte employé supplémentaire(s)`.slice(0, 40),
        firstName: o.firstName || '', lastName: '', email: o.email || '',
      };
    }
    return {
      description: `Carte LeadWase — ${o.firstName || ''} ${o.lastName || ''}`.trim().slice(0, 40),
      firstName: o.firstName || '', lastName: o.lastName || '', email: o.email || '',
    };
  }
  if (pay.subscriptionId) {
    const sub = await db.collection('subscriptions').doc(pay.subscriptionId).get();
    if (!sub.exists) throw new Error('Abonnement introuvable');
    const s = sub.data();
    let firstName = '', lastName = '', email = '';
    const uid = s.uid || pay.uid;
    if (uid) {
      const prof = await db.collection('profiles').where('firebaseUid', '==', uid).limit(1).get();
      if (!prof.empty) {
        const p = prof.docs[0].data();
        firstName = p.firstName || ''; lastName = p.lastName || ''; email = p.email || '';
      }
    }
    const label = s.scope === 'team' ? 'Entreprise' : (s.plan || '').toUpperCase();
    return {
      description: `LeadWase ${label}`.trim().slice(0, 40),
      firstName, lastName, email,
    };
  }
  return { description: 'LeadWase', firstName: '', lastName: '', email: '' };
}

// Reporte la référence FeexPay sur le document order/subscription lié, pour que les pages
// admin (paiements.html, abonnements.html, commandes.html) l'affichent sans jointure.
async function denormalizeReference(pay, reference) {
  if (!reference) return;
  if (pay.orderId) await db.collection('orders').doc(pay.orderId).update({ feexpayReference: reference }).catch(() => {});
  if (pay.subscriptionId) await db.collection('subscriptions').doc(pay.subscriptionId).update({ feexpayReference: reference }).catch(() => {});
}

// Reflète un échec d'appel FeexPay sur le document lié, pour que les alertes admin
// (dashboard.html) le détectent comme au temps de l'ancienne passerelle.
async function propagateGatewayError(pay) {
  if (pay.orderId) await db.collection('orders').doc(pay.orderId).update({ status: 'gateway_error' }).catch(() => {});
  if (pay.subscriptionId) await db.collection('subscriptions').doc(pay.subscriptionId).update({ status: 'gateway_error' }).catch(() => {});
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).end();
  if (await limitOrReject(req, res, 'payment-initiate', 20, 3600)) return;

  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const paymentId = String(body.paymentId || '').trim();
    const method = String(body.method || '').trim();
    const phoneNumber = String(body.phoneNumber || '').trim();
    if (!paymentId || !['momo', 'card'].includes(method)) {
      return res.status(400).json({ success: false, error: 'Paramètres invalides' });
    }

    const payRef = db.collection('payments').doc(paymentId);
    const payDoc = await payRef.get();
    if (!payDoc.exists) return res.status(404).json({ success: false, error: 'Paiement introuvable' });
    const pay = payDoc.data();
    if (pay.status === 'success') return res.status(409).json({ success: false, error: 'Paiement déjà confirmé' });
    if (!pay.amount || pay.amount < 1) return res.status(400).json({ success: false, error: 'Montant invalide' });

    const { description, firstName, lastName, email } = await describePayment(pay);

    // ── Carte bancaire (page de checkout hébergée FeexPay) ─────────────────
    if (method === 'card') {
      if (!phoneNumber || !body.email) {
        return res.status(400).json({ success: false, error: 'Téléphone et email requis pour le paiement par carte' });
      }
      const result = await initiateCard({
        amount: pay.amount,
        firstName, lastName,
        email: String(body.email).trim(),
        phoneNumber,
        city: body.city, zip: body.zip, country: body.country,
        description,
        callbackInfo: paymentId,
      });
      if (!result.ok || !result.paymentUrl) {
        await payRef.update({ status: 'gateway_error', gatewayResponse: JSON.stringify(result.raw).slice(0, 500), updatedAt: new Date() });
        await propagateGatewayError(pay);
        return res.status(502).json({ success: false, error: result.message || 'La passerelle de paiement a refusé la demande.' });
      }
      await payRef.update({
        method: 'card',
        feexpayReference: result.reference,
        payUrl: result.paymentUrl,
        description, firstName, lastName, phoneNumber,
        updatedAt: new Date(),
      });
      await denormalizeReference(pay, result.reference);
      return res.json({ success: true, method: 'card', payUrl: result.paymentUrl });
    }

    // ── Mobile Money Bénin ───────────────────────────────────────────────
    const network = String(body.network || '').trim();
    const cfg = MOMO_NETWORKS[network];
    if (!cfg) return res.status(400).json({ success: false, error: 'Réseau mobile money invalide' });
    if (!phoneNumber) return res.status(400).json({ success: false, error: 'Numéro de téléphone requis' });
    if (pay.amount < cfg.minAmount) {
      return res.status(400).json({ success: false, error: `Montant minimum pour ${cfg.label} : ${cfg.minAmount} XOF` });
    }

    const result = await initiateMomo({
      network, phoneNumber, amount: pay.amount, firstName, lastName, description,
      callbackInfo: paymentId,
    });

    // On conserve tout ce qu'il faut pour une éventuelle étape 2 (OTP) ou un nouveau statut.
    await payRef.update({
      method: 'momo', network,
      feexpayReference: result.reference,
      requiresOtp: result.requiresOtp,
      phoneNumber, firstName, lastName, description,
      lastGatewayStatus: result.status,
      updatedAt: new Date(),
    });
    await denormalizeReference(pay, result.reference);

    if (!result.ok) {
      await payRef.update({ status: 'gateway_error' });
      await propagateGatewayError(pay);
      return res.status(502).json({ success: false, error: result.message || 'La passerelle de paiement a refusé la demande.' });
    }

    // Réseaux à étape unique (mtn, moov, celtiis) : si FeexPay renvoie déjà un statut final
    // (ex: solde insuffisant côté Moov), on finalise tout de suite — sans attendre le webhook,
    // qui reste notre source de vérité pour la confirmation normale de succès.
    if (!cfg.twoStep && (isSuccessStatus(result.status) || isFailureStatus(result.status))) {
      const freshDoc = await payRef.get();
      await finalizePayment(freshDoc, isSuccessStatus(result.status) ? 'success' : 'failed', result.reference);
    }

    return res.json({
      success: true,
      method: 'momo',
      network,
      requiresOtp: result.requiresOtp,
      status: result.status,
      reference: result.reference,
      message: result.message,
    });
  } catch (e) {
    console.error('[payments/initiate]', e);
    return res.status(500).json({ success: false, error: 'Erreur serveur' });
  }
}
