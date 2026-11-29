// api/webhook/payment.js
// Point d'entrée FeexPay UNIQUE, multiplexé par ?action= pour rester sous la limite de
// 12 fonctions serverless du plan Vercel Hobby (voir historique de ce fichier).
//
//   POST /api/webhook/payment                     → webhook FeexPay (transaction.successful/failed...)
//   POST /api/webhook/payment?action=initiate      → démarre un paiement (Mobile Money ou carte)
//   POST /api/webhook/payment?action=confirm-otp   → confirme le code OTP (Coris, B-MO)
//   GET  /api/webhook/payment?action=status        → poll du statut d'un paiement
//   POST /api/webhook/payment?action=cancel        → annule une demande B-MO en attente d'OTP
//
// Doc FeexPay : https://docs.feexpay.me (section Webhook — signature HMAC).
// Important : FeexPay n'envoie PAS de webhook pour B-MO (voir lib/feexpay.js,
// MOMO_NETWORKS.bmo.noWebhook) — pour B-MO, la finalisation se fait dans confirmOtp() ci-dessous.

import { db } from '../../lib/firebaseAdmin.js';
import { limitOrReject } from '../../lib/rateLimit.js';
import {
  verifyWebhookSignature, isSuccessStatus, isFailureStatus,
  MOMO_NETWORKS, initiateMomo, initiateCard,
  confirmCorisOtp, confirmBmoOtp, cancelBmo,
  isValidBeninPhone,
} from '../../lib/feexpay.js';
import { finalizePayment } from '../../lib/paymentCompletion.js';

// bodyParser Vercel désactivé : le webhook a besoin du corps BRUT exact pour la vérification
// HMAC (le moindre octet différent invalide la signature). Les autres actions relisent donc
// aussi leur JSON manuellement via readRawBody() ci-dessous, par cohérence.
export const config = { api: { bodyParser: false } };

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJsonBody(req) {
  const raw = await readRawBody(req);
  if (!raw.length) return {};
  try { return JSON.parse(raw.toString('utf8')); } catch { return {}; }
}

// ── Construit une description + identité (prénom/nom/email) à partir du document lié ──────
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
    return { description: `LeadWase ${label}`.trim().slice(0, 40), firstName, lastName, email };
  }
  return { description: 'LeadWase', firstName: '', lastName: '', email: '' };
}

async function denormalizeReference(pay, reference) {
  if (!reference) return;
  if (pay.orderId) await db.collection('orders').doc(pay.orderId).update({ feexpayReference: reference }).catch(() => {});
  if (pay.subscriptionId) await db.collection('subscriptions').doc(pay.subscriptionId).update({ feexpayReference: reference }).catch(() => {});
}

async function propagateGatewayError(pay) {
  if (pay.orderId) await db.collection('orders').doc(pay.orderId).update({ status: 'gateway_error' }).catch(() => {});
  if (pay.subscriptionId) await db.collection('subscriptions').doc(pay.subscriptionId).update({ status: 'gateway_error' }).catch(() => {});
}

// ── action=initiate ────────────────────────────────────────────────────────────────────
async function actionInitiate(req, res) {
  if (req.method !== 'POST') return res.status(405).end();
  if (await limitOrReject(req, res, 'payment-initiate', 20, 3600)) return;

  const body = await readJsonBody(req);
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

  if (method === 'card') {
    if (!phoneNumber || !body.email) {
      return res.status(400).json({ success: false, error: 'Téléphone et email requis pour le paiement par carte' });
    }
    if (!isValidBeninPhone(phoneNumber)) {
      return res.status(400).json({ success: false, error: 'Numéro invalide. Utilisez le format à 10 chiffres (ex : 0166000000).' });
    }
    const result = await initiateCard({
      amount: pay.amount, firstName, lastName,
      email: String(body.email).trim(), phoneNumber,
      city: body.city, zip: body.zip, country: body.country,
      description, callbackInfo: paymentId,
    });
    if (!result.ok || !result.paymentUrl) console.error('[payment/initiate:card] FeexPay a refusé la demande', JSON.stringify(result.raw));
    if (!result.ok || !result.paymentUrl) {
      await payRef.update({ status: 'gateway_error', gatewayResponse: JSON.stringify(result.raw).slice(0, 500), updatedAt: new Date() });
      await propagateGatewayError(pay);
      return res.status(502).json({ success: false, error: result.message || 'La passerelle de paiement a refusé la demande.' });
    }
    await payRef.update({
      method: 'card', feexpayReference: result.reference, payUrl: result.paymentUrl,
      description, firstName, lastName, phoneNumber, updatedAt: new Date(),
    });
    await denormalizeReference(pay, result.reference);
    return res.json({ success: true, method: 'card', payUrl: result.paymentUrl });
  }

  const network = String(body.network || '').trim();
  const cfg = MOMO_NETWORKS[network];
  if (!cfg) return res.status(400).json({ success: false, error: 'Réseau mobile money invalide' });
  if (!phoneNumber) return res.status(400).json({ success: false, error: 'Numéro de téléphone requis' });
  if (!isValidBeninPhone(phoneNumber)) {
    return res.status(400).json({ success: false, error: 'Numéro invalide. Utilisez le format à 10 chiffres (ex : 0166000000).' });
  }
  if (pay.amount < cfg.minAmount) {
    return res.status(400).json({ success: false, error: `Montant minimum pour ${cfg.label} : ${cfg.minAmount} XOF` });
  }

  const result = await initiateMomo({
    network, phoneNumber, amount: pay.amount, firstName, lastName, description,
    callbackInfo: paymentId,
  });
  if (!result.ok) console.error('[payment/initiate:momo] FeexPay a refusé la demande', network, JSON.stringify(result.raw));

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

  if (!cfg.twoStep && (isSuccessStatus(result.status) || isFailureStatus(result.status))) {
    const freshDoc = await payRef.get();
    await finalizePayment(freshDoc, isSuccessStatus(result.status) ? 'success' : 'failed', result.reference);
  }

  return res.json({
    success: true, method: 'momo', network,
    requiresOtp: result.requiresOtp, status: result.status,
    reference: result.reference, message: result.message,
  });
}

