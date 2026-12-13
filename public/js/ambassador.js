import { auth, db } from './dashboard-shared.js';
import { renderUserSidebar } from './user-sidebar.js';
import { doc, getDoc, collection, getDocs, query, where } from 'https://www.gstatic.com/firebasejs/10.7.0/firebase-firestore.js';
import {
  createUserWithEmailAndPassword, onAuthStateChanged, updateProfile,
} from 'https://www.gstatic.com/firebasejs/10.7.0/firebase-auth.js';

const $ = id => document.getElementById(id);
const API_URL = '/api/profile/AMBASSADOR';
const CONTRACT_VERSION = '2026-12-12-v1';
const money = value => `${Number(value || 0).toLocaleString('fr-FR')} FCFA`;
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const dateValue = value => {
  if (!value) return null;
  if (value.seconds) return new Date(value.seconds * 1000);
  if (value._seconds) return new Date(value._seconds * 1000);
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
};
const browserId = () => {
  let value = localStorage.getItem('lwAmbassadorBrowserId');
  if (!value) {
    value = crypto.randomUUID();
    localStorage.setItem('lwAmbassadorBrowserId', value);
  }
  return value;
};

function notice(message, kind = 'error') {
  const node = $('notice');
  node.textContent = message;
  node.className = `amb-alert ${kind}`;
}

