// api/admin/payments.js — GET /api/admin/payments (liste)
//                          GET /api/admin/payments?action=stats (agrégats globaux)
// Regroupées dans un seul fichier pour rester sous la limite de 12 fonctions
// serverless du plan Vercel Hobby (stats est un simple agrégat, peu coûteux).
import { handleDelete } from '../../lib/adminDelete.js';
import { db, verifyAdmin, setCors } from '../../lib/firebaseAdmin.js';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';

async function listPayments(req, res) {
  const snap = await db.collection('payments').orderBy('createdAt', 'desc').limit(200).get();
  const payments = snap.docs.map(d => ({ id: d.id, ...d.data() }));
  res.json({ success: true, payments });
}

async function stats(req, res) {
  const now   = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), 1);

  const [ordersSnap, subsSnap, profilesSnap, paymentsSnap] = await Promise.all([
    db.collection('orders').orderBy('createdAt', 'desc').limit(500).get(),
    db.collection('subscriptions').get(),
    db.collection('profiles').get(),
    db.collection('payments').where('status', '==', 'success').get(),
  ]);

  const orders = ordersSnap.docs.map(d => ({ id: d.id, ...d.data() }));
  const subs   = subsSnap.docs.map(d => d.data());

  const thisMonth = orders.filter(o => {
    const d = o.createdAt?._seconds ? new Date(o.createdAt._seconds * 1000) : new Date(o.createdAt);
    return d >= start;
  });

  const paidOrderIds = new Set(
    orders.filter(o => o.status === 'paid' || o.status === 'delivered').map(o => o.id)
  );

  const totalRevenue = paymentsSnap.docs.reduce((sum, d) => {
    const p      = d.data();
    const amount = Number(p.amount) || 0;
    if (p.orderId && paidOrderIds.has(p.orderId)) return sum + amount;
    if (p.subscriptionId) return sum + amount;
    return sum;
  }, 0);

  const pending    = orders.filter(o => o.status === 'pending');
  const activeSubs = subs.filter(s => s.status === 'active');

  res.json({
    success: true,
    stats: {
      totalOrders:         thisMonth.length,
      totalRevenue,
      activeSubscriptions: activeSubs.length,
      pendingOrders:       pending.length,
      freeProfiles:        profilesSnap.size,
      proPlan:             activeSubs.filter(s => s.plan === 'pro').length,
      businessPlan:        activeSubs.filter(s => s.plan === 'business').length,
    },
  });
}

async function ambassadorData(req, res) {
  const [ambassadors, payouts, clips] = await Promise.all([
    db.collection('ambassadors').orderBy('createdAt', 'desc').limit(200).get(),
    db.collection('ambassadorPayouts').orderBy('requestedAt', 'desc').limit(300).get(),
    db.collection('ambassadorClips').orderBy('submittedAt', 'desc').limit(300).get(),
  ]);
  res.json({
    success: true,
    ambassadors: ambassadors.docs.map(d => ({ id: d.id, ...d.data() })),
    payouts: payouts.docs.map(d => ({ id: d.id, ...d.data() })),
    clips: clips.docs.map(d => ({ id: d.id, ...d.data() })),
  });
}

async function updateAmbassadorPayout(req, res) {
  const { payoutId, status } = req.body || {};
  if (!payoutId || !['paid', 'rejected'].includes(status)) {
    return res.status(400).json({ success: false, error: 'Statut ou demande de paiement invalide.' });
  }
  const payoutRef = db.collection('ambassadorPayouts').doc(String(payoutId));
  const payout = await payoutRef.get();
  if (!payout.exists) return res.status(404).json({ success: false, error: 'Demande de paiement introuvable.' });
  const data = payout.data();
  if (data.status !== 'pending') return res.status(409).json({ success: false, error: 'Cette demande a déjà été traitée.' });
  const commissionRefs = (data.commissionIds || []).map(id => db.collection('ambassadorCommissions').doc(id));
  const now = new Date();
  await db.runTransaction(async tx => {
    const [freshPayout, ...commissions] = await Promise.all([tx.get(payoutRef), ...commissionRefs.map(ref => tx.get(ref))]);
    if (!freshPayout.exists || freshPayout.data().status !== 'pending') throw new Error('Cette demande a déjà été traitée.');
    tx.update(payoutRef, {
      status,
      processedAt: now,
      ...(status === 'paid' ? { paidAt: now } : { rejectedAt: now }),
      paymentReference: String(req.body.paymentReference || '').trim().slice(0, 120),
      adminNote: String(req.body.adminNote || '').trim().slice(0, 500),
    });
    for (let i = 0; i < commissionRefs.length; i++) {
      if (!commissions[i].exists) continue;
      tx.update(commissionRefs[i], status === 'paid'
        ? { status: 'paid', paidAt: Timestamp.fromDate(now) }
        : { status: 'available', payoutId: FieldValue.delete() });
    }
  });
  res.json({ success: true });
}

