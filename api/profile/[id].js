import { initializeApp, getApps, cert } from 'firebase-admin/app';
import { FieldValue, getFirestore } from 'firebase-admin/firestore';
import { getAuth } from 'firebase-admin/auth';
import PDFDocument from 'pdfkit';
import crypto from 'crypto';
import { limitOrReject } from '../../lib/rateLimit.js';
import {
  attributeReferral, createReferralCode, eligibleAt, findAmbassadorByCode,
  releaseDueCommissions, syncPaidOrderReferrals, syncPaidSubscriptionRewards,
} from '../../lib/ambassadorProgram.js';
import { renderBio, bioToText } from '../../public/js/bio-sanitize.js';
import { sanitizeTheme } from '../../public/js/theme.js';

if (!getApps().length) {
  initializeApp({ credential: cert({
    projectId:   process.env.FIREBASE_PROJECT_ID,
    clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
    privateKey:  process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, '\n'),
  })});
}
const db = getFirestore();

// ── Prospects ("Mes Prospects" / bouton "Échanger" du profil public) ─────────
// Regroupées ici (plutôt que dans un fichier api/ séparé) pour rester sous la
// limite de 12 fonctions serverless du plan Vercel Hobby.

// Vérifie que le token envoyé correspond bien au propriétaire du profil `leadwaseId`.
// Plusieurs signaux sont acceptés (l'écriture de firebaseUid au premier login peut
// échouer silencieusement selon connexion.html) : firebaseUid, uid, email interne,
// et en dernier recours users/{uid}.leadwaseId.
async function verifyOwner(req, leadwaseId) {
  const token = (req.headers.authorization || '').split('Bearer ')[1];
  if (!token) throw new Error('Non autorisé');

  let decoded;
  try {
    decoded = await getAuth().verifyIdToken(token);
  } catch (e) {
    console.error('[verifyOwner] verifyIdToken a échoué:', e.message);
    throw new Error('Session invalide, merci de vous reconnecter');
  }

  const profileDoc = await db.collection('profiles').doc(leadwaseId).get();
  if (!profileDoc.exists) throw new Error('Accès refusé');
  const pd = profileDoc.data();
  // Compte désactivé par l'admin : aucune action possible, même avec une session encore valide.
  if (pd.disabled) throw new Error('Accès refusé');

  const ownsByFirebaseUid = pd.firebaseUid && pd.firebaseUid === decoded.uid;
  const ownsByUid         = pd.uid && pd.uid === decoded.uid;
  const ownsByEmail       = decoded.email &&
    decoded.email.toLowerCase() === `${leadwaseId.toLowerCase()}@leadwase.internal`;

  let ownsByUsersDoc = false;
  if (!ownsByFirebaseUid && !ownsByUid && !ownsByEmail) {
    const uDoc = await db.collection('users').doc(decoded.uid).get();
    ownsByUsersDoc = uDoc.exists && uDoc.data()?.leadwaseId === leadwaseId;
  }

  if (!ownsByFirebaseUid && !ownsByUid && !ownsByEmail && !ownsByUsersDoc) {
    console.error(`[verifyOwner] Accès refusé pour uid=${decoded.uid} sur profil ${leadwaseId}`);
    throw new Error('Accès refusé');
  }

  // Répare le profil au passage si firebaseUid manquait (évite de retomber sur ce bug).
  if (!pd.firebaseUid) {
    await profileDoc.ref.set({ firebaseUid: decoded.uid }, { merge: true }).catch(() => {});
  }

  return { decoded, profile: pd, profileDoc };
}

// POST /api/profile/[id]?action=capture-lead — public, appelé depuis le bouton
// "Échanger" de la page profil publique. N'importe quel visiteur peut soumettre
// ses coordonnées ; aucune authentification requise (comme un formulaire de contact).
async function captureLead(req, res, leadwaseId) {
  if (await limitOrReject(req, res, 'capture:' + leadwaseId, 8, 3600)) return;
  const { name, phone, email, object, source, website } = req.body || {};
  // Champ piège (honeypot) : invisible pour un humain, rempli par les robots → on ignore en silence.
  if (website) return res.json({ success: true });
  if (!name || (!phone && !email)) {
    return res.status(400).json({ success: false, error: 'Nom et (téléphone ou email) requis' });
  }
  const profileSnap = await db.collection('profiles').doc(leadwaseId).get();
  if (!profileSnap.exists) return res.status(404).json({ success: false, error: 'Profil introuvable' });
  const leadSource = source === 'nfc' ? 'nfc' : source === 'formulaire' ? 'formulaire' : 'lien_direct';
  const ref = await db.collection('prospects').add({
    ownerId:   leadwaseId,
    name:      String(name).trim().slice(0, 120),
    phone:     phone  ? String(phone).trim().slice(0, 40)  : '',
    email:     email  ? String(email).trim().slice(0, 120) : '',
    object:    object ? String(object).trim().slice(0, 300) : '',
    source:    leadSource,
    status:    'nouveau',
    notes:     '',
    createdAt: new Date(),
  });
  await logActivity(ref.id, 'system', leadSource === 'formulaire'
    ? 'Prospect capté via le formulaire de capture'
    : `Prospect capté via ${leadSource === 'nfc' ? 'carte NFC' : 'lien direct'} (bouton Échanger)`);
  res.json({ success: true });
}

// POST /api/profile/[id]?action=submit-contact-form — public, formulaire de contact
// personnalisé du profil public. Enregistre un prospect ET notifie le propriétaire par email.
async function submitContactForm(req, res, leadwaseId) {
  if (await limitOrReject(req, res, 'contact:' + leadwaseId, 6, 3600)) return;
  const { source } = req.body || {};
  let values = (req.body || {}).values;
  if (!values || typeof values !== 'object' || Array.isArray(values) || !Object.keys(values).length) {
    return res.status(400).json({ success: false, error: 'Formulaire vide' });
  }
  // Bornes : 20 champs max, libellé ≤ 60 car., valeur ≤ 1000 car. (texte uniquement)
  values = Object.fromEntries(Object.entries(values).slice(0, 20)
    .map(([k, v]) => [String(k).slice(0, 60), String(v ?? '').slice(0, 1000)]));

  const profileDoc = await db.collection('profiles').doc(leadwaseId).get();
  if (!profileDoc.exists) return res.status(404).json({ success: false, error: 'Profil introuvable' });
  const p = profileDoc.data();

  // Tente de retrouver un nom/téléphone/email dans les champs soumis pour l'annuaire prospects.
  const entries = Object.entries(values);
  const findByKeyword = (words) => {
    const hit = entries.find(([label]) => words.some(w => label.toLowerCase().includes(w)));
    return hit ? String(hit[1]).trim().slice(0, 120) : '';
  };
  const name  = findByKeyword(['nom', 'name'])   || 'Visiteur formulaire';
  const phone = findByKeyword(['tel', 'phone']);
  const email = findByKeyword(['email', 'mail']);
  const object = entries.map(([label, val]) => `${label} : ${val}`).join(' — ').slice(0, 500);

  const ref = await db.collection('prospects').add({
    ownerId:   leadwaseId,
    name, phone, email, object,
    source:    source === 'nfc' ? 'nfc' : 'lien_direct',
    viaForm:   true,
    status:    'nouveau',
    notes:     '',
    createdAt: new Date(),
  });
  await logActivity(ref.id, 'system', 'Prospect capté via le formulaire de contact');

  if (p.email) {
    try {
      const { notifyOwnerContactForm } = await import('../../lib/brevo.js');
      await notifyOwnerContactForm({
        ownerEmail: p.email,
        ownerName:  p.firstName || '',
        leadwaseId,
        values,
      });
    } catch (e) {
      console.error('[submitContactForm] envoi email échoué:', e.message);
      // On ne bloque pas la réponse au visiteur si l'email échoue — le prospect est déjà enregistré.
    }
  }

  res.json({ success: true });
}

// GET /api/profile/[id]?action=prospects — authentifié (propriétaire, plan Business uniquement).
async function listProspects(req, res, leadwaseId) {
  const { profile } = await verifyOwner(req, leadwaseId);
  if (profile.plan !== 'business') throw new Error('Accès refusé');
  const snap = await db.collection('prospects')
    .where('ownerId', '==', leadwaseId)
    .orderBy('createdAt', 'desc')
    .limit(500)
    .get();
  const prospects = snap.docs.map(d => { const { unsubToken, ...rest } = d.data(); return { id: d.id, ...rest }; });
  res.json({ success: true, prospects });
}

const PROSPECT_STATUSES = ['nouveau', 'contacte', 'qualifie', 'converti', 'perdu'];

// POST /api/profile/[id]?action=update-prospect { prospectId, status?, notes? }
// Autorisé pour le propriétaire du prospect (plan Business) OU le chef d'équipe
// pour n'importe quel prospect capté par une carte de son équipe.
// POST /api/profile/[id]?action=create-task { title, dueDate?, prospectId? }
// ── Devis (objet CRM autonome, indépendant de l'achat d'une carte) ────────────

// 1250000 → « 1.250.000 »
function pdfMoney(n) {
  return String(Math.round(Number(n) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
}

function generateQuotePDF({ quoteNumber, date, company, items, total, ownerName, ownerCompany }) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 50 });
    const chunks = [];
    doc.on('data', c => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks).toString('base64')));
    doc.on('error', reject);

    const pageWidth = doc.page.width - 100;
    const dateStr = new Date(date).toLocaleDateString('fr-FR', { day: '2-digit', month: 'long', year: 'numeric' });

    doc.fontSize(22).fillColor('#1a1a2e').font('Helvetica-Bold').text('LEADWASE', 50, 50);
    doc.fontSize(9).fillColor('#666').font('Helvetica').text(ownerCompany || 'leadwase.com', 50, 76);

    doc.fontSize(22).fillColor('#1a1a2e').font('Helvetica-Bold').text('DEVIS', 0, 50, { align: 'right' });
    doc.fontSize(9).fillColor('#666').font('Helvetica')
       .text(`N° ${quoteNumber}`, 0, 76, { align: 'right' })
       .text(`Date : ${dateStr}`, 0, 90, { align: 'right' });

    doc.moveTo(50, 115).lineTo(545, 115).strokeColor('#e0e0e0').lineWidth(1).stroke();

    doc.fontSize(9).fillColor('#999').font('Helvetica').text('DEVIS POUR', 50, 130);
    doc.fontSize(11).fillColor('#1a1a2e').font('Helvetica-Bold').text(company || '—', 50, 144);

    // Montants : séparateur de milliers « . » (le « espace fine insécable » de toLocaleString n'existe pas dans
    // la police Helvetica du PDF et s'affichait comme un caractère parasite), et jamais de retour à la ligne.
    const cols = { desc: { x: 54, w: 215 }, qty: { x: 275, w: 45 }, pu: { x: 325, w: 100 }, tot: { x: 430, w: 112 } };
    const tableTop = 190;
    doc.rect(50, tableTop, pageWidth, 24).fill('#1a1a2e');
    doc.fontSize(9).fillColor('#fff').font('Helvetica-Bold');
    doc.text('DESCRIPTION', cols.desc.x, tableTop + 8, { width: cols.desc.w, lineBreak: false });
    doc.text('QTÉ', cols.qty.x, tableTop + 8, { width: cols.qty.w, align: 'center', lineBreak: false });
    doc.text('P.U. (FCFA)', cols.pu.x, tableTop + 8, { width: cols.pu.w, align: 'right', lineBreak: false });
    doc.text('TOTAL (FCFA)', cols.tot.x, tableTop + 8, { width: cols.tot.w, align: 'right', lineBreak: false });

    let y = tableTop + 24;
    items.forEach((it, i) => {
      doc.fontSize(10).font('Helvetica');
      const textH = doc.heightOfString(String(it.description), { width: cols.desc.w });
      const rowH = Math.max(28, Math.ceil(textH) + 16);
      if (y + rowH > 700) { doc.addPage(); y = 50; }
      if (i % 2 === 0) doc.rect(50, y, pageWidth, rowH).fill('#f7f7fb');
      const lineTotal = it.quantity * it.unitPrice;
      doc.fontSize(10).fillColor('#1a1a2e').font('Helvetica').text(String(it.description), cols.desc.x, y + 8, { width: cols.desc.w });
      doc.fontSize(9).fillColor('#555');
      doc.text(String(it.quantity), cols.qty.x, y + 9, { width: cols.qty.w, align: 'center', lineBreak: false });
      doc.text(pdfMoney(it.unitPrice), cols.pu.x, y + 9, { width: cols.pu.w, align: 'right', lineBreak: false });
      doc.fillColor('#1a1a2e').font('Helvetica-Bold').text(pdfMoney(lineTotal), cols.tot.x, y + 9, { width: cols.tot.w, align: 'right', lineBreak: false });
      y += rowH;
    });

    if (y + 90 > 740) { doc.addPage(); y = 50; }
    const totY = y + 26;
    doc.moveTo(300, totY).lineTo(545, totY).strokeColor('#ccc').lineWidth(0.5).stroke();
    doc.rect(300, totY + 6, 245, 30).fill('#1a1a2e');
    doc.fontSize(11).fillColor('#fff').font('Helvetica-Bold');
    doc.text('TOTAL', 312, totY + 16, { width: 60, lineBreak: false });
    doc.text(`${pdfMoney(total)} FCFA`, 372, totY + 16, { width: 165, align: 'right', lineBreak: false });

    doc.fontSize(9).fillColor('#999').font('Helvetica')
       .text('Ce devis est valable 30 jours à compter de sa date d\u2019émission.', 50, totY + 60, { align: 'center', width: pageWidth });

    doc.moveTo(50, 760).lineTo(545, 760).strokeColor('#e0e0e0').lineWidth(1).stroke();
    doc.fontSize(8).fillColor('#aaa').font('Helvetica').text('Leadwase — leadwase.com', 50, 768, { align: 'center', width: pageWidth });

    doc.end();
  });
}