async function callApi(action, { method = 'GET', body, user = auth.currentUser, code } = {}) {
  const id = code || 'AMBASSADOR';
  const headers = { 'Content-Type': 'application/json' };
  if (user) headers.Authorization = `Bearer ${await user.getIdToken()}`;
  const response = await fetch(`${API_URL.replace('AMBASSADOR', encodeURIComponent(id))}?action=${encodeURIComponent(action)}`, {
    method, headers, ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.success === false) throw new Error(data.error || 'Une erreur est survenue.');
  return data;
}

function setRegionFields() {
  const europe = $('region').value === 'europe';
  $('mobile-field').classList.toggle('amb-hidden', europe);
  $('bank-name-field').classList.toggle('amb-hidden', !europe);
  $('bank-iban-field').classList.toggle('amb-hidden', !europe);
}
$('region').addEventListener('change', setRegionFields);
setRegionFields();

const referralCode = new URLSearchParams(location.search).get('ref');
if (referralCode && /^[A-Fa-f0-9]{10}$/.test(referralCode)) {
  localStorage.setItem('lwReferralCode', referralCode.toUpperCase());
  browserId();
  callApi('referral-click', { method: 'POST', code: referralCode }).catch(() => {});
}

let currentUser = null;
let currentData = null;

async function setupClientSidebar(user) {
  let lwId = null;
  let profile = null;
  const userDoc = await getDoc(doc(db, 'users', user.uid));
  const userData = userDoc.exists() ? userDoc.data() : {};
  lwId = userData.leadwaseId || null;
  if (lwId) {
    const profileDoc = await getDoc(doc(db, 'profiles', lwId));
    if (profileDoc.exists()) profile = profileDoc.data();
  }
  if (!profile && user.email) {
    const match = user.email.match(/^(lw-\d+)@leadwase\.internal$/i);
    if (match) {
      lwId = match[1].toUpperCase();
      const profileDoc = await getDoc(doc(db, 'profiles', lwId));
      if (profileDoc.exists()) profile = profileDoc.data();
    }
  }
  if (!profile) {
    const profileQuery = await getDocs(query(collection(db, 'profiles'), where('firebaseUid', '==', user.uid)));
    if (!profileQuery.empty) {
      const profileDoc = profileQuery.docs[0];
      lwId = profileDoc.id;
      profile = profileDoc.data();
    }
  }
  if (!profile || !lwId || profile.disabled) return false;

  document.body.classList.add('amb-client-layout', 'has-user-bottom-nav');
  $('sb-av').textContent = (profile.firstName || '?')[0];
  $('sb-name').textContent = `${profile.firstName || ''} ${profile.lastName || ''}`.trim() || 'Utilisateur';
  $('sb-plan').textContent = (profile.plan || userData.plan || 'free').toUpperCase();
  renderUserSidebar({
    lwId,
    plan: profile.plan || userData.plan || 'free',
    isTeamOwner: !!profile.isTeamOwner,
    user,
  });
  return true;
}

async function enroll() {
  try {
    if (!$('accept-terms').checked) throw new Error('Veuillez lire et accepter le contrat.');
    if (!currentUser) {
      const email = $('email').value.trim();
      const password = $('password').value;
      const fullName = $('full-name').value.trim();
      if (!fullName || !email || password.length < 8) throw new Error('Indiquez votre nom, un email valide et un mot de passe de 8 caractères minimum.');
      const created = await createUserWithEmailAndPassword(auth, email, password);
      currentUser = created.user;
      await updateProfile(currentUser, { displayName: fullName });
      $('signup-fields').classList.add('amb-hidden');
    }
    const region = $('region').value;
    const response = await callApi('ambassador-accept', {
      method: 'POST',
      body: {
        accepted: true, contractVersion: CONTRACT_VERSION, browserId: browserId(), region,
        payoutPhone: $('payout-phone').value.trim(),
        bankName: $('bank-name').value.trim(),
        bankIban: $('bank-iban').value.trim(),
      },
    });
    notice(response.activeAt
      ? 'Contrat enregistré. Votre lien sera activé dans 7 jours.'
      : 'Contrat déjà enregistré.', 'ok');
    await loadDashboard();
  } catch (error) {
    notice(error.message || 'Impossible de rejoindre le programme.');
  }
}
$('join-button').addEventListener('click', enroll);

function setPayoutForm(ambassador) {
  const europe = ambassador.region === 'europe';
  $('payout-phone-field').classList.toggle('amb-hidden', europe);
  $('payout-bank-name-field').classList.toggle('amb-hidden', !europe);
  $('payout-bank-iban-field').classList.toggle('amb-hidden', !europe);
  $('payout-phone-update').value = ambassador.payoutPhone || '';
  $('payout-bank-name-update').value = ambassador.bankName || '';
  $('payout-bank-iban-update').value = ambassador.bankIban || '';
}

function renderHistory(data) {
  const payoutHistory = $('payout-history');
  payoutHistory.innerHTML = '<h3>Historique des paiements</h3>' + (data.payouts.length
    ? data.payouts.sort((a, b) => (dateValue(b.requestedAt) || 0) - (dateValue(a.requestedAt) || 0)).map(p => `
      <div class="amb-row"><span>${esc(dateValue(p.requestedAt)?.toLocaleDateString('fr-FR') || '—')} · ${money(p.amount)}<br><small>${p.payoutMethod === 'bank_transfer' ? 'Virement bancaire' : 'Mobile Money'}</small></span><span class="amb-tag">${esc(p.status === 'paid' ? 'Payé' : p.status === 'rejected' ? 'Refusé' : 'En attente')}</span></div>
    `).join('') : '<p class="amb-sub">Aucune demande de paiement.</p>');
  const commissionHistory = $('commission-history');
  commissionHistory.innerHTML = '<h3>Historique des gains</h3>' + (data.commissions.length
    ? data.commissions.map(item => {
      const label = item.type === 'referral_signup' ? 'Nouveau filleul' : item.type === 'recurring_commission'
        ? `Commission récurrente · mois ${Number(item.period) || 1}` : 'Clipping vidéo';
      const status = { pending: 'En validation', available: 'Disponible', requested: 'Retrait demandé', paid: 'Payé', void: 'Annulé' }[item.status] || item.status;
      return `<div class="amb-row"><span>${esc(label)}<br><small>${esc(dateValue(item.createdAt)?.toLocaleDateString('fr-FR') || '—')}</small></span><strong>${money(item.amount)} · ${esc(status)}</strong></div>`;
    }).join('') : '<p class="amb-sub">Aucun gain enregistré.</p>');
  const list = $('clip-list');
  list.innerHTML = data.clips.length ? data.clips.map(clip => `
    <div class="amb-row" style="align-items:flex-start"><span><strong>${esc(clip.title)}</strong><br><small>${esc(clip.status)} · ${Number(clip.validatedViews || 0).toLocaleString('fr-FR')} vues validées · ${money(clip.earnedAmount || 0)}</small>
    ${clip.status === 'approved' ? `<div class="amb-link-row"><input data-publish-url="${esc(clip.id)}" type="url" placeholder="Lien public après publication"><button class="amb-btn light" data-publish-clip="${esc(clip.id)}">Ajouter le lien publié</button></div>` : ''}
    ${clip.adminNote ? `<br><small>Note : ${esc(clip.adminNote)}</small>` : ''}</span><a href="${esc(clip.publicUrl || clip.previewUrl)}" target="_blank" rel="noopener">Voir</a></div>
  `).join('') : '<p class="amb-sub">Aucune vidéo soumise.</p>';
  list.querySelectorAll('[data-publish-clip]').forEach(button => button.addEventListener('click', async () => {
    const clipId = button.dataset.publishClip;
    try {
      await callApi('ambassador-clip-publish', {
        method: 'POST', body: { clipId, publicUrl: list.querySelector(`[data-publish-url="${CSS.escape(clipId)}"]`).value.trim() },
      });
      notice('Lien de publication enregistré.', 'ok');
      await loadDashboard();
    } catch (error) { notice(error.message); }
  }));
}

function renderDashboard(data) {
  currentData = data;
  $('join').classList.add('amb-hidden');
  $('space').classList.remove('amb-hidden');
  const ambassador = data.ambassador;
  const activeAt = dateValue(ambassador.activeAt);
  if (!activeAt || activeAt > new Date()) {
    $('waiting-card').classList.remove('amb-hidden');
    $('dashboard-card').classList.add('amb-hidden');
    $('payout-card').classList.add('amb-hidden');
    $('clip-card').classList.add('amb-hidden');
    $('waiting-message').textContent = `Votre lien sera disponible le ${activeAt?.toLocaleDateString('fr-FR') || 'après validation'}.`;
    return;
  }
  $('waiting-card').classList.add('amb-hidden');
  $('dashboard-card').classList.remove('amb-hidden');
  $('payout-card').classList.remove('amb-hidden');
  $('clip-card').classList.remove('amb-hidden');
  const link = `${location.origin}/commander.html?ref=${encodeURIComponent(ambassador.referralCode)}`;
  const messageSuffix = ` ${link}`;
  $('referral-link').value = link;
  $('qr').src = `https://api.qrserver.com/v1/create-qr-code/?size=180x180&data=${encodeURIComponent(link)}`;
  $('share-whatsapp').href = `https://wa.me/?text=${encodeURIComponent(`Découvrez LeadWase avec mon lien : ${link}`)}`;
  $('share-facebook').href = `https://www.facebook.com/sharer/sharer.php?u=${encodeURIComponent(link)}`;
  $('share-linkedin').href = `https://www.linkedin.com/sharing/share-offsite/?url=${encodeURIComponent(link)}`;
  $('message-whatsapp').textContent = `Découvrez LeadWase avec mon lien :${messageSuffix}`;
  $('message-facebook').textContent = `Avec LeadWase, partagez facilement vos coordonnées professionnelles. Découvrez la solution ici :${messageSuffix}`;
  $('message-linkedin').textContent = `Je recommande LeadWase pour une présence professionnelle simple et connectée. En savoir plus :${messageSuffix}`;
  $('clicks').textContent = Number(ambassador.clicks || 0).toLocaleString('fr-FR');
  $('registrations').textContent = Number(ambassador.registrations || 0).toLocaleString('fr-FR');
  $('conversions').textContent = Number(ambassador.conversions || 0).toLocaleString('fr-FR');
  $('total-earned').textContent = money(data.totals.earned);
  $('pending-total').textContent = money(data.totals.pending);
  $('available-total').textContent = money(data.totals.available);
  $('request-payout').disabled = data.totals.available < 1000;
  setPayoutForm(ambassador);
  renderHistory(data);
}

async function loadDashboard() {
  if (!currentUser) return;
  try {
    const data = await callApi('ambassador-dashboard');
    if (data.enrolled) renderDashboard(data);
    else {
      $('space').classList.add('amb-hidden');
      $('join').classList.remove('amb-hidden');
      $('signup-fields').classList.add('amb-hidden');
    }
  } catch (error) {
    notice(error.message || 'Impossible de charger votre espace ambassadeur.');
  }
}

$('copy-link').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText($('referral-link').value);
    notice('Lien copié.', 'ok');
  } catch { notice('Copie impossible dans ce navigateur. Sélectionnez le lien pour le copier.'); }
});