// ── action=confirm-otp ─────────────────────────────────────────────────────────────────
async function actionConfirmOtp(req, res) {
  if (req.method !== 'POST') return res.status(405).end();
  if (await limitOrReject(req, res, 'payment-confirm-otp', 10, 600)) return;

  const body = await readJsonBody(req);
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
      phoneNumber: pay.phoneNumber, amount: pay.amount,
      firstName: pay.firstName, lastName: pay.lastName, description: pay.description,
      callbackInfo: paymentId, otp,
    });
  } else {
    result = await confirmBmoOtp({ reference: pay.feexpayReference, otp });
  }

  await payRef.update({ lastGatewayStatus: result.status, updatedAt: new Date() });

  if (!result.ok) {
    return res.status(502).json({ success: false, error: result.message || 'Code invalide ou expiré' });
  }

  if (isSuccessStatus(result.status) || isFailureStatus(result.status)) {
    const freshDoc = await payRef.get();
    await finalizePayment(freshDoc, isSuccessStatus(result.status) ? 'success' : 'failed', result.reference);
    return res.json({ success: true, status: isSuccessStatus(result.status) ? 'success' : 'failed' });
  }

  return res.json({ success: true, status: 'pending' });
}

// ── action=status ──────────────────────────────────────────────────────────────────────
async function actionStatus(req, res) {
  if (req.method !== 'GET') return res.status(405).end();
  if (await limitOrReject(req, res, 'payment-status', 120, 600)) return;

  const paymentId = String(req.query?.paymentId || '').trim();
  if (!paymentId) return res.status(400).json({ success: false, error: 'paymentId requis' });

  const snap = await db.collection('payments').doc(paymentId).get();
  if (!snap.exists) return res.status(404).json({ success: false, error: 'Paiement introuvable' });
  const p = snap.data();
  res.json({
    success: true, status: p.status || 'pending',
    method: p.method || null, network: p.network || null,
    requiresOtp: !!p.requiresOtp,
  });
}

// ── action=cancel ──────────────────────────────────────────────────────────────────────
async function actionCancel(req, res) {
  if (req.method !== 'POST') return res.status(405).end();
  if (await limitOrReject(req, res, 'payment-cancel', 20, 600)) return;

  const body = await readJsonBody(req);
  const paymentId = String(body.paymentId || '').trim();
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
}

// ── Webhook FeexPay (aucune action= dans l'URL) ──────────────────────────────────────────
async function actionWebhook(req, res) {
  if (req.method !== 'POST') return res.status(405).end();

  const rawBody = await readRawBody(req);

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

  const rawStatus = body.status || '';
  const ok = isSuccessStatus(rawStatus);
  const ko = isFailureStatus(rawStatus);
  if (!ok && !ko) return res.json({ received: true, status: 'ignored' });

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
}

export default async function handler(req, res) {
  const action = req.query?.action;
  try {
    if (action === 'initiate') return await actionInitiate(req, res);
    if (action === 'confirm-otp') return await actionConfirmOtp(req, res);
    if (action === 'status') return await actionStatus(req, res);
    if (action === 'cancel') return await actionCancel(req, res);
    return await actionWebhook(req, res);
  } catch (e) {
    console.error(`❌ /api/webhook/payment (action=${action || 'webhook'}) error:`, e);
    if (!res.headersSent) res.status(500).json({ error: e.message });
  }
}