// POST /api/profile/[id]?action=create-quote { prospectId?, prospectName?, company?, items: [{description,quantity,unitPrice}] }
async function createQuote(req, res, leadwaseId) {
  const { profile } = await verifyOwner(req, leadwaseId);
  if (profile.plan !== 'business' && !profile.isTeamOwner) throw new Error('Accès refusé');

  const { prospectId, prospectName, company, items } = req.body || {};
  if (!Array.isArray(items) || !items.length) {
    return res.status(400).json({ success: false, error: 'Au moins une ligne de devis est requise' });
  }
  const cleanItems = items.map(it => ({
    description: String(it.description || '').trim().slice(0, 200),
    quantity:    Math.max(1, parseInt(it.quantity, 10) || 1),
    unitPrice:   Math.max(0, parseInt(it.unitPrice, 10) || 0),
  })).filter(it => it.description);
  if (!cleanItems.length) return res.status(400).json({ success: false, error: 'Description de ligne requise' });

  const total = cleanItems.reduce((s, it) => s + it.quantity * it.unitPrice, 0);
  const quoteNumber = 'DEV-' + Date.now().toString(36).toUpperCase();

  const ref = await db.collection('quotes').add({
    ownerId: leadwaseId, quoteNumber,
    prospectId: prospectId || null, prospectName: prospectName || '', company: company || prospectName || '',
    items: cleanItems, total, status: 'draft', createdAt: new Date(),
  });

  if (prospectId) await logActivity(prospectId, 'note', `Devis créé (${quoteNumber}) — ${pdfMoney(total)} FCFA`);
  res.json({ success: true, quoteId: ref.id, quoteNumber });
}

// GET /api/profile/[id]?action=list-quotes
async function listQuotes(req, res, leadwaseId) {
  const { profile } = await verifyOwner(req, leadwaseId);
  if (profile.plan !== 'business' && !profile.isTeamOwner) throw new Error('Accès refusé');

  const ownerIds = [leadwaseId, ...(profile.isTeamOwner && Array.isArray(profile.teamMembers) ? profile.teamMembers : [])];
  const lists = await Promise.all(ownerIds.map(id =>
    db.collection('quotes').where('ownerId', '==', id).orderBy('createdAt', 'desc').limit(200).get()
  ));
  let quotes = [];
  lists.forEach(snap => snap.docs.forEach(d => quotes.push({ id: d.id, ...d.data() })));
  quotes.sort((a, b) => (b.createdAt?._seconds || 0) - (a.createdAt?._seconds || 0));
  res.json({ success: true, quotes: quotes.slice(0, 200) });
}

// GET /api/profile/[id]?action=quote-pdf&quoteId=xxx
async function getQuotePdf(req, res, leadwaseId) {
  const { profile } = await verifyOwner(req, leadwaseId);
  const { quoteId } = req.query;
  if (!quoteId) return res.status(400).json({ success: false, error: 'quoteId requis' });

  const doc = await db.collection('quotes').doc(quoteId).get();
  if (!doc.exists) return res.status(404).json({ success: false, error: 'Devis introuvable' });
  const q = doc.data();

  const allowedOwners = [leadwaseId, ...(profile.isTeamOwner && Array.isArray(profile.teamMembers) ? profile.teamMembers : [])];
  if (!allowedOwners.includes(q.ownerId)) throw new Error('Accès refusé');

  const pdfBase64 = await generateQuotePDF({
    quoteNumber: q.quoteNumber, date: q.createdAt?._seconds ? new Date(q.createdAt._seconds * 1000) : new Date(),
    company: q.company, items: q.items, total: q.total,
    ownerCompany: profile.company,
  });
  res.json({ success: true, pdfBase64, filename: `${q.quoteNumber}.pdf` });
}

// POST /api/profile/[id]?action=update-quote-status { quoteId, status }
async function updateQuoteStatus(req, res, leadwaseId) {
  const { profile } = await verifyOwner(req, leadwaseId);
  const { quoteId, status } = req.body || {};
  if (!['draft', 'sent', 'accepted', 'rejected'].includes(status)) {
    return res.status(400).json({ success: false, error: 'Statut invalide' });
  }
  const ref = db.collection('quotes').doc(quoteId);
  const doc = await ref.get();
  if (!doc.exists) return res.status(404).json({ success: false, error: 'Devis introuvable' });

  const allowedOwners = [leadwaseId, ...(profile.isTeamOwner && Array.isArray(profile.teamMembers) ? profile.teamMembers : [])];
  if (!allowedOwners.includes(doc.data().ownerId)) throw new Error('Accès refusé');

  const q = doc.data();
  const statusChanged = q.status !== status;
  const quoteUpdate = { status, updatedAt: new Date() };
  if (status === 'accepted' && statusChanged) quoteUpdate.acceptedAt = new Date();
  await ref.update(quoteUpdate);
  if (q.prospectId) {
    await logActivity(q.prospectId, 'note', `Devis ${q.quoteNumber} : statut → ${status}`);
    if (statusChanged && (status === 'sent' || status === 'accepted')) {
      const pRef = db.collection('prospects').doc(q.prospectId);
      const pDoc = await pRef.get();
      if (pDoc.exists && pDoc.data().ownerId === q.ownerId) {
        const p = pDoc.data();
        if (status === 'sent') {
          await autoAdvanceStatus(pRef, p, 'contacte', `devis ${q.quoteNumber} envoyé`);
        } else {
          const next = await autoAdvanceStatus(pRef, p, 'converti', `devis ${q.quoteNumber} accepté`);
          if (next && !p.dealValue) await pRef.update({ dealValue: q.total || 0 });
        }
      }
    }
  }
  res.json({ success: true });
}

// POST /api/profile/[id]?action=delete-quote { quoteId }
async function deleteQuote(req, res, leadwaseId) {
  const { profile } = await verifyOwner(req, leadwaseId);
  const { quoteId } = req.body || {};
  const ref = db.collection('quotes').doc(quoteId);
  const doc = await ref.get();
  if (!doc.exists) return res.json({ success: true });

  const allowedOwners = [leadwaseId, ...(profile.isTeamOwner && Array.isArray(profile.teamMembers) ? profile.teamMembers : [])];
  if (!allowedOwners.includes(doc.data().ownerId)) throw new Error('Accès refusé');

  await ref.delete();
  res.json({ success: true });
}

async function createTask(req, res, leadwaseId) {
  const { profile } = await verifyOwner(req, leadwaseId);
  if (profile.plan !== 'business' && !profile.isTeamOwner) throw new Error('Accès refusé');

  const { title, dueDate, prospectId, prospectName } = req.body || {};
  if (!title || !String(title).trim()) return res.status(400).json({ success: false, error: 'Titre requis' });

  await db.collection('tasks').add({
    ownerId:      leadwaseId,
    title:        String(title).trim().slice(0, 200),
    dueDate:      dueDate || null,
    prospectId:   prospectId || null,
    prospectName: prospectName || '',
    done:         false,
    createdAt:    new Date(),
  });
  res.json({ success: true });
}

// GET /api/profile/[id]?action=list-tasks — tâches du compte, et de toute l'équipe si chef.
async function listTasks(req, res, leadwaseId) {
  const { profile } = await verifyOwner(req, leadwaseId);
  if (profile.plan !== 'business' && !profile.isTeamOwner) throw new Error('Accès refusé');

  const ownerIds = [leadwaseId, ...(profile.isTeamOwner && Array.isArray(profile.teamMembers) ? profile.teamMembers : [])];
  const nameMap = {};
  if (profile.isTeamOwner) {
    const docs = await Promise.all(ownerIds.map(id => db.collection('profiles').doc(id).get()));
    docs.forEach(d => { if (d.exists) nameMap[d.id] = d.data().firstName || d.id; });
  }

  const lists = await Promise.all(ownerIds.map(id =>
    db.collection('tasks').where('ownerId', '==', id).orderBy('createdAt', 'desc').limit(300).get()
  ));
  let tasks = [];
  lists.forEach((snap, i) => {
    snap.docs.forEach(doc => tasks.push({ id: doc.id, ...doc.data(), ownerName: nameMap[ownerIds[i]] || '' }));
  });
  tasks.sort((a, b) => {
    if (a.done !== b.done) return a.done ? 1 : -1;
    const da = a.dueDate ? new Date(a.dueDate).getTime() : Infinity;
    const db_ = b.dueDate ? new Date(b.dueDate).getTime() : Infinity;
    return da - db_;
  });
  res.json({ success: true, tasks: tasks.slice(0, 300) });
}

// POST /api/profile/[id]?action=update-task { taskId, done?, title?, dueDate? }
async function updateTask(req, res, leadwaseId) {
  const { profile } = await verifyOwner(req, leadwaseId);
  const { taskId, done, title, dueDate } = req.body || {};
  if (!taskId) return res.status(400).json({ success: false, error: 'taskId requis' });

  const ref = db.collection('tasks').doc(taskId);
  const doc = await ref.get();
  if (!doc.exists) return res.status(404).json({ success: false, error: 'Tâche introuvable' });

  const allowedOwners = [leadwaseId, ...(profile.isTeamOwner && Array.isArray(profile.teamMembers) ? profile.teamMembers : [])];
  if (!allowedOwners.includes(doc.data().ownerId)) throw new Error('Accès refusé');

  const update = {};
  if (done !== undefined) update.done = !!done;
  if (title !== undefined) update.title = String(title).trim().slice(0, 200);
  if (dueDate !== undefined) update.dueDate = dueDate || null;
  await ref.update(update);
  res.json({ success: true });
}

// POST /api/profile/[id]?action=delete-task { taskId }
async function deleteTask(req, res, leadwaseId) {
  const { profile } = await verifyOwner(req, leadwaseId);
  const { taskId } = req.body || {};
  if (!taskId) return res.status(400).json({ success: false, error: 'taskId requis' });

  const ref = db.collection('tasks').doc(taskId);
  const doc = await ref.get();
  if (!doc.exists) return res.json({ success: true });

  const allowedOwners = [leadwaseId, ...(profile.isTeamOwner && Array.isArray(profile.teamMembers) ? profile.teamMembers : [])];
  if (!allowedOwners.includes(doc.data().ownerId)) throw new Error('Accès refusé');

  await ref.delete();
  res.json({ success: true });
}

const STATUS_LABELS_FR = { nouveau: 'Nouveau', contacte: 'Contacté', qualifie: 'Qualifié', converti: 'Converti', perdu: 'Perdu' };

async function logActivity(prospectId, type, text) {
  try {
    await db.collection('prospects').doc(prospectId).collection('activity').add({
      type, text: String(text).slice(0, 500), createdAt: new Date(),
    });
  } catch (e) { console.error('[logActivity]', e.message); }
}

