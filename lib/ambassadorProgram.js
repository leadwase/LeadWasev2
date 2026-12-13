import { getApps, initializeApp, cert } from 'firebase-admin/app';
import { FieldValue, Timestamp, getFirestore } from 'firebase-admin/firestore';
import crypto from 'crypto';

if (!getApps().length) {
  initializeApp({ credential: cert({
    projectId: process.env.FIREBASE_PROJECT_ID,
    clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
    privateKey: process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, '\n'),
  }) });
}

const db = getFirestore();
const DAY = 24 * 60 * 60 * 1000;
const REFERRAL_DELAY_DAYS = 14;

function dateValue(value) {
  if (!value) return null;
  if (value.toDate) return value.toDate();
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function eligibleAt(ambassador) {
  const acceptedAt = dateValue(ambassador.contractAcceptedAt);
  return acceptedAt ? new Date(acceptedAt.getTime() + 7 * DAY) : null;
}

export async function findAmbassadorByCode(code) {
  const normalized = String(code || '').trim().toUpperCase();
  if (!/^[A-F0-9]{10}$/.test(normalized)) return null;
  const snap = await db.collection('ambassadors').where('referralCode', '==', normalized).limit(1).get();
  return snap.empty ? null : snap.docs[0];
}

export async function attributeReferral({ uid, code, email, phone, browserId, profileId }) {
  if (!uid || !code || !profileId) return null;
  const newProfile = await db.collection('profiles').doc(profileId).get();
  if (!newProfile.exists || newProfile.data().firebaseUid !== uid) return null;
  const ambassadorDoc = await findAmbassadorByCode(code);
  if (!ambassadorDoc || ambassadorDoc.id === uid) return null;
  const ambassador = ambassadorDoc.data();
  const activeAt = eligibleAt(ambassador);
  if (!activeAt || activeAt > new Date() || ambassador.status !== 'active') return null;

  const ownerEmail = String(ambassador.email || '').trim().toLowerCase();
  const referredEmail = String(email || '').trim().toLowerCase();
  const ownerPhone = String(ambassador.phone || '').replace(/\D/g, '');
  const referredPhone = String(phone || '').replace(/\D/g, '');
  const browserHash = browserId ? crypto.createHash('sha256').update(String(browserId)).digest('hex') : '';
  const [sameEmail, samePhone] = await Promise.all([
    referredEmail ? db.collection('profiles').where('email', '==', referredEmail).limit(10).get() : Promise.resolve(null),
    referredPhone ? db.collection('profiles').where('phone', '==', phone).limit(10).get() : Promise.resolve(null),
  ]);
  const preexistingProfile = [sameEmail, samePhone].some(snap =>
    snap?.docs.some(doc => doc.id !== profileId));
  if ((ownerEmail && referredEmail && ownerEmail === referredEmail) ||
      (ownerPhone && referredPhone && ownerPhone === referredPhone) ||
      (browserHash && ambassador.browserIdHash && browserHash === ambassador.browserIdHash) ||
      preexistingProfile) return null;

  const attributionRef = db.collection('referralAttributions').doc(uid);
  const result = await db.runTransaction(async (tx) => {
    const attribution = await tx.get(attributionRef);
    if (attribution.exists) return attribution.data();
    const currentAmbassador = await tx.get(ambassadorDoc.ref);
    if (!currentAmbassador.exists || currentAmbassador.data().status !== 'active') return null;
    tx.create(attributionRef, {
      ambassadorUid: ambassadorDoc.id,
      referralCode: ambassador.referralCode,
      referredUid: uid,
      createdAt: FieldValue.serverTimestamp(),
      signupRewardIssued: false,
    });
    tx.update(ambassadorDoc.ref, { registrations: FieldValue.increment(1), updatedAt: FieldValue.serverTimestamp() });
    return { ambassadorUid: ambassadorDoc.id, referralCode: ambassador.referralCode };
  });
  return result?.ambassadorUid === ambassadorDoc.id ? result : null;
}

export async function recordPaidSubscription({ uid, subscriptionId, amount, durationMonths }) {
  if (!uid || !subscriptionId) return { recorded: false };
  const attributionRef = db.collection('referralAttributions').doc(uid);
  const attributionSnap = await attributionRef.get();
  if (!attributionSnap.exists) return { recorded: false };

  const attribution = attributionSnap.data();
  const ambassadorRef = db.collection('ambassadors').doc(attribution.ambassadorUid);
  const subscriptionRef = db.collection('subscriptions').doc(subscriptionId);
  const months = Math.min(12, Math.max(1, Number.parseInt(durationMonths, 10) || 1));
  const total = Math.max(0, Math.floor(Number(amount) || 0));
  if (!total) return { recorded: false };

  const baseRef = db.collection('ambassadorCommissions');
  const signupRef = baseRef.doc(`signup_${uid}`);
  const monthlyRefs = Array.from({ length: months }, (_, i) =>
    baseRef.doc(`subscription_${subscriptionId}_${i + 1}`));
  const subscriptionSnap = await subscriptionRef.get();
  const subscriptionData = subscriptionSnap.exists ? subscriptionSnap.data() : {};
  const createdAt = dateValue(subscriptionData.paidAt || subscriptionData.startDate) || new Date();
  const results = await db.runTransaction(async (tx) => {
    const [currentAttribution, ambassadorDoc, currentSubscription, signupDoc, ...monthlyDocs] = await Promise.all([
      tx.get(attributionRef), tx.get(ambassadorRef), tx.get(subscriptionRef), tx.get(signupRef), ...monthlyRefs.map(ref => tx.get(ref)),
    ]);
    if (!currentAttribution.exists || !ambassadorDoc.exists || ambassadorDoc.data().status !== 'active' ||
        !currentSubscription.exists || currentSubscription.data().ambassadorRewardsSyncedAt) {
      return { recorded: false };
    }

    const ambassador = ambassadorDoc.data();
    const isClient = ambassador.ambassadorType === 'client';
    const created = [];
    if (!currentAttribution.data().signupRewardIssued && !signupDoc.exists) {
      const signupAmount = isClient ? 1000 : 500;
      tx.create(signupRef, {
        ownerUid: attribution.ambassadorUid, referredUid: uid, subscriptionId,
        type: 'referral_signup', amount: signupAmount, status: 'pending',
        createdAt: Timestamp.fromDate(createdAt),
        availableAt: Timestamp.fromDate(new Date(createdAt.getTime() + REFERRAL_DELAY_DAYS * DAY)),
      });
      tx.update(attributionRef, { signupRewardIssued: true, convertedAt: Timestamp.fromDate(createdAt) });
      tx.update(ambassadorRef, { conversions: FieldValue.increment(1), updatedAt: Timestamp.fromDate(createdAt) });
      created.push(signupAmount);
    }

    const rate = isClient ? 0.10 : 0.05;
    const monthlyAmount = Math.floor(total / months * rate);
    for (let i = 0; i < monthlyRefs.length; i++) {
      if (monthlyDocs[i].exists || monthlyAmount < 1) continue;
      const periodStart = new Date(createdAt);
      periodStart.setMonth(periodStart.getMonth() + i);
      const availableAt = new Date(periodStart.getTime() + REFERRAL_DELAY_DAYS * DAY);
      tx.create(monthlyRefs[i], {
        ownerUid: attribution.ambassadorUid, referredUid: uid, subscriptionId,
        type: 'recurring_commission', period: i + 1, amount: monthlyAmount, status: 'pending',
        createdAt: Timestamp.fromDate(createdAt),
        availableAt: Timestamp.fromDate(availableAt),
      });
      created.push(monthlyAmount);
    }
    tx.update(subscriptionRef, { ambassadorRewardsSyncedAt: Timestamp.fromDate(new Date()) });
    return { recorded: created.length > 0, commissions: created.length };
  });
  return results;
}

export async function syncPaidSubscriptionRewards() {
  const snap = await db.collection('subscriptions').where('status', '==', 'active').limit(300).get();
  let processed = 0, errors = 0;
  for (const subscription of snap.docs) {
    const data = subscription.data();
    if (data.ambassadorRewardsSyncedAt || !data.uid) continue;
    try {
      const attribution = await db.collection('referralAttributions').doc(data.uid).get();
      if (!attribution.exists) continue;
      const result = await recordPaidSubscription({
        uid: data.uid,
        subscriptionId: subscription.id,
        amount: data.amount,
        durationMonths: data.durationMonths,
      });
      if (result.recorded) processed++;
    } catch (e) {
      errors++;
      console.error('[ambassador-rewards] subscription', subscription.id, e.message);
    }
  }
  return { scanned: snap.size, processed, errors };
}

export async function syncPaidOrderReferrals() {
  const snap = await db.collection('orders').where('status', '==', 'paid').limit(300).get();
  let processed = 0, errors = 0;
  for (const order of snap.docs) {
    const data = order.data();
    if (data.referralAttributionCheckedAt || !/^[A-F0-9]{10}$/.test(String(data.referralCode || '')) || !data.leadwaseId) continue;
    try {
      const profile = await db.collection('profiles').doc(data.leadwaseId).get();
      const uid = profile.exists ? profile.data().firebaseUid : '';
      if (!uid) continue;
      const result = await attributeReferral({
        uid, code: data.referralCode, email: data.email, phone: data.phone,
        browserId: data.referralBrowserId, profileId: data.leadwaseId,
      });
      await order.ref.update({
        referralAttributionCheckedAt: new Date(),
        referralAttributionStatus: result ? 'attributed' : 'not_eligible',
      });
      processed++;
    } catch (e) {
      errors++;
      console.error('[ambassador-referrals] order', order.id, e.message);
    }
  }
  return { scanned: snap.size, processed, errors };
}

export async function releaseDueCommissions() {
  const now = new Date();
  const snap = await db.collection('ambassadorCommissions')
    .where('status', '==', 'pending')
    .where('availableAt', '<=', Timestamp.fromDate(now))
    .limit(300)
    .get();
  let released = 0, voided = 0;
  for (const commission of snap.docs) {
    await db.runTransaction(async (tx) => {
      const fresh = await tx.get(commission.ref);
      if (!fresh.exists || fresh.data().status !== 'pending') return;
      const data = fresh.data();
      if (data.type === 'recurring_commission') {
        const subscriptionRef = db.collection('subscriptions').doc(data.subscriptionId);
        const sub = await tx.get(subscriptionRef);
        const expiry = sub.exists ? dateValue(sub.data().expiryDate) : null;
        if (!sub.exists || sub.data().status !== 'active' || !expiry || expiry < dateValue(data.availableAt)) {
          tx.update(commission.ref, { status: 'void', voidedAt: Timestamp.fromDate(now), reason: 'Abonnement inactif' });
          voided++;
          return;
        }
      }
      tx.update(commission.ref, { status: 'available', releasedAt: Timestamp.fromDate(now) });
      released++;
    });
  }
  return { scanned: snap.size, released, voided };
}

export async function createReferralCode() {
  for (let attempt = 0; attempt < 8; attempt++) {
    const code = crypto.randomBytes(5).toString('hex').toUpperCase();
    const existing = await db.collection('ambassadors').where('referralCode', '==', code).limit(1).get();
    if (existing.empty) return code;
  }
  throw new Error('Impossible de générer un code de parrainage unique');
}

export { db };