async function reviewAmbassadorClip(req, res) {
  const { clipId, decision, adminNote } = req.body || {};
  if (!clipId || !['approve', 'reject'].includes(decision)) {
    return res.status(400).json({ success: false, error: 'Décision de modération invalide.' });
  }
  const clipRef = db.collection('ambassadorClips').doc(String(clipId));
  const clip = await clipRef.get();
  if (!clip.exists) return res.status(404).json({ success: false, error: 'Vidéo introuvable.' });
  if (clip.data().status !== 'pending_review') return res.status(409).json({ success: false, error: 'Cette vidéo a déjà été modérée.' });
  await clipRef.update({
    status: decision === 'approve' ? 'approved' : 'rejected',
    ratePerThousand: decision === 'approve' ? 500 : 0,
    viewCap: decision === 'approve' ? 50000 : 0,
    reviewedAt: new Date(),
    adminNote: String(adminNote || '').trim().slice(0, 500),
  });
  res.json({ success: true });
}

async function validateAmbassadorClipViews(req, res) {
  const { clipId } = req.body || {};
  const views = Number(req.body?.views);
  if (!clipId || !Number.isSafeInteger(views) || views < 0) {
    return res.status(400).json({ success: false, error: 'Nombre de vues invalide.' });
  }
  const clipRef = db.collection('ambassadorClips').doc(String(clipId));
  const commissionRef = db.collection('ambassadorCommissions');
  const now = new Date();
  let addedAmount = 0;
  await db.runTransaction(async tx => {
    const clip = await tx.get(clipRef);
    if (!clip.exists || !['published', 'approved'].includes(clip.data().status)) throw new Error('Vidéo non publiée ou non validée.');
    const data = clip.data();
    const validViews = Math.min(views, Number(data.viewCap) || 50000);
    const totalEarned = Math.floor(validViews * (Number(data.ratePerThousand) || 500) / 1000);
    const previousEarned = Number(data.earnedAmount) || 0;
    addedAmount = Math.max(0, totalEarned - previousEarned);
    if (addedAmount) {
      const commissionId = `clip_${clipRef.id}_${totalEarned}`;
      const rewardRef = commissionRef.doc(commissionId);
      const existing = await tx.get(rewardRef);
      if (!existing.exists) {
        tx.create(rewardRef, {
          ownerUid: data.ownerUid, type: 'clipping', clipId: clipRef.id,
          amount: addedAmount, status: 'pending', createdAt: Timestamp.fromDate(now),
          availableAt: Timestamp.fromDate(new Date(now.getTime() + 14 * 86400000)),
        });
      } else {
        addedAmount = 0;
      }
    }
    tx.update(clipRef, {
      validatedViews: validViews,
      earnedAmount: Math.max(previousEarned, totalEarned),
      viewsCheckedAt: now,
    });
  });
  res.json({ success: true, addedAmount });
}

export default async function handler(req, res) {
  setCors(res, req);
  if (req.method === 'OPTIONS') return res.status(200).end();
  try {
    const decoded = await verifyAdmin(req);
    if (req.method === 'POST' && req.query.action === 'delete-payments') return await handleDelete(req, res, decoded, 'payments', null);
    if (req.method === 'GET' && req.query.action === 'ambassador-data') return await ambassadorData(req, res);
    if (req.method === 'POST' && req.query.action === 'ambassador-payout') return await updateAmbassadorPayout(req, res);
    if (req.method === 'POST' && req.query.action === 'ambassador-clip-review') return await reviewAmbassadorClip(req, res);
    if (req.method === 'POST' && req.query.action === 'ambassador-clip-views') return await validateAmbassadorClipViews(req, res);
    if (req.query.action === 'stats') return stats(req, res);
    return listPayments(req, res);
  } catch (e) {
    res.status(e.message === 'Accès refusé' ? 403 : 401).json({ success: false, error: e.message });
  }
}