async function updateProspect(req, res, leadwaseId) {
  const { profile } = await verifyOwner(req, leadwaseId);
  const { prospectId, status, notes, dealValue } = req.body || {};
  if (!prospectId) return res.status(400).json({ success: false, error: 'prospectId requis' });
  if (status !== undefined && !PROSPECT_STATUSES.includes(status)) {
    return res.status(400).json({ success: false, error: 'Statut invalide' });
  }

  const ref = db.collection('prospects').doc(prospectId);
  const doc = await ref.get();
  if (!doc.exists) return res.status(404).json({ success: false, error: 'Prospect introuvable' });
  const existing = doc.data();

  const allowedOwners = [leadwaseId, ...(profile.isTeamOwner && Array.isArray(profile.teamMembers) ? profile.teamMembers : [])];
  if (!allowedOwners.includes(existing.ownerId)) throw new Error('Accès refusé');
  if (profile.plan !== 'business' && !profile.isTeamOwner) throw new Error('Accès refusé');

  const update = { updatedAt: new Date() };
  if (status !== undefined) {
    update.status = status;
    if (status === 'converti' && existing.status !== 'converti') update.convertedAt = new Date();
    if (status !== 'converti' && existing.status === 'converti') update.convertedAt = null;
  }
  if (notes  !== undefined) update.notes  = String(notes).slice(0, 1000);
  if (dealValue !== undefined) {
    const v = parseInt(dealValue, 10);
    update.dealValue = Number.isFinite(v) ? Math.min(Math.max(v, 0), 1e12) : 0;
  }
  await ref.update(update);

  if (status !== undefined && status !== existing.status) {
    await logActivity(prospectId, 'status', `Statut changé : ${STATUS_LABELS_FR[existing.status] || 'Nouveau'} → ${STATUS_LABELS_FR[status]}`);
  }
  if (notes !== undefined && notes !== existing.notes) {
    await logActivity(prospectId, 'note', notes ? `Note mise à jour : ${notes}` : 'Note supprimée');
  }

  res.json({ success: true });
}

// POST /api/profile/[id]?action=log-activity { prospectId, text }
// Journal manuel d'interaction (ex: "Appel effectué", "Email de suivi envoyé").
async function logManualActivity(req, res, leadwaseId) {
  const { profile } = await verifyOwner(req, leadwaseId);
  if (profile.plan !== 'business' && !profile.isTeamOwner) throw new Error('Accès refusé');

  const { prospectId, text } = req.body || {};
  if (!prospectId || !text || !String(text).trim()) {
    return res.status(400).json({ success: false, error: 'prospectId et texte requis' });
  }
  const doc = await db.collection('prospects').doc(prospectId).get();
  if (!doc.exists) return res.status(404).json({ success: false, error: 'Prospect introuvable' });

  const allowedOwners = [leadwaseId, ...(profile.isTeamOwner && Array.isArray(profile.teamMembers) ? profile.teamMembers : [])];
  if (!allowedOwners.includes(doc.data().ownerId)) throw new Error('Accès refusé');

  await logActivity(prospectId, 'interaction', text);
  await autoAdvanceStatus(db.collection('prospects').doc(prospectId), doc.data(), 'contacte', 'interaction enregistrée');
  res.json({ success: true });
}

// GET /api/profile/[id]?action=prospect-activity&prospectId=xxx
async function getProspectActivity(req, res, leadwaseId) {
  const { profile } = await verifyOwner(req, leadwaseId);
  const { prospectId } = req.query;
  if (!prospectId) return res.status(400).json({ success: false, error: 'prospectId requis' });

  const doc = await db.collection('prospects').doc(prospectId).get();
  if (!doc.exists) return res.status(404).json({ success: false, error: 'Prospect introuvable' });

  const allowedOwners = [leadwaseId, ...(profile.isTeamOwner && Array.isArray(profile.teamMembers) ? profile.teamMembers : [])];
  if (!allowedOwners.includes(doc.data().ownerId)) throw new Error('Accès refusé');

  const snap = await db.collection('prospects').doc(prospectId).collection('activity')
    .orderBy('createdAt', 'desc').limit(100).get();
  const activity = snap.docs.map(d => ({ id: d.id, ...d.data() }));
  res.json({ success: true, activity, prospect: { name: doc.data().name, email: doc.data().email, phone: doc.data().phone, createdAt: doc.data().createdAt } });
}

// DELETE /api/profile/[id]?action=prospects&prospectId=xxx — authentifié, plan Business uniquement.
async function deleteProspect(req, res, leadwaseId) {
  const { profile } = await verifyOwner(req, leadwaseId);
  if (profile.plan !== 'business') throw new Error('Accès refusé');
  const { prospectId } = req.query;
  if (!prospectId) return res.status(400).json({ success: false, error: 'prospectId requis' });
  const ref = db.collection('prospects').doc(prospectId);
  const doc = await ref.get();
  if (!doc.exists || doc.data().ownerId !== leadwaseId) {
    return res.status(404).json({ success: false, error: 'Prospect introuvable' });
  }
  await db.recursiveDelete(ref);
  res.json({ success: true });
}

// POST /api/profile/[id]?action=clear-prospects — authentifié, plan Business uniquement.
async function clearProspects(req, res, leadwaseId) {
  const { profile } = await verifyOwner(req, leadwaseId);
  if (profile.plan !== 'business') throw new Error('Accès refusé');
  const snap = await db.collection('prospects').where('ownerId', '==', leadwaseId).get();
  for (let i = 0; i < snap.docs.length; i += 20) {
    await Promise.all(snap.docs.slice(i, i + 20).map(d => db.recursiveDelete(d.ref)));
  }
  res.json({ success: true, deleted: snap.size });
}

// Fonction pour transformer l'ID réel en code public
function getPublicCode(lwId) {
  if (!lwId) return 'LW-????';
  
  // Nettoyer l'ID (enlever 'LW-' si présent pour le hash)
  const cleanId = lwId.toString().toUpperCase().replace('LW-', '');
  
  // Générer un hash court à partir de l'ID nettoyé
  let hash = 0;
  for (let i = 0; i < cleanId.length; i++) {
    hash = ((hash << 5) - hash) + cleanId.charCodeAt(i);
    hash |= 0;
  }
  const positiveHash = Math.abs(hash).toString(36).substring(0, 6).toUpperCase();
  return `LW-${positiveHash}`;
}

// GET /api/profile/[id]?action=google-reviews — public. Récupère la note +
// les derniers avis Google via l'API Google Places (Place Details), avec un
// cache Firestore de 6h pour limiter le coût des appels API.
const REVIEWS_CACHE_MS = 6 * 60 * 60 * 1000;

async function getGoogleReviews(req, res, leadwaseId) {
  const profileDoc = await db.collection('profiles').doc(leadwaseId).get();
  if (!profileDoc.exists) return res.status(404).json({ success: false, error: 'Profil introuvable' });
  const p = profileDoc.data();

  if (!p.googlePlaceId) {
    return res.json({ success: true, configured: false });
  }

  const cache = p.reviewsCache;
  if (cache && cache.fetchedAt && (Date.now() - cache.fetchedAt) < REVIEWS_CACHE_MS) {
    return res.json({ success: true, configured: true, ...cache.data, cached: true });
  }

  const apiKey = process.env.GOOGLE_PLACES_API_KEY;
  if (!apiKey) {
    // Pas de clé configurée côté serveur : on retourne le cache existant (même expiré) si dispo.
    if (cache?.data) return res.json({ success: true, configured: true, ...cache.data, cached: true, stale: true });
    return res.json({ success: false, configured: true, error: 'GOOGLE_PLACES_API_KEY non configurée côté serveur' });
  }

  const url = `https://maps.googleapis.com/maps/api/place/details/json?place_id=${encodeURIComponent(p.googlePlaceId)}&fields=rating,user_ratings_total,reviews,url&language=fr&key=${apiKey}`;
  const r = await fetch(url);
  const d = await r.json();
  if (d.status !== 'OK') {
    console.error('[getGoogleReviews] Places API error:', d.status, d.error_message);
    if (cache?.data) return res.json({ success: true, configured: true, ...cache.data, cached: true, stale: true });
    return res.json({ success: false, configured: true, error: d.error_message || d.status });
  }

  const data = {
    rating:      d.result.rating || 0,
    totalRatings: d.result.user_ratings_total || 0,
    mapsUrl:     d.result.url || '',
    reviews: (d.result.reviews || []).slice(0, 5).map(rv => ({
      author: rv.author_name, rating: rv.rating, text: rv.text,
      relativeTime: rv.relative_time_description, profilePhoto: rv.profile_photo_url,
    })),
  };

  await profileDoc.ref.set({ reviewsCache: { data, fetchedAt: Date.now() } }, { merge: true });
  res.json({ success: true, configured: true, ...data });
}

function genPwd(n = 12) {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghjkmnpqrstuvwxyz';
  const digits = '23456789';
  const special = '@#!$%&*';
  const all = upper + lower + digits + special;
  const pwd = [
    upper[Math.floor(Math.random() * upper.length)],
    lower[Math.floor(Math.random() * lower.length)],
    digits[Math.floor(Math.random() * digits.length)],
    special[Math.floor(Math.random() * special.length)],
  ];
  for (let i = pwd.length; i < n; i++) pwd.push(all[Math.floor(Math.random() * all.length)]);
  for (let i = pwd.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [pwd[i], pwd[j]] = [pwd[j], pwd[i]];
  }
  return pwd.join('');
}

// GET /api/profile/[id]?action=team-list — authentifié, réservé au chef d'équipe (isTeamOwner).
// GET /api/profile/[id]?action=team-prospects — CRM agrégé : tous les prospects
// captués par le chef ET par chacune des cartes de son équipe.
async function getTeamProspects(req, res, leadwaseId) {
  const { profile } = await verifyOwner(req, leadwaseId);
  if (!profile.isTeamOwner) throw new Error('Accès refusé');

  const memberIds = [leadwaseId, ...(Array.isArray(profile.teamMembers) ? profile.teamMembers : [])];
  const [profileDocs, prospectLists] = await Promise.all([
    Promise.all(memberIds.map(id => db.collection('profiles').doc(id).get())),
    Promise.all(memberIds.map(id =>
      db.collection('prospects').where('ownerId', '==', id).orderBy('createdAt', 'desc').limit(200).get()
    )),
  ]);

  const nameMap = {};
  profileDocs.forEach(d => { if (d.exists) nameMap[d.id] = (d.data().firstName || d.id); });

  let prospects = [];
  prospectLists.forEach((snap, i) => {
    const ownerId = memberIds[i];
    snap.docs.forEach(doc => prospects.push({
      id: doc.id, ...(({ unsubToken, ...rest }) => rest)(doc.data()),
      cardOwnerId: ownerId, cardOwnerName: nameMap[ownerId] || ownerId,
    }));
  });
  prospects.sort((a, b) => {
    const ta = a.createdAt?._seconds || (a.createdAt ? new Date(a.createdAt).getTime() / 1000 : 0);
    const tb = b.createdAt?._seconds || (b.createdAt ? new Date(b.createdAt).getTime() / 1000 : 0);
    return tb - ta;
  });

  res.json({ success: true, prospects: prospects.slice(0, 500), teamSize: memberIds.length });
}

// GET /api/profile/[id]?action=team-analytics — statistiques agrégées de visite
// (30 derniers jours) pour le chef et chacune des cartes de son équipe.
async function getTeamAnalytics(req, res, leadwaseId) {
  const { profile } = await verifyOwner(req, leadwaseId);
  if (!profile.isTeamOwner) throw new Error('Accès refusé');

  const memberIds = [leadwaseId, ...(Array.isArray(profile.teamMembers) ? profile.teamMembers : [])];
  const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

  const [profileDocs, visitSnaps] = await Promise.all([
    Promise.all(memberIds.map(id => db.collection('profiles').doc(id).get())),
    Promise.all(memberIds.map(id =>
      db.collection('analytics').doc(id).collection('visits')
        .where('visitedAt', '>=', since).limit(1000).get().catch(() => null)
    )),
  ]);

  const nameMap = {};
  profileDocs.forEach(d => { if (d.exists) nameMap[d.id] = (d.data().firstName || d.id); });

  let totalVisits = 0, totalClicks = 0;
  const perMember = memberIds.map((id, i) => {
    const docs = visitSnaps[i]?.docs || [];
    const views  = docs.filter(d => d.data().type === 'profile_view').length;
    const clicks = docs.length - views;
    totalVisits += views;
    totalClicks += clicks;
    return { leadwaseId: id, name: nameMap[id] || id, views, clicks, total: docs.length };
  }).sort((a, b) => b.total - a.total);

  res.json({ success: true, totalVisits, totalClicks, teamSize: memberIds.length, perMember });
}