document.querySelectorAll('[data-copy-template]').forEach(button => button.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText($(button.dataset.copyTemplate).textContent);
    notice('Message copié.', 'ok');
  } catch { notice('Copie impossible dans ce navigateur.'); }
}));

$('request-payout').addEventListener('click', async () => {
  try {
    $('request-payout').disabled = true;
    const response = await callApi('ambassador-payout', {
      method: 'POST',
      body: {
        payoutPhone: $('payout-phone-update').value.trim(),
        bankName: $('payout-bank-name-update').value.trim(),
        bankIban: $('payout-bank-iban-update').value.trim(),
      },
    });
    notice(`Demande de retrait de ${money(response.amount)} enregistrée.`, 'ok');
    await loadDashboard();
  } catch (error) { notice(error.message); $('request-payout').disabled = false; }
});

$('submit-clip').addEventListener('click', async () => {
  try {
    $('submit-clip').disabled = true;
    await callApi('ambassador-clip', {
      method: 'POST', body: { title: $('clip-title').value.trim(), previewUrl: $('clip-preview').value.trim() },
    });
    $('clip-title').value = '';
    $('clip-preview').value = '';
    notice('Vidéo soumise. Attendez la validation avant de la publier.', 'ok');
    await loadDashboard();
  } catch (error) { notice(error.message); }
  finally { $('submit-clip').disabled = false; }
});

onAuthStateChanged(auth, async user => {
  currentUser = user;
  if (user) {
    $('signup-fields').classList.add('amb-hidden');
    try {
      await setupClientSidebar(user);
    } catch (error) {
      console.error('[ambassador] client sidebar:', error);
    }
    loadDashboard();
  } else {
    $('signup-fields').classList.remove('amb-hidden');
    document.body.classList.remove('amb-client-layout', 'has-user-bottom-nav');
    document.getElementById('user-bottom-nav')?.remove();
  }
});
setInterval(() => { if (currentUser && currentData) loadDashboard(); }, 30000);
