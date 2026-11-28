// lib/feexpay.js
// Client FeexPay — remplace l'ancienne passerelle externe (paymentgateway.lfdweb.com).
// Documentation : https://docs.feexpay.me
//
// Variables d'environnement requises :
//   FEEXPAY_API_KEY       — clé API (Bearer), format fp_...
//   FEEXPAY_SHOP_ID       — identifiant de boutique FeexPay
//   FEEXPAY_WEBHOOK_SECRET — secret HMAC du webhook (format fxp_whsec_...), recommandé en production
//
// Toutes les transactions LeadWase sont en XOF, boutique basée au Bénin (BJ).

import crypto from 'crypto';

const BASE = 'https://api-v2.feexpay.me/api/transactions/public';

function apiKey() {
  const k = process.env.FEEXPAY_API_KEY;
  if (!k) throw new Error('FEEXPAY_API_KEY manquant');
  return k;
}
function shopId() {
  const s = process.env.FEEXPAY_SHOP_ID;
  if (!s) throw new Error('FEEXPAY_SHOP_ID manquant');
  return s;
}

async function post(path, body) {
  const res = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey()}`,
    },
    body: JSON.stringify(body),
  });
  const raw = await res.text();
  let data;
  try { data = JSON.parse(raw); } catch { data = { raw }; }
  return { ok: res.ok, status: res.status, data };
}

async function get(path) {
  const res = await fetch(`${BASE}${path}`, {
    headers: { Authorization: `Bearer ${apiKey()}` },
  });
  const raw = await res.text();
  let data;
  try { data = JSON.parse(raw); } catch { data = { raw }; }
  return { ok: res.ok, status: res.status, data };
}

// ── Réseaux Mobile Money Bénin pris en charge ──────────────────────────────
// endpoint : segment d'URL FeexPay. twoStep : le réseau nécessite un OTP.
// phoneFormat : 'intl' = 229 + 10 chiffres locaux (ex: 2290166000000)
//               'local' = numéro local tel quel, 0 initial conservé (ex: 0167399785) — spécifique B-MO
export const MOMO_NETWORKS = {
  mtn:     { label: 'MTN Mobile Money',    endpoint: 'mtn',        twoStep: false, phoneFormat: 'intl', minAmount: 100 },
  moov:    { label: 'Moov Money',          endpoint: 'moov',       twoStep: false, phoneFormat: 'intl', minAmount: 100 },
  celtiis: { label: 'Celtiis Cash',        endpoint: 'celtiis_bj', twoStep: false, phoneFormat: 'intl', minAmount: 100 },
  coris:   { label: 'Coris Money',         endpoint: 'coris',      twoStep: true,  phoneFormat: 'intl', minAmount: 100 },
  bmo:     { label: 'B-MO',                endpoint: 'bmo',        twoStep: true,  phoneFormat: 'local', minAmount: 200, noWebhook: true },
};

// Met un numéro béninois saisi par le client (avec ou sans 229/+229, avec ou sans 0 initial)
// au format attendu par le réseau choisi.
export function formatBeninPhone(rawPhone, phoneFormat) {
  const digits = String(rawPhone || '').replace(/\D/g, '');
  // digits locaux à 10 chiffres, avec le 0 initial (ex: 0166000000)
  let local10 = digits;
  if (local10.startsWith('229') && local10.length > 10) local10 = local10.slice(3);
  if (!local10.startsWith('0')) local10 = '0' + local10;
  local10 = local10.slice(0, 10);

  if (phoneFormat === 'local') return local10;           // B-MO : garder le 0, pas de 229
  return `229${local10.slice(1)}`;                        // standard : 229 + 9 chiffres (sans le 0)
}

// ── Mobile Money : étape 1 (et unique pour mtn/moov/celtiis) ──────────────
export async function initiateMomo({ network, phoneNumber, amount, firstName, lastName, description, callbackInfo }) {
  const cfg = MOMO_NETWORKS[network];
  if (!cfg) throw new Error(`Réseau mobile money inconnu: ${network}`);
  const phone = formatBeninPhone(phoneNumber, cfg.phoneFormat);

  const body = {
    shop: shopId(),
    amount,
    phoneNumber: phone,
    first_name: firstName || 'LeadWase',
    last_name: lastName || 'Client',
    description: (description || '').slice(0, 40),
    callback_info: callbackInfo,
  };
  if (cfg.endpoint === 'coris') body.otp = ''; // déclenche l'envoi du code

  const { ok, status, data } = await post(`/requesttopay/${cfg.endpoint}`, body);
  return {
    ok,
    httpStatus: status,
    network,
    reference: data?.reference || null,
    status: (data?.status || '').toUpperCase() || (ok ? 'PENDING' : 'FAILED'),
    requiresOtp: cfg.twoStep,
    message: data?.message || data?.responsemsg || null,
    raw: data,
  };
}

// ── Coris : étape 2 — renvoyer la MÊME requête avec le champ otp rempli ───
export async function confirmCorisOtp({ phoneNumber, amount, firstName, lastName, description, callbackInfo, otp }) {
  const phone = formatBeninPhone(phoneNumber, MOMO_NETWORKS.coris.phoneFormat);
  const { ok, status, data } = await post('/requesttopay/coris', {
    shop: shopId(),
    amount,
    phoneNumber: phone,
    first_name: firstName || 'LeadWase',
    last_name: lastName || 'Client',
    description: (description || '').slice(0, 40),
    callback_info: callbackInfo,
    otp,
  });
  return {
    ok,
    httpStatus: status,
    reference: data?.reference || null,
    status: (data?.status || '').toUpperCase() || (ok ? 'PENDING' : 'FAILED'),
    message: data?.message || null,
    raw: data,
  };
}

// ── B-MO : étape 2 — confirmer avec reference + otp ───────────────────────
export async function confirmBmoOtp({ reference, otp }) {
  const { ok, status, data } = await post('/requesttopay/bmo/confirm', { reference, otp });
  return {
    ok,
    httpStatus: status,
    reference: data?.reference || reference,
    status: (data?.status || '').toUpperCase() || (ok ? 'PENDING' : 'FAILED'),
    message: data?.message || null,
    raw: data,
  };
}

// ── B-MO : annulation si le client abandonne avant de confirmer l'OTP ────
export async function cancelBmo({ reference }) {
  const { ok, data } = await post('/requesttopay/bmo/cancel', { reference });
  return { ok, raw: data };
}

// ── Carte bancaire : page de checkout hébergée FeexPay ────────────────────
// Nécessite un dossier KYB carte validé sur le compte FeexPay (https://app-v2.feexpay.me/card-kyb).
export async function initiateCard({ amount, firstName, lastName, email, phoneNumber, city, zip, country, description, callbackInfo }) {
  const { ok, status, data } = await post('/requesttopay/init', {
    shop: shopId(),
    amount: String(amount),
    currency: 'XOF',
    first_name: firstName || 'LeadWase',
    last_name: lastName || 'Client',
    email,
    phoneNumber: formatBeninPhone(phoneNumber, 'intl'),
    city: city || 'Cotonou',
    zip: zip || '00229',
    country: country || 'BJ',
    description: (description || '').slice(0, 100),
    callback_info: callbackInfo,
  });
  return {
    ok,
    httpStatus: status,
    reference: data?.reference || null,
    paymentUrl: data?.payment_url || null,
    expiresAt: data?.expires_at || null,
    message: data?.message || null,
    raw: data,
  };
}

// ── Statut d'une transaction (vérification active, indépendante du webhook) ──
export async function getStatus(reference) {
  const { ok, status, data } = await get(`/single/status/${encodeURIComponent(reference)}`);
  return { ok, httpStatus: status, status: (data?.status || '').toUpperCase(), raw: data };
}

// ── Vérification de la signature HMAC d'un webhook FeexPay ───────────────
// corps_brut doit être la chaîne/Buffer EXACTE reçue, avant tout re-sérialisation JSON.
export function verifyWebhookSignature({ rawBody, timestamp, deliveryId, signatureHeader, secret, toleranceSeconds = 300 }) {
  if (!secret) return { valid: false, reason: 'no_secret' };
  if (!timestamp || !deliveryId || !signatureHeader) return { valid: false, reason: 'missing_headers' };

  const age = Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp));
  if (!Number.isFinite(age) || age > toleranceSeconds) return { valid: false, reason: 'stale_timestamp' };

  const expected = crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.${deliveryId}.`)
    .update(rawBody)
    .digest('hex');

  const matches = signatureHeader.split(',').some((part) => {
    const [version, value] = part.trim().split('=');
    if (version !== 'v1' || !value || value.length !== expected.length) return false;
    try {
      return crypto.timingSafeEqual(Buffer.from(value), Buffer.from(expected));
    } catch {
      return false;
    }
  });

  return matches ? { valid: true } : { valid: false, reason: 'mismatch' };
}

// Interprète le champ "status" renvoyé par FeexPay (requête ou webhook).
export function isSuccessStatus(status) {
  return ['successful', 'success'].includes(String(status || '').toLowerCase());
}
export function isFailureStatus(status) {
  return ['failed', 'failure', 'cancelled', 'rejected'].includes(String(status || '').toLowerCase());
}