// POST /api/profile/[id]?action=buy-extra-card { quantity } — le chef d'équipe achète 1 à 50 cartes
// supplémentaires (au prix négocié à la commande B2B). Retourne un lien de paiement ;
// les cartes ne sont provisionnées qu'après paiement confirmé (webhook).
const EXTRA_CARD_MAX = 50;
async function buyExtraCard(req, res, leadwaseId) {
  const { profile } = await verifyOwner(req, leadwaseId);
  if (!profile.isTeamOwner) throw new Error('Accès refusé');

  const unitPrice = parseInt(profile.pricePerCard, 10);
  if (!unitPrice || unitPrice < 1) {
    return res.status(400).json({ success: false, error: "Prix par carte non défini pour votre équipe. Contactez le support." });
  }
  const rawQty = parseInt((req.body || {}).quantity, 10);
  const quantity = Number.isFinite(rawQty) ? rawQty : 1;
  if (quantity < 1 || quantity > EXTRA_CARD_MAX) {
    return res.status(400).json({ success: false, error: `Quantité invalide (1 à ${EXTRA_CARD_MAX} cartes)` });
  }
  const amount = unitPrice * quantity;

  const orderRef = await db.collection('orders').add({
    cardType: 'b2b_extra', orderContext: 'extra_team_card', parentChefId: leadwaseId,
    firstName: profile.firstName || '', company: profile.company || '', email: profile.email || '',
    quantity, unitPrice, amount, status: 'pending', createdAt: new Date(),
  });
  const payRef = await db.collection('payments').add({
    orderId: orderRef.id, amount, status: 'pending', createdAt: new Date(),
  });
  await orderRef.update({ paymentId: payRef.id });

  // Le paiement proprement dit (choix Mobile Money / carte) se fait ensuite
  // côté client via POST /api/webhook/payment?action=initiate avec ce paymentId.
  res.json({ success: true, paymentId: payRef.id, orderId: orderRef.id, amount, quantity, unitPrice });
}

async function listTeam(req, res, leadwaseId) {
  const { profile } = await verifyOwner(req, leadwaseId);
  if (!profile.isTeamOwner) throw new Error('Accès refusé');

  const memberIds = Array.isArray(profile.teamMembers) ? profile.teamMembers : [];
  const members = [];
  for (const mid of memberIds) {
    const [pDoc, cDoc] = await Promise.all([
      db.collection('profiles').doc(mid).get(),
      db.collection('credentials').doc(mid).get(),
    ]);
    if (!pDoc.exists) continue;
    const p = pDoc.data();
    members.push({
      leadwaseId: mid,
      publicSlug: await ensurePublicSlug(pDoc.ref, p),
      name: p.firstName || '', email: p.email || '', phone: p.phone || '',
      plan: p.plan || 'free',
      password: cDoc.exists ? (cDoc.data().passwordHash || '') : '',
      createdAt: p.createdAt || null,
    });
  }
  res.json({ success: true, members, company: profile.company || '', pricePerCard: parseInt(profile.pricePerCard, 10) || 0, maxExtraCards: EXTRA_CARD_MAX });
}

// POST /api/profile/[id]?action=team-update-member — { memberId, name, email, phone }
async function updateTeamMember(req, res, leadwaseId) {
  const { profile } = await verifyOwner(req, leadwaseId);
  if (!profile.isTeamOwner) throw new Error('Accès refusé');

  const { memberId, name, email, phone } = req.body || {};
  if (!memberId || !(profile.teamMembers || []).includes(memberId)) {
    return res.status(400).json({ success: false, error: 'memberId invalide' });
  }
  await db.collection('profiles').doc(memberId).update({
    firstName: (name  || '').trim().slice(0, 120),
    email:     (email || '').trim().slice(0, 120),
    phone:     (phone || '').trim().slice(0, 40),
    updatedAt: new Date(),
  });
  res.json({ success: true });
}

// POST /api/profile/[id]?action=team-regenerate-password — { memberId }
async function regenerateTeamMemberPassword(req, res, leadwaseId) {
  const { profile } = await verifyOwner(req, leadwaseId);
  if (!profile.isTeamOwner) throw new Error('Accès refusé');

  const { memberId } = req.body || {};
  if (!memberId || !(profile.teamMembers || []).includes(memberId)) {
    return res.status(400).json({ success: false, error: 'memberId invalide' });
  }
  const newPwd = genPwd();
  await db.collection('credentials').doc(memberId).set(
    { leadwaseId: memberId, passwordHash: newPwd, updatedAt: new Date() },
    { merge: true }
  );
  res.json({ success: true, password: newPwd });
}

// ═════════════════════════════════════════════════════════════════════════════
// CRM — helpers communs, documents, marketing (campagnes email), automatisations
// ═════════════════════════════════════════════════════════════════════════════

const SITE_URL = () => process.env.SITE_URL || 'https://leadwase.com';

function tsMillis(v) {
  if (!v) return 0;
  if (typeof v.toMillis === 'function') return v.toMillis();
  if (v._seconds) return v._seconds * 1000;
  const t = new Date(v).getTime();
  return Number.isNaN(t) ? 0 : t;
}

function allowedOwnersOf(profile, leadwaseId) {
  return [leadwaseId, ...(profile.isTeamOwner && Array.isArray(profile.teamMembers) ? profile.teamMembers : [])];
}

function requireCrm(profile) {
  if (profile.plan !== 'business' && !profile.isTeamOwner) throw new Error('Accès refusé');
}

const FIRESTORE_ID_RE = /^[A-Za-z0-9]{1,40}$/;

// Charge un prospect et vérifie que l'utilisateur connecté a le droit d'y toucher.
// Retourne { ref, data } ou { error: { code, message } } (404/400), ou lève 'Accès refusé'.
async function loadOwnedProspect(profile, leadwaseId, prospectId) {
  if (!prospectId || !FIRESTORE_ID_RE.test(String(prospectId))) {
    return { error: { code: 400, message: 'prospectId requis' } };
  }
  const ref = db.collection('prospects').doc(String(prospectId));
  const doc = await ref.get();
  if (!doc.exists) return { error: { code: 404, message: 'Prospect introuvable' } };
  if (!allowedOwnersOf(profile, leadwaseId).includes(doc.data().ownerId)) throw new Error('Accès refusé');
  return { ref, data: doc.data() };
}

function sendError(res, error) {
  return res.status(error.code).json({ success: false, error: error.message });
}

// Réponse d'erreur homogène pour les routes CRM récentes.
function fail(res, e) {
  const m = e?.message || 'Erreur';
  const code = m === 'Accès refusé' ? 403
    : (m === 'Non autorisé' || m.startsWith('Session invalide')) ? 401 : 500;
  if (code === 500) console.error('[crm]', e);
  return res.status(code).json({ success: false, error: code === 500 ? 'Erreur serveur' : m });
}

// ── Réglages CRM par propriétaire (collection crmSettings, jamais exposée publiquement) ──
const DEFAULT_CRM_SETTINGS = {
  autoStatus:       true,
  followUpEnabled:  false,
  followUpDays:     3,
  notifyOwner:      true,
  autoEmail:        false,
  autoEmailSubject: 'Suite à notre échange',
  autoEmailMessage: "Bonjour {{nom}},\n\nJe me permets de revenir vers vous suite à notre échange. Avez-vous eu le temps d'y réfléchir ? Je reste à votre disposition pour toute question.\n\nCordialement",
};

async function getCrmSettings(ownerId) {
  const d = await db.collection('crmSettings').doc(ownerId).get();
  return { ...DEFAULT_CRM_SETTINGS, ...(d.exists ? d.data() : {}) };
}

// Fait avancer automatiquement le statut d'un prospect suite à une action commerciale.
//  - 'contacte' : seulement si le prospect est encore 'nouveau'
//  - 'converti' : depuis n'importe quel statut sauf déjà 'converti'
// Retourne le nouveau statut, ou null si rien n'a changé.
async function autoAdvanceStatus(prospectRef, prospect, target, reason, settingsOverride) {
  try {
    const settings = settingsOverride || await getCrmSettings(prospect.ownerId);
    if (!settings.autoStatus) return null;
    const current = prospect.status || 'nouveau';
    let next = null;
    if (target === 'contacte' && current === 'nouveau') next = 'contacte';
    if (target === 'converti' && current !== 'converti') next = 'converti';
    if (!next) return null;
    const update = { status: next, updatedAt: new Date() };
    if (next === 'converti') update.convertedAt = new Date();
    await prospectRef.update(update);
    await logActivity(prospectRef.id, 'auto',
      `Statut changé automatiquement : ${STATUS_LABELS_FR[current] || 'Nouveau'} → ${STATUS_LABELS_FR[next]} (${reason})`);
    return next;
  } catch (e) {
    console.error('[autoAdvanceStatus]', e.message);
    return null;
  }
}

// ── Documents (contrat, devis signé…) joints à une fiche prospect ─────────────
// Stockage dans Firestore (aucun bucket à configurer) : le fichier est découpé en
// morceaux base64 de ~700 Ko dans prospects/{id}/documents/{docId}/chunks.
const DOC_MAX_BYTES       = 2.5 * 1024 * 1024;   // le plafond Vercel est de 4,5 Mo par requête (base64 = +33 %)
const DOC_CHUNK_CHARS     = 700000;              // < 1 Mio, limite d'un document Firestore
const DOC_MAX_PER_PROSPECT = 20;
const DOC_TYPES = {
  pdf:  'application/pdf',
  png:  'image/png',
  jpg:  'image/jpeg',
  jpeg: 'image/jpeg',
  doc:  'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls:  'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  txt:  'text/plain',
  csv:  'text/csv',
};

function cleanFileName(name) {
  return String(name || '').replace(/[\\/\0\r\n]/g, '_').trim().slice(0, 120);
}

// POST ?action=upload-document { prospectId, name, dataBase64 }
async function uploadDocument(req, res, leadwaseId) {
  const { profile } = await verifyOwner(req, leadwaseId);
  requireCrm(profile);
  const { prospectId, name, dataBase64 } = req.body || {};
  const owned = await loadOwnedProspect(profile, leadwaseId, prospectId);
  if (owned.error) return sendError(res, owned.error);

  const fileName = cleanFileName(name);
  const ext = (fileName.split('.').pop() || '').toLowerCase();
  if (!fileName || !DOC_TYPES[ext]) {
    return res.status(400).json({ success: false, error: 'Format non accepté (PDF, images, Word, Excel, TXT, CSV)' });
  }
  if (typeof dataBase64 !== 'string' || !dataBase64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(dataBase64)) {
    return res.status(400).json({ success: false, error: 'Fichier invalide' });
  }
  const size = Buffer.from(dataBase64, 'base64').length;
  if (!size) return res.status(400).json({ success: false, error: 'Fichier vide' });
  if (size > DOC_MAX_BYTES) {
    return res.status(400).json({ success: false, error: 'Fichier trop volumineux (2,5 Mo maximum)' });
  }

  const metaCol = owned.ref.collection('documents');
  const existing = await metaCol.limit(DOC_MAX_PER_PROSPECT).select().get();
  if (existing.size >= DOC_MAX_PER_PROSPECT) {
    return res.status(400).json({ success: false, error: `${DOC_MAX_PER_PROSPECT} documents maximum par prospect` });
  }

  const docRef = metaCol.doc();
  try {
    const batch = db.batch();
    for (let i = 0, n = 0; i < dataBase64.length; i += DOC_CHUNK_CHARS, n++) {
      batch.set(docRef.collection('chunks').doc(String(n).padStart(4, '0')),
        { i: n, data: dataBase64.slice(i, i + DOC_CHUNK_CHARS) });
    }
    await batch.commit();
    // La fiche n'est écrite qu'une fois tous les morceaux enregistrés : jamais de fichier incomplet listé.
    await docRef.set({ name: fileName, mime: DOC_TYPES[ext], size, uploadedBy: leadwaseId, createdAt: new Date() });
  } catch (e) {
    await db.recursiveDelete(docRef).catch(() => {});
    throw e;
  }
  await logActivity(owned.ref.id, 'document', `Document ajouté : ${fileName}`);
  res.json({ success: true, document: { id: docRef.id, name: fileName, mime: DOC_TYPES[ext], size } });
}

// GET ?action=list-documents&prospectId=xxx
async function listDocuments(req, res, leadwaseId) {
  const { profile } = await verifyOwner(req, leadwaseId);
  requireCrm(profile);
  const owned = await loadOwnedProspect(profile, leadwaseId, req.query.prospectId);
  if (owned.error) return sendError(res, owned.error);
  const snap = await owned.ref.collection('documents').orderBy('createdAt', 'desc').limit(DOC_MAX_PER_PROSPECT).get();
  res.json({ success: true, documents: snap.docs.map(d => ({ id: d.id, ...d.data() })) });
}

// GET ?action=download-document&prospectId=xxx&documentId=yyy
async function downloadDocument(req, res, leadwaseId) {
  const { profile } = await verifyOwner(req, leadwaseId);
  requireCrm(profile);
  const owned = await loadOwnedProspect(profile, leadwaseId, req.query.prospectId);
  if (owned.error) return sendError(res, owned.error);
  const documentId = String(req.query.documentId || '');
  if (!FIRESTORE_ID_RE.test(documentId)) return res.status(400).json({ success: false, error: 'documentId requis' });

  const docRef = owned.ref.collection('documents').doc(documentId);
  const meta = await docRef.get();
  if (!meta.exists) return res.status(404).json({ success: false, error: 'Document introuvable' });
  const chunks = await docRef.collection('chunks').orderBy('i').get();
  const dataBase64 = chunks.docs.map(c => c.data().data).join('');
  res.json({ success: true, name: meta.data().name, mime: meta.data().mime, dataBase64 });
}

// POST ?action=delete-document { prospectId, documentId }
async function deleteDocument(req, res, leadwaseId) {
  const { profile } = await verifyOwner(req, leadwaseId);
  requireCrm(profile);
  const { prospectId, documentId } = req.body || {};
  const owned = await loadOwnedProspect(profile, leadwaseId, prospectId);
  if (owned.error) return sendError(res, owned.error);
  if (!FIRESTORE_ID_RE.test(String(documentId || ''))) {
    return res.status(400).json({ success: false, error: 'documentId requis' });
  }
  const docRef = owned.ref.collection('documents').doc(String(documentId));
  const meta = await docRef.get();
  if (!meta.exists) return res.json({ success: true });
  const fileName = meta.data().name;
  await db.recursiveDelete(docRef);
  await logActivity(owned.ref.id, 'document', `Document supprimé : ${fileName}`);
  res.json({ success: true });
}

// ── Marketing : campagnes email vers une sélection de prospects ───────────────
const CAMPAIGN_MAX_PER_SEND = 50;
const CAMPAIGN_MAX_PER_DAY  = 200;   // reste sous le plafond d'envoi quotidien du forfait Brevo gratuit
const EMAIL_RE = /^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+$/;

async function ensureUnsubToken(ref, prospect) {
  if (prospect.unsubToken) return prospect.unsubToken;
  const token = crypto.randomBytes(16).toString('hex');
  await ref.update({ unsubToken: token });
  prospect.unsubToken = token;
  return token;
}

function unsubscribeUrl(ownerId, prospectId, token) {
  return `${SITE_URL()}/api/profile/${encodeURIComponent(ownerId)}?action=unsubscribe&p=${encodeURIComponent(prospectId)}&t=${token}`;
}

function personalize(text, prospect) {
  return String(text).replace(/\{\{\s*nom\s*\}\}/gi, () => prospect.name || '');
}

function senderLabel(profile) {
  const raw = profile.firstName
    ? `${profile.firstName}${profile.company ? ' — ' + profile.company : ''}`
    : (profile.company || 'LeadWase');
  return raw.replace(/["<>\r\n]/g, '').slice(0, 60) || 'LeadWase';
}

// POST ?action=send-campaign { prospectIds: [], subject, message }
async function sendCampaign(req, res, leadwaseId) {
  const { profile } = await verifyOwner(req, leadwaseId);
  requireCrm(profile);

  const { prospectIds, subject, message } = req.body || {};
  const cleanSubject = String(subject || '').trim().slice(0, 150);
  const cleanMessage = String(message || '').trim().slice(0, 5000);
  if (!cleanSubject || !cleanMessage) {
    return res.status(400).json({ success: false, error: 'Objet et message requis' });
  }
  const ids = Array.isArray(prospectIds)
    ? [...new Set(prospectIds.map(String).filter(id => FIRESTORE_ID_RE.test(id)))] : [];
  if (!ids.length) return res.status(400).json({ success: false, error: 'Sélectionnez au moins un prospect' });
  if (ids.length > CAMPAIGN_MAX_PER_SEND) {
    return res.status(400).json({ success: false, error: `${CAMPAIGN_MAX_PER_SEND} destinataires maximum par envoi` });
  }
  if (!profile.email || !EMAIL_RE.test(profile.email)) {
    return res.status(400).json({ success: false, error: "Ajoutez une adresse email à votre profil : elle sert d'adresse de réponse pour vos prospects." });
  }

  const allowed = allowedOwnersOf(profile, leadwaseId);
  const docs = await db.getAll(...ids.map(id => db.collection('prospects').doc(id)));
  const skipped = { notFound: 0, noEmail: 0, unsubscribed: 0 };
  const targets = [];
  docs.forEach(d => {
    if (!d.exists || !allowed.includes(d.data().ownerId)) { skipped.notFound++; return; }
    const p = d.data();
    if (p.unsubscribed) { skipped.unsubscribed++; return; }
    if (!p.email || !EMAIL_RE.test(p.email)) { skipped.noEmail++; return; }
    targets.push({ ref: d.ref, id: d.id, p });
  });
  if (!targets.length) {
    return res.status(400).json({ success: false, error: 'Aucun destinataire valide (email manquant, désabonné ou introuvable)', skipped });
  }

  const settings = await getCrmSettings(leadwaseId);
  const today = new Date().toISOString().slice(0, 10);
  const usedToday = settings.campaignDay === today ? (settings.campaignCount || 0) : 0;
  if (usedToday + targets.length > CAMPAIGN_MAX_PER_DAY) {
    return res.status(400).json({ success: false,
      error: `Limite quotidienne de ${CAMPAIGN_MAX_PER_DAY} emails : il vous en reste ${Math.max(0, CAMPAIGN_MAX_PER_DAY - usedToday)} aujourd'hui.` });
  }

  const { sendCampaignMail } = await import('../../lib/brevo.js');
  const senderName = senderLabel(profile);
  let sent = 0, failed = 0, firstError = '';
  for (let i = 0; i < targets.length; i += 10) {
    const results = await Promise.allSettled(targets.slice(i, i + 10).map(async t => {
      const token = await ensureUnsubToken(t.ref, t.p);
      await sendCampaignMail({
        to: t.p.email, subject: cleanSubject, text: personalize(cleanMessage, t.p),
        senderName, replyTo: profile.email,
        unsubscribeUrl: unsubscribeUrl(t.p.ownerId, t.id, token),
      });
      // L'email est parti : les étapes suivantes ne doivent jamais le faire compter comme un échec.
      try {
        await logActivity(t.id, 'email', `Email envoyé : « ${cleanSubject} »`);
        await autoAdvanceStatus(t.ref, t.p, 'contacte', 'email envoyé', settings);
      } catch (e) { console.error('[sendCampaign] post-envoi', e.message); }
    }));
    results.forEach(r => {
      if (r.status === 'fulfilled') sent++;
      else { failed++; if (!firstError) firstError = r.reason?.message || 'Erreur inconnue'; }
    });
  }

  await db.collection('crmSettings').doc(leadwaseId).set({ campaignDay: today, campaignCount: usedToday + sent }, { merge: true });
  await db.collection('campaigns').add({
    ownerId: leadwaseId, subject: cleanSubject, message: cleanMessage,
    targeted: targets.length, sent, failed, skipped, createdAt: new Date(),
  });
  res.json({ success: true, sent, failed, skipped, error: failed ? firstError : undefined });
}

// GET ?action=list-campaigns
async function listCampaigns(req, res, leadwaseId) {
  const { profile } = await verifyOwner(req, leadwaseId);
  requireCrm(profile);
  const snap = await db.collection('campaigns').where('ownerId', '==', leadwaseId).limit(100).get();
  const campaigns = snap.docs
    .map(d => { const c = d.data(); return { id: d.id, subject: c.subject, targeted: c.targeted, sent: c.sent, failed: c.failed, createdAt: c.createdAt }; })
    .sort((a, b) => tsMillis(b.createdAt) - tsMillis(a.createdAt))
    .slice(0, 30);
  res.json({ success: true, campaigns });
}

// GET ?action=unsubscribe&p=<prospectId>&t=<token> — public, lien présent dans chaque email.
async function unsubscribeProspect(req, res, leadwaseId) {
  const page = (title, body) => `<!DOCTYPE html><html lang="fr"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title></head><body style="font-family:Georgia,serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#f9f9f7"><div style="max-width:420px;padding:32px;text-align:center"><h2 style="color:#0a0a0a">${title}</h2><p style="color:#555;line-height:1.6">${body}</p></div></body></html>`;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');

  const p = String(req.query.p || ''), t = String(req.query.t || '');
  if (!FIRESTORE_ID_RE.test(p) || !/^[a-f0-9]{32}$/.test(t)) {
    return res.status(400).send(page('Lien invalide', "Ce lien de désabonnement n'est pas valide."));
  }
  const ref = db.collection('prospects').doc(p);
  const doc = await ref.get();
  const data = doc.exists ? doc.data() : null;
  const ok = data && data.ownerId === leadwaseId && data.unsubToken &&
    data.unsubToken.length === t.length &&
    crypto.timingSafeEqual(Buffer.from(data.unsubToken), Buffer.from(t));
  if (!ok) return res.status(400).send(page('Lien invalide', "Ce lien de désabonnement n'est pas valide."));

  if (!data.unsubscribed) {
    await ref.update({ unsubscribed: true, unsubscribedAt: new Date() });
    await logActivity(p, 'system', 'Le prospect s\u2019est désabonné des emails');
  }
  res.status(200).send(page('Désabonnement confirmé', 'Vous ne recevrez plus d\u2019emails de cet expéditeur. Merci.'));
}

// ── Automatisations ───────────────────────────────────────────────────────────
const FOLLOWUP_MAX_PER_OWNER = 50;

// GET ?action=get-automations
async function getAutomations(req, res, leadwaseId) {
  const { profile } = await verifyOwner(req, leadwaseId);
  requireCrm(profile);
  const s = await getCrmSettings(leadwaseId);
  res.json({ success: true, settings: {
    autoStatus: !!s.autoStatus, followUpEnabled: !!s.followUpEnabled, followUpDays: s.followUpDays,
    notifyOwner: !!s.notifyOwner, autoEmail: !!s.autoEmail,
    autoEmailSubject: s.autoEmailSubject, autoEmailMessage: s.autoEmailMessage,
  }});
}

// POST ?action=save-automations { autoStatus, followUpEnabled, followUpDays, notifyOwner, autoEmail, autoEmailSubject, autoEmailMessage }
async function saveAutomations(req, res, leadwaseId) {
  const { profile } = await verifyOwner(req, leadwaseId);
  requireCrm(profile);
  const b = req.body || {};
  const days = parseInt(b.followUpDays, 10);
  const next = {
    autoStatus:       !!b.autoStatus,
    followUpEnabled:  !!b.followUpEnabled,
    followUpDays:     Math.min(60, Math.max(1, Number.isFinite(days) ? days : DEFAULT_CRM_SETTINGS.followUpDays)),
    notifyOwner:      !!b.notifyOwner,
    autoEmail:        !!b.autoEmail,
    autoEmailSubject: String(b.autoEmailSubject || '').trim().slice(0, 150) || DEFAULT_CRM_SETTINGS.autoEmailSubject,
    autoEmailMessage: String(b.autoEmailMessage || '').trim().slice(0, 3000) || DEFAULT_CRM_SETTINGS.autoEmailMessage,
    updatedAt:        new Date(),
  };
  if (next.autoEmail && (!profile.email || !EMAIL_RE.test(profile.email))) {
    return res.status(400).json({ success: false, error: "Ajoutez une adresse email à votre profil avant d'activer l'email de relance automatique (elle sert d'adresse de réponse)." });
  }
  await db.collection('crmSettings').doc(leadwaseId).set(next, { merge: true });
  res.json({ success: true });
}

// Relance les prospects restés « Nouveau » depuis plus de N jours pour un propriétaire :
// tâche de relance + (option) email au prospect + (option) email récapitulatif au propriétaire.
async function processOwnerAutomations(ownerId, settings) {
  const days = Math.min(60, Math.max(1, parseInt(settings.followUpDays, 10) || 3));
  const cutoff = Date.now() - days * 86400000;
  const snap = await db.collection('prospects')
    .where('ownerId', '==', ownerId).orderBy('createdAt', 'desc').limit(500).get();
  const due = snap.docs.filter(d => {
    const p = d.data();
    const created = tsMillis(p.createdAt);
    return (p.status || 'nouveau') === 'nouveau' && !p.autoFollowUpAt && created && created <= cutoff;
  }).slice(0, FOLLOWUP_MAX_PER_OWNER);
  if (!due.length) return { followUps: 0, emailsSent: 0 };

  const ownerDoc = await db.collection('profiles').doc(ownerId).get();
  const owner = ownerDoc.exists ? ownerDoc.data() : {};
  const today = new Date().toISOString().slice(0, 10);
  const canEmail = settings.autoEmail && owner.email && EMAIL_RE.test(owner.email);
  let sendCampaignMail = null;
  if (canEmail) ({ sendCampaignMail } = await import('../../lib/brevo.js'));

  const items = [];
  let emailsSent = 0;
  for (const d of due) {
    const p = d.data();
    const waitedDays = Math.max(days, Math.floor((Date.now() - tsMillis(p.createdAt)) / 86400000));
    await db.collection('tasks').add({
      ownerId, title: `Relancer ${p.name || 'ce prospect'}`.slice(0, 200), dueDate: today,
      prospectId: d.id, prospectName: p.name || '', done: false, auto: true, createdAt: new Date(),
    });
    await d.ref.update({ autoFollowUpAt: new Date() });
    await logActivity(d.id, 'auto', `Relance automatique : tâche créée (prospect resté « Nouveau » depuis ${waitedDays} jours)`);
    items.push({ name: p.name || '—', days: waitedDays });

    if (canEmail && p.email && EMAIL_RE.test(p.email) && !p.unsubscribed) {
      try {
        const token = await ensureUnsubToken(d.ref, p);
        await sendCampaignMail({
          to: p.email, subject: settings.autoEmailSubject, text: personalize(settings.autoEmailMessage, p),
          senderName: senderLabel(owner), replyTo: owner.email,
          unsubscribeUrl: unsubscribeUrl(ownerId, d.id, token),
        });
        emailsSent++;
        await logActivity(d.id, 'email', `Email de relance automatique envoyé : « ${settings.autoEmailSubject} »`);
        await autoAdvanceStatus(d.ref, p, 'contacte', 'relance automatique envoyée', settings);
      } catch (e) { console.error('[automations] email prospect', e.message); }
    }
  }

  if (settings.notifyOwner && owner.email && EMAIL_RE.test(owner.email)) {
    try {
      const { notifyOwnerFollowUps } = await import('../../lib/brevo.js');
      await notifyOwnerFollowUps({ ownerEmail: owner.email, ownerName: owner.firstName || '', items, emailsSent });
    } catch (e) { console.error('[automations] email propriétaire', e.message); }
  }
  return { followUps: items.length, emailsSent };
}

// GET (cron Vercel, en-tête Authorization: Bearer CRON_SECRET) ou POST (propriétaire connecté,
// bouton « Lancer maintenant ») ?action=run-automations
async function runAutomations(req, res, leadwaseId) {
  const secret = process.env.CRON_SECRET;
  const authHeader = String(req.headers.authorization || '');
  const expected = secret ? `Bearer ${secret}` : null;
  const isCron = expected && authHeader.length === expected.length &&
    crypto.timingSafeEqual(Buffer.from(authHeader), Buffer.from(expected));

  if (isCron) {
    const snap = await db.collection('crmSettings').where('followUpEnabled', '==', true).get();
    let followUps = 0, emailsSent = 0, errors = 0;
    for (const d of snap.docs) {
      try {
        const r = await processOwnerAutomations(d.id, { ...DEFAULT_CRM_SETTINGS, ...d.data() });
        followUps += r.followUps; emailsSent += r.emailsSent;
      } catch (e) { errors++; console.error('[automations] propriétaire', d.id, e.message); }
    }
    const [ambassadorRewards, ambassadorSync, ambassadorReferrals] = await Promise.all([
      releaseDueCommissions(), syncPaidSubscriptionRewards(), syncPaidOrderReferrals(),
    ]);
    return res.json({ success: true, owners: snap.size, followUps, emailsSent, errors, ambassadorRewards, ambassadorSync, ambassadorReferrals });
  }

  const { profile } = await verifyOwner(req, leadwaseId);
  requireCrm(profile);
  const settings = await getCrmSettings(leadwaseId);
  if (!settings.followUpEnabled) {
    return res.status(400).json({ success: false, error: "Activez d'abord la relance automatique (et enregistrez) avant de la lancer." });
  }
  const r = await processOwnerAutomations(leadwaseId, settings);
  res.json({ success: true, ...r });
}

// ═════════════════════════════════════════════════════════════════════════════
// Sécurité : lien public opaque, profil public filtré, suivi, activation de compte
// ═════════════════════════════════════════════════════════════════════════════

// ── Identifiant public opaque (URL /p/<slug>) ────────────────────────────────
// L'identifiant de connexion (LW-xxxxx) ne doit jamais apparaître dans une URL publique :
// il sert aussi à se connecter. Chaque profil reçoit un slug aléatoire non devinable.
const SLUG_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
const SLUG_RE = /^[a-z2-9]{12}$/;
function randomSlug() {
  const bytes = crypto.randomBytes(12);
  let s = '';
  for (const b of bytes) s += SLUG_ALPHABET[b % SLUG_ALPHABET.length];
  return s;
}
async function ensurePublicSlug(docRef, data) {
  if (data.publicSlug && SLUG_RE.test(data.publicSlug)) return data.publicSlug;
  for (let i = 0; i < 5; i++) {
    const slug = randomSlug();
    const clash = await db.collection('profiles').where('publicSlug', '==', slug).limit(1).get();
    if (clash.empty) { await docRef.update({ publicSlug: slug }); return slug; }
  }
  throw new Error('Impossible de générer le lien public');
}

// Liste blanche : seuls ces champs sont visibles publiquement. Tout le reste (leadwaseId,
// firebaseUid, loginEmail, teamMembers, pricePerCard, parentLeadwaseId, teamOrderId…) reste privé.
const PUBLIC_PROFILE_FIELDS = [
  'firstName', 'lastName', 'jobTitle', 'company', 'phone', 'email', 'website', 'bio', 'photoURL', 'whatsapp',
  'linkedin', 'instagram', 'twitter', 'facebook', 'youtube', 'tiktok',
  'location', 'locationLat', 'locationLng', 'rdvLabel', 'rdvLink', 'googleReview', 'googlePlaceId',
  'contactActive', 'contactFields', 'contactMessage', 'plan',
];
function toPublicProfile(data) {
  const out = {};
  for (const k of PUBLIC_PROFILE_FIELDS) if (data[k] !== undefined) out[k] = data[k];
  // Bio riche : toujours nettoyée côté serveur (liste blanche), quoi qu'il y ait en base.
  if (typeof data.bio === 'string') { out.bio = renderBio(data.bio); out.bioText = bioToText(data.bio); }
  // Thème : uniquement des couleurs hexadécimales connues (jamais de CSS libre).
  out.theme = sanitizeTheme(data.theme);
  return out;
}

// Retrouve un profil par id de document, champ leadwaseId, ou email de connexion interne.
async function findProfileDoc(leadwaseId) {
  let doc = await db.collection('profiles').doc(leadwaseId).get();
  if (doc.exists) return doc;
  let q = await db.collection('profiles').where('leadwaseId', '==', leadwaseId).limit(1).get();
  if (!q.empty) return q.docs[0];
  q = await db.collection('profiles').where('loginEmail', '==', `${leadwaseId.toLowerCase()}@leadwase.internal`).limit(1).get();
  return q.empty ? null : q.docs[0];
}

// POST ?action=track { type, visitorId, source } — suivi des visites/clics (public, limité en débit).
// Remplace l'écriture directe du navigateur dans Firestore : les règles peuvent donc l'interdire.
async function trackEvent(req, res, leadwaseId) {
  if (await limitOrReject(req, res, 'track:' + leadwaseId, 400, 600)) return;
  const { type, visitorId, source, via } = req.body || {};
  if (!/^(profile_view|vcard_download|click_[a-z_]{2,36})$/.test(String(type || ''))) {
    return res.status(400).json({ success: false, error: 'Événement invalide' });
  }
  const snap = await db.collection('profiles').doc(leadwaseId).get();
  if (!snap.exists) return res.status(404).json({ success: false, error: 'Profil introuvable' });
  const ua = String(req.headers['user-agent'] || '');
  await db.collection('analytics').doc(leadwaseId).collection('visits').add({
    visitedAt: new Date(),
    type,
    device:    /Mobile|Tablet|iPhone|iPad|Android/i.test(ua) ? 'Mobile' : 'Desktop',
    source:    String(source || 'Direct').replace(/[^a-zA-Z0-9.\-]/g, '').slice(0, 80) || 'Direct',
    via:       via === 'scan' ? 'scan' : 'lien',
    country:   'Inconnu',
    visitorId: /^vis_[a-z0-9]{6,20}$/.test(String(visitorId || '')) ? visitorId : 'inconnu',
  });
  res.json({ success: true });
}

// GET ?action=public-link — lien public opaque du propriétaire connecté.
async function getPublicLink(req, res, leadwaseId) {
  const { profile, profileDoc } = await verifyOwner(req, leadwaseId);
  const slug = await ensurePublicSlug(profileDoc.ref, profile);
  res.json({ success: true, slug, url: `${SITE_URL()}/p/${slug}` });
}

// POST ?action=activate-account { password } — première connexion d'une carte neuve.
// Avant : le navigateur créait lui-même le compte avec n'importe quel mot de passe (prise de contrôle
// possible d'une carte non activée par quiconque connaissait son identifiant). Désormais le serveur
// vérifie le mot de passe initial remis au client avant de créer le compte.
async function activateAccount(req, res, leadwaseId) {
  const GENERIC = 'Identifiant ou mot de passe incorrect.';
  if (await limitOrReject(req, res, 'activate-ip', 20, 900)) return;
  if (await limitOrReject(req, res, 'activate:' + leadwaseId, 6, 900)) return;
  const password = (req.body || {}).password;
  if (typeof password !== 'string' || !password || password.length > 128) {
    return res.status(401).json({ success: false, error: GENERIC });
  }
  const [credDoc, profDoc] = await Promise.all([
    db.collection('credentials').doc(leadwaseId).get(),
    db.collection('profiles').doc(leadwaseId).get(),
  ]);
  const stored = credDoc.exists ? credDoc.data().passwordHash : null;
  const sha = (v) => crypto.createHash('sha256').update(String(v)).digest();
  const matches = typeof stored === 'string' && stored.length > 0 && crypto.timingSafeEqual(sha(stored), sha(password));
  if (!credDoc.exists || !profDoc.exists || !matches) return res.status(401).json({ success: false, error: GENERIC });
  if (profDoc.data().disabled) {
    return res.status(403).json({ success: false, error: 'Ce compte a été désactivé. Contactez le support LeadWase.' });
  }

  const email = `${leadwaseId.toLowerCase()}@leadwase.internal`;
  const adminAuth = getAuth();
  let user, created = false;
  try {
    user = await adminAuth.getUserByEmail(email);
  } catch (e) {
    if (e.code !== 'auth/user-not-found') throw e;
    user = await adminAuth.createUser({ email, password, emailVerified: true });
    created = true;
  }
  if (!profDoc.data().firebaseUid) await profDoc.ref.update({ firebaseUid: user.uid });
  await db.collection('users').doc(user.uid).set(
    { leadwaseId, plan: profDoc.data().plan || 'free', role: 'user', createdAt: new Date() }, { merge: true });
  res.json({ success: true, created });
}

// POST ?action=password-changed — appelé après un changement de mot de passe réussi :
// le mot de passe initial (stocké pour la remise des identifiants) est effacé de la base.
async function passwordChanged(req, res, leadwaseId) {
  await verifyOwner(req, leadwaseId);
  await db.collection('credentials').doc(leadwaseId).set(
    { passwordHash: null, passwordChangedAt: new Date() }, { merge: true });
  res.json({ success: true });
}

// POST ?action=request-team-quote { quantity } — le chef d'équipe sans prix négocié demande un devis.
async function requestTeamQuote(req, res, leadwaseId) {
  const { profile } = await verifyOwner(req, leadwaseId);
  if (!profile.isTeamOwner) throw new Error('Accès refusé');
  if (await limitOrReject(req, res, 'team-quote:' + leadwaseId, 3, 86400)) return;
  const rawQty = parseInt((req.body || {}).quantity, 10);
  const quantity = Number.isFinite(rawQty) ? Math.min(Math.max(rawQty, 1), EXTRA_CARD_MAX) : 1;
  const name = [profile.firstName, profile.lastName].filter(Boolean).join(' ') || profile.company || leadwaseId;
  const ref = await db.collection('orders').add({
    cardType: 'b2b', status: 'b2b_pending', teamQuoteFor: leadwaseId,
    firstName: profile.firstName || '', lastName: profile.lastName || '', company: profile.company || '',
    email: profile.email || '', phone: profile.phone || '', quantity: String(quantity),
    description: `Demande de devis — ${quantity} carte(s) supplémentaire(s) pour l'équipe existante (${leadwaseId})`,
    createdAt: new Date(),
  });
  try {
    const { notifyAdminB2BRequest } = await import('../../lib/brevo.js');
    await notifyAdminB2BRequest({ orderId: ref.id, company: profile.company || name, name, email: profile.email || '',
      phone: profile.phone || '', quantity, description: `Cartes supplémentaires pour l'équipe ${leadwaseId}` });
  } catch (e) { console.error('[team-quote] email admin :', e.message); }
  res.json({ success: true });
}

async function verifyAmbassadorUser(req) {
  const token = (req.headers.authorization || '').split('Bearer ')[1];
  if (!token) throw new Error('Non autorisé');
  try { return await getAuth().verifyIdToken(token); }
  catch { throw new Error('Non autorisé'); }
}

async function findAmbassadorProfile(uid) {
  const snap = await db.collection('profiles').where('firebaseUid', '==', uid).limit(1).get();
  return snap.empty ? null : snap.docs[0].data();
}

async function ambassadorDashboard(req, res) {
  const user = await verifyAmbassadorUser(req);
  const ref = db.collection('ambassadors').doc(user.uid);
  const ambassadorDoc = await ref.get();
  if (!ambassadorDoc.exists) return res.json({ success: true, enrolled: false });
  const ambassador = ambassadorDoc.data();
  const [commissions, payouts, clips] = await Promise.all([
    db.collection('ambassadorCommissions').where('ownerUid', '==', user.uid).limit(500).get(),
    db.collection('ambassadorPayouts').where('ownerUid', '==', user.uid).limit(100).get(),
    db.collection('ambassadorClips').where('ownerUid', '==', user.uid).limit(100).get(),
  ]);
  const commissionRows = commissions.docs.map(d => ({ id: d.id, ...d.data() }));
  const totals = commissionRows.reduce((sum, item) => {
    if (item.status === 'pending') sum.pending += Number(item.amount) || 0;
    if (item.status === 'available') sum.available += Number(item.amount) || 0;
    if (item.status !== 'void') sum.earned += Number(item.amount) || 0;
    return sum;
  }, { pending: 0, available: 0, earned: 0 });
  const activeAt = eligibleAt(ambassador);
  return res.json({
    success: true,
    enrolled: true,
    ambassador: {
      referralCode: ambassador.referralCode,
      ambassadorType: ambassador.ambassadorType,
      status: ambassador.status,
      contractAcceptedAt: ambassador.contractAcceptedAt,
      activeAt,
      clicks: ambassador.clicks || 0,
      registrations: ambassador.registrations || 0,
      conversions: ambassador.conversions || 0,
      region: ambassador.region || 'africa',
      payoutPhone: ambassador.payoutPhone || '',
      bankIban: ambassador.bankIban || '',
      bankName: ambassador.bankName || '',
    },
    totals,
    commissions: commissionRows.sort((a, b) => new Date(b.createdAt?._seconds ? b.createdAt._seconds * 1000 : b.createdAt) - new Date(a.createdAt?._seconds ? a.createdAt._seconds * 1000 : a.createdAt)).slice(0, 100),
    payouts: payouts.docs.map(d => ({ id: d.id, ...d.data() })),
    clips: clips.docs.map(d => ({ id: d.id, ...d.data() })),
  });
}

async function acceptAmbassadorContract(req, res) {
  const user = await verifyAmbassadorUser(req);
  if (await limitOrReject(req, res, `ambassador-enroll:${user.uid}`, 5, 3600)) return;
  if (req.body?.accepted !== true || req.body?.contractVersion !== '2026-12-12-v1') {
    return res.status(400).json({ success: false, error: 'Le contrat doit être lu et accepté.' });
  }
  const ref = db.collection('ambassadors').doc(user.uid);
  const existing = await ref.get();
  if (existing.exists) return res.json({ success: true, alreadyEnrolled: true });

  const profile = await findAmbassadorProfile(user.uid);
  const referralCode = await createReferralCode();
  const region = req.body.region === 'europe' ? 'europe' : 'africa';
  const bankIban = String(req.body.bankIban || '').trim().replace(/\s+/g, '').toUpperCase().slice(0, 34);
  const bankName = String(req.body.bankName || '').trim().slice(0, 100);
  const payoutPhone = String(req.body.payoutPhone || '').trim().slice(0, 40);
  const browserId = String(req.body.browserId || '').trim();
  if (region === 'europe' && (!bankIban || !bankName)) {
    return res.status(400).json({ success: false, error: 'Un IBAN et le nom de la banque sont requis pour les paiements en Europe.' });
  }
  if (region === 'europe' && !/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(bankIban)) {
    return res.status(400).json({ success: false, error: 'Format IBAN invalide.' });
  }
  if (region !== 'europe' && !payoutPhone && !profile?.phone) {
    return res.status(400).json({ success: false, error: 'Un numéro Mobile Money est requis.' });
  }
  const createdAt = new Date();
  await ref.create({
    ownerUid: user.uid,
    email: String(profile?.email || user.email || '').trim().slice(0, 160),
    phone: String(profile?.phone || payoutPhone).trim().slice(0, 40),
    displayName: String(user.name || [profile?.firstName, profile?.lastName].filter(Boolean).join(' ') || '').trim().slice(0, 120),
    ambassadorType: profile ? 'client' : 'non_client',
    region, bankIban, bankName, payoutPhone,
    referralCode, status: 'active', clicks: 0, registrations: 0, conversions: 0,
    ...( /^[A-Za-z0-9-]{16,80}$/.test(browserId)
      ? { browserIdHash: crypto.createHash('sha256').update(browserId).digest('hex') }
      : {}),
    contractAccepted: true, contractVersion: '2026-12-12-v1',
    contractAcceptedAt: createdAt, createdAt, updatedAt: createdAt,
  });
  return res.json({ success: true, activeAt: new Date(createdAt.getTime() + 7 * 86400000) });
}

async function trackReferralClick(req, res, code) {
  if (req.method !== 'POST') return res.status(405).end();
  if (await limitOrReject(req, res, 'ambassador-click', 120, 3600)) return;
  const ambassadorDoc = await findAmbassadorByCode(code);
  if (!ambassadorDoc || ambassadorDoc.data().status !== 'active') {
    return res.status(404).json({ success: false, error: 'Lien de parrainage invalide.' });
  }
  const activeAt = eligibleAt(ambassadorDoc.data());
  if (!activeAt || activeAt > new Date()) return res.status(404).json({ success: false, error: 'Lien de parrainage indisponible.' });
  await ambassadorDoc.ref.update({ clicks: FieldValue.increment(1), updatedAt: new Date() });
  return res.json({ success: true });
}

async function requestAmbassadorPayout(req, res) {
  const user = await verifyAmbassadorUser(req);
  if (await limitOrReject(req, res, `ambassador-payout:${user.uid}`, 5, 86400)) return;
  const ambassadorRef = db.collection('ambassadors').doc(user.uid);
  const ambassadorDoc = await ambassadorRef.get();
  if (!ambassadorDoc.exists || ambassadorDoc.data().status !== 'active') {
    return res.status(403).json({ success: false, error: 'Espace ambassadeur inactif.' });
  }
  const ambassador = ambassadorDoc.data();
  const payoutPhone = String(req.body?.payoutPhone || ambassador.payoutPhone || '').trim().slice(0, 40);
  const bankIban = String(req.body?.bankIban || ambassador.bankIban || '').trim().replace(/\s+/g, '').toUpperCase().slice(0, 34);
  const bankName = String(req.body?.bankName || ambassador.bankName || '').trim().slice(0, 100);
  if (ambassador.region === 'europe' ? (!bankIban || !bankName) : !payoutPhone) {
    return res.status(400).json({ success: false, error: 'Renseignez un moyen de paiement valide avant de demander un retrait.' });
  }
  if (ambassador.region === 'europe' && !/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(bankIban)) {
    return res.status(400).json({ success: false, error: 'Format IBAN invalide.' });
  }

  const availableQuery = await db.collection('ambassadorCommissions')
    .where('ownerUid', '==', user.uid).where('status', '==', 'available').limit(400).get();
  if (!availableQuery.size) return res.status(400).json({ success: false, error: 'Aucun solde disponible au retrait.' });
  const payoutRef = db.collection('ambassadorPayouts').doc();
  const requestedAt = new Date();
  let amount = 0;
  await db.runTransaction(async tx => {
    const docs = await Promise.all(availableQuery.docs.map(d => tx.get(d.ref)));
    const available = docs.filter(d => d.exists && d.data().status === 'available');
    amount = available.reduce((sum, d) => sum + (Number(d.data().amount) || 0), 0);
    if (amount < 1000) throw new Error('Le seuil minimum de retrait est de 1 000 FCFA.');
    const commissionIds = available.map(d => d.id);
    tx.create(payoutRef, {
      ownerUid: user.uid, amount, status: 'pending', commissionIds,
      payoutMethod: ambassador.region === 'europe' ? 'bank_transfer' : 'mobile_money',
      payoutPhone: ambassador.region === 'europe' ? '' : payoutPhone,
      bankIban: ambassador.region === 'europe' ? bankIban : '',
      bankName: ambassador.region === 'europe' ? bankName : '',
      requestedAt,
    });
    for (const commission of available) {
      tx.update(commission.ref, { status: 'requested', payoutId: payoutRef.id });
    }
    tx.update(ambassadorRef, { payoutPhone, bankIban, bankName, updatedAt: requestedAt });
  });
  return res.json({ success: true, payoutId: payoutRef.id, amount });
}

const CLIP_HOSTS = new Set(['tiktok.com', 'www.tiktok.com', 'instagram.com', 'www.instagram.com',
  'facebook.com', 'www.facebook.com', 'youtube.com', 'www.youtube.com', 'youtu.be']);
function isPublicVideoUrl(value) {
  try {
    const url = new URL(String(value || ''));
    return url.protocol === 'https:' && CLIP_HOSTS.has(url.hostname.toLowerCase());
  } catch { return false; }
}

async function submitAmbassadorClip(req, res) {
  const user = await verifyAmbassadorUser(req);
  const ambassador = await db.collection('ambassadors').doc(user.uid).get();
  if (!ambassador.exists || !eligibleAt(ambassador.data()) || eligibleAt(ambassador.data()) > new Date()) {
    return res.status(403).json({ success: false, error: 'Votre espace ambassadeur n’est pas encore actif.' });
  }
  const url = String(req.body?.previewUrl || '').trim().slice(0, 500);
  const title = String(req.body?.title || '').trim().slice(0, 120);
  if (!isPublicVideoUrl(url) || !title) return res.status(400).json({ success: false, error: 'Un titre et un lien public TikTok, Instagram, Facebook ou YouTube sont requis.' });
  const ref = await db.collection('ambassadorClips').add({
    ownerUid: user.uid, title, previewUrl: url, status: 'pending_review',
    submittedAt: new Date(), validatedViews: 0, paidViews: 0, ratePerThousand: 500, viewCap: 50000,
  });
  return res.json({ success: true, clipId: ref.id });
}

async function publishAmbassadorClip(req, res) {
  const user = await verifyAmbassadorUser(req);
  const clipRef = db.collection('ambassadorClips').doc(String(req.body?.clipId || ''));
  const clip = await clipRef.get();
  if (!clip.exists || clip.data().ownerUid !== user.uid) return res.status(404).json({ success: false, error: 'Vidéo introuvable.' });
  if (clip.data().status !== 'approved') return res.status(400).json({ success: false, error: 'La vidéo doit être validée avant sa publication.' });
  const publicUrl = String(req.body?.publicUrl || '').trim().slice(0, 500);
  if (!isPublicVideoUrl(publicUrl)) return res.status(400).json({ success: false, error: 'Lien public non pris en charge.' });
  await clipRef.update({ publicUrl, status: 'published', publishedAt: new Date() });
  return res.json({ success: true });
}

const CRM_ROUTES = {
  'POST:upload-document':   uploadDocument,
  'GET:list-documents':     listDocuments,
  'GET:download-document':  downloadDocument,
  'POST:delete-document':   deleteDocument,
  'POST:send-campaign':     sendCampaign,
  'GET:list-campaigns':     listCampaigns,
  'GET:get-automations':    getAutomations,
  'POST:save-automations':  saveAutomations,
  'GET:run-automations':    runAutomations,
  'POST:run-automations':   runAutomations,
  'POST:track':             trackEvent,
  'GET:public-link':        getPublicLink,
  'POST:activate-account':  activateAccount,
  'POST:password-changed':  passwordChanged,
  'POST:request-team-quote': requestTeamQuote,
};

export default async function handler(req, res) {
  try {
    const { id } = req.query;
    
    if (!id) {
      return res.status(400).json({ error: 'ID manquant' });
    }
    
    // Identifiant public opaque (/p/<slug>) → identifiant interne. Le reste du code n'a pas à le savoir.
    let leadwaseId;
    const rawId = id.toString();
    if (SLUG_RE.test(rawId)) {
      const bySlug = await db.collection('profiles').where('publicSlug', '==', rawId).limit(1).get();
      if (bySlug.empty) return res.status(404).json({ error: 'Profil introuvable' });
      leadwaseId = bySlug.docs[0].id;
    } else {
      leadwaseId = rawId.toUpperCase().slice(0, 120);
    }

    // ── Routage des actions "prospects" (CRM) ───────────────────────────────
    const action = req.query.action;
    if (action === 'referral-click') {
      return trackReferralClick(req, res, rawId).catch(e => {
        console.error('[ambassador/referral-click]', e);
        if (!res.headersSent) res.status(500).json({ success: false, error: 'Erreur serveur' });
      });
    }
    if (action === 'ambassador-dashboard' && req.method === 'GET') {
      return ambassadorDashboard(req, res).catch(e => {
        const code = e.message === 'Non autorisé' ? 401 : 500;
        if (code === 500) console.error('[ambassador/dashboard]', e);
        if (!res.headersSent) res.status(code).json({ success: false, error: code === 401 ? e.message : 'Erreur serveur' });
      });
    }
    if (action === 'ambassador-accept' && req.method === 'POST') {
      return acceptAmbassadorContract(req, res).catch(e => {
        const code = e.message === 'Non autorisé' ? 401 : (e.message.startsWith('Un ') || e.message.startsWith('Le contrat')) ? 400 : 500;
        if (code === 500) console.error('[ambassador/accept]', e);
        if (!res.headersSent) res.status(code).json({ success: false, error: code === 500 ? 'Erreur serveur' : e.message });
      });
    }
    if (action === 'ambassador-payout' && req.method === 'POST') {
      return requestAmbassadorPayout(req, res).catch(e => {
        const code = e.message === 'Non autorisé' ? 401 : e.message.startsWith('Le seuil') ? 400 : 500;
        if (code === 500) console.error('[ambassador/payout]', e);
        if (!res.headersSent) res.status(code).json({ success: false, error: code === 500 ? 'Erreur serveur' : e.message });
      });
    }
    if (action === 'ambassador-clip' && req.method === 'POST') {
      return submitAmbassadorClip(req, res).catch(e => {
        const code = e.message === 'Non autorisé' ? 401 : 500;
        if (code === 500) console.error('[ambassador/clip]', e);
        if (!res.headersSent) res.status(code).json({ success: false, error: code === 500 ? 'Erreur serveur' : e.message });
      });
    }
    if (action === 'ambassador-clip-publish' && req.method === 'POST') {
      return publishAmbassadorClip(req, res).catch(e => {
        const code = e.message === 'Non autorisé' ? 401 : 500;
        if (code === 500) console.error('[ambassador/clip-publish]', e);
        if (!res.headersSent) res.status(code).json({ success: false, error: code === 500 ? 'Erreur serveur' : e.message });
      });
    }
    if (action === 'capture-lead' && req.method === 'POST') {
      return captureLead(req, res, leadwaseId).catch(e => {
        console.error('[capture-lead]', e);
        res.status(500).json({ success: false, error: 'Erreur serveur' });
      });
    }
    if (action === 'submit-contact-form' && req.method === 'POST') {
      return submitContactForm(req, res, leadwaseId).catch(e => {
        console.error('[contact-form]', e);
        res.status(500).json({ success: false, error: 'Erreur serveur' });
      });
    }
    if (action === 'prospects' && req.method === 'GET') {
      return listProspects(req, res, leadwaseId).catch(e =>
        res.status(e.message === 'Accès refusé' ? 403 : 401).json({ success: false, error: e.message }));
    }
    if (action === 'prospects' && req.method === 'DELETE') {
      return deleteProspect(req, res, leadwaseId).catch(e =>
        res.status(e.message === 'Accès refusé' ? 403 : 401).json({ success: false, error: e.message }));
    }
    if (action === 'clear-prospects' && req.method === 'POST') {
      return clearProspects(req, res, leadwaseId).catch(e =>
        res.status(e.message === 'Accès refusé' ? 403 : 401).json({ success: false, error: e.message }));
    }
    if (action === 'update-prospect' && req.method === 'POST') {
      return updateProspect(req, res, leadwaseId).catch(e =>
        res.status(e.message === 'Accès refusé' ? 403 : 401).json({ success: false, error: e.message }));
    }
    if (action === 'log-activity' && req.method === 'POST') {
      return logManualActivity(req, res, leadwaseId).catch(e =>
        res.status(e.message === 'Accès refusé' ? 403 : 401).json({ success: false, error: e.message }));
    }
    if (action === 'prospect-activity' && req.method === 'GET') {
      return getProspectActivity(req, res, leadwaseId).catch(e =>
        res.status(e.message === 'Accès refusé' ? 403 : 401).json({ success: false, error: e.message }));
    }
    if (action === 'create-task' && req.method === 'POST') {
      return createTask(req, res, leadwaseId).catch(e =>
        res.status(e.message === 'Accès refusé' ? 403 : 401).json({ success: false, error: e.message }));
    }
    if (action === 'list-tasks' && req.method === 'GET') {
      return listTasks(req, res, leadwaseId).catch(e =>
        res.status(e.message === 'Accès refusé' ? 403 : 401).json({ success: false, error: e.message }));
    }
    if (action === 'update-task' && req.method === 'POST') {
      return updateTask(req, res, leadwaseId).catch(e =>
        res.status(e.message === 'Accès refusé' ? 403 : 401).json({ success: false, error: e.message }));
    }
    if (action === 'delete-task' && req.method === 'POST') {
      return deleteTask(req, res, leadwaseId).catch(e =>
        res.status(e.message === 'Accès refusé' ? 403 : 401).json({ success: false, error: e.message }));
    }
    if (action === 'create-quote' && req.method === 'POST') {
      return createQuote(req, res, leadwaseId).catch(e =>
        res.status(e.message === 'Accès refusé' ? 403 : 401).json({ success: false, error: e.message }));
    }
    if (action === 'list-quotes' && req.method === 'GET') {
      return listQuotes(req, res, leadwaseId).catch(e =>
        res.status(e.message === 'Accès refusé' ? 403 : 401).json({ success: false, error: e.message }));
    }
    if (action === 'quote-pdf' && req.method === 'GET') {
      return getQuotePdf(req, res, leadwaseId).catch(e =>
        res.status(e.message === 'Accès refusé' ? 403 : 401).json({ success: false, error: e.message }));
    }
    if (action === 'update-quote-status' && req.method === 'POST') {
      return updateQuoteStatus(req, res, leadwaseId).catch(e =>
        res.status(e.message === 'Accès refusé' ? 403 : 401).json({ success: false, error: e.message }));
    }
    if (action === 'delete-quote' && req.method === 'POST') {
      return deleteQuote(req, res, leadwaseId).catch(e =>
        res.status(e.message === 'Accès refusé' ? 403 : 401).json({ success: false, error: e.message }));
    }
    if (action === 'unsubscribe' && req.method === 'GET') {
      if (await limitOrReject(req, res, 'unsubscribe', 30, 3600)) return;
      return unsubscribeProspect(req, res, leadwaseId).catch(e => {
        console.error('[unsubscribe]', e);
        res.status(500).send('Erreur, merci de réessayer.');
      });
    }
    const crmRoute = CRM_ROUTES[`${req.method}:${action}`];
    if (crmRoute) return crmRoute(req, res, leadwaseId).catch(e => fail(res, e));
    if (action === 'google-reviews' && req.method === 'GET') {
      return getGoogleReviews(req, res, leadwaseId).catch(e =>
        res.status(500).json({ success: false, error: e.message }));
    }
    if (action === 'team-list' && req.method === 'GET') {
      return listTeam(req, res, leadwaseId).catch(e =>
        res.status(e.message === 'Accès refusé' ? 403 : 401).json({ success: false, error: e.message }));
    }
    if (action === 'buy-extra-card' && req.method === 'POST') {
      return buyExtraCard(req, res, leadwaseId).catch(e =>
        res.status(e.message === 'Accès refusé' ? 403 : 401).json({ success: false, error: e.message }));
    }
    if (action === 'team-prospects' && req.method === 'GET') {
      return getTeamProspects(req, res, leadwaseId).catch(e =>
        res.status(e.message === 'Accès refusé' ? 403 : 401).json({ success: false, error: e.message }));
    }
    if (action === 'team-analytics' && req.method === 'GET') {
      return getTeamAnalytics(req, res, leadwaseId).catch(e =>
        res.status(e.message === 'Accès refusé' ? 403 : 401).json({ success: false, error: e.message }));
    }
    if (action === 'team-update-member' && req.method === 'POST') {
      return updateTeamMember(req, res, leadwaseId).catch(e =>
        res.status(e.message === 'Accès refusé' ? 403 : 401).json({ success: false, error: e.message }));
    }
    if (action === 'team-regenerate-password' && req.method === 'POST') {
      return regenerateTeamMemberPassword(req, res, leadwaseId).catch(e =>
        res.status(e.message === 'Accès refusé' ? 403 : 401).json({ success: false, error: e.message }));
    }

    // ── Profil public (GET sans action) ──────────────────────────────────────
    const profileDoc = await findProfileDoc(leadwaseId);
    if (!profileDoc || profileDoc.data().disabled) return res.status(404).json({ error: 'Profil introuvable' });
    const profileData = profileDoc.data();

    // Aligne le plan du profil sur l'abonnement actif (comportement conservé).
    if (profileData.firebaseUid) {
      const subQuery = await db.collection('subscriptions')
        .where('uid', '==', profileData.firebaseUid)
        .where('status', '==', 'active')
        .orderBy('createdAt', 'desc')
        .limit(1)
        .get();
      if (!subQuery.empty) {
        const subData = subQuery.docs[0].data();
        if (profileData.plan !== subData.plan && subData.plan !== 'free') {
          await profileDoc.ref.update({ plan: subData.plan, updatedAt: new Date() });
          profileData.plan = subData.plan;
        }
      }
    }

    const slug = await ensurePublicSlug(profileDoc.ref, profileData);
    res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=10, stale-while-revalidate=20');
    // Réponse publique : uniquement la liste blanche. Ni identifiant de connexion, ni abonnement, ni équipe.
    return res.json({ success: true, profile: toPublicProfile(profileData), plan: profileData.plan || 'free', slug });

  } catch (e) {
    console.error('❌ Erreur API profil:', e);
    res.status(500).json({ error: 'Erreur serveur' });
  }
}
