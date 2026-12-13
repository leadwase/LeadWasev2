// public/js/user-sidebar.js
// Sidebar UNIQUE de l'espace client (dashboard, identifiants, prospects, équipe, analytics).
// Un seul endroit à modifier : ordre, libellés et liens sont identiques sur toutes les pages.
// (Les pages admin ont leur propre sidebar et n'utilisent pas ce fichier.)

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ICONS = {
  user: '<circle cx="12" cy="8" r="3.5"/><path d="M5 20a7 7 0 0 1 14 0"/>',
  key: '<circle cx="8" cy="15" r="4"/><path d="m11 12 8-8m-3 3 2 2m-5 1 2 2"/>',
  handshake: '<path d="m8 12 2.5 2.5a2 2 0 0 0 2.8 0L18 10"/><path d="m3 9 4-4 4 2 2-1 8 5-4 6-3-1-2 2-3-2-2 1-4-4z"/>',
  contact: '<rect x="4" y="4" width="16" height="16" rx="2"/><circle cx="10" cy="10" r="2"/><path d="M7 16a3 3 0 0 1 6 0m2-6h2m-2 4h2"/>',
  team: '<path d="M16 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="10" cy="7" r="4"/><path d="M20 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/>',
  chart: '<path d="M4 19V5m0 14h16"/><path d="m7 15 3-4 3 2 5-6"/>',
  link: '<path d="M10 13a5 5 0 0 0 7.1 0l2-2a5 5 0 0 0-7.1-7.1l-1.1 1.1"/><path d="M14 11a5 5 0 0 0-7.1 0l-2 2a5 5 0 0 0 7.1 7.1l1.1-1.1"/>',
  star: '<path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-3-5.6 3 1.1-6.2L3 9.6l6.2-.9z"/>',
  arrowUp: '<path d="M12 19V5m-6 6 6-6 6 6"/>',
  cart: '<path d="M3 4h2l2.2 11.2a2 2 0 0 0 2 1.6h8.5a2 2 0 0 0 2-1.6L21 8H6"/><circle cx="10" cy="20" r="1"/><circle cx="18" cy="20" r="1"/>',
  message: '<path d="M21 11.5a8.4 8.4 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.4 8.4 0 0 1-3.8-.9L3 21l1.9-5.7a8.4 8.4 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.4 8.4 0 0 1 3.8-.9h.5a8.5 8.5 0 0 1 8 8z"/>',
  file: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M8 13h8m-8 4h8"/>',
  lock: '<rect x="4" y="10" width="16" height="11" rx="2"/><path d="M8 10V7a4 4 0 1 1 8 0v3"/>',
};
const renderIcon = (name) => `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${ICONS[name] || ICONS.file}</svg>`;

// ── Lien public opaque (/p/<slug>) du profil de l'utilisateur CONNECTÉ ─────────
// L'identifiant de connexion n'apparaît jamais dans une URL. Tout lien portant data-public-link est
// renseigné dès que le lien est connu (quelle que soit la page : dashboard, analytics, prospects…).
export function applyPublicLink(url) {
  window.__publicUrl = url;
  document.querySelectorAll('[data-public-link]').forEach(a => { a.href = url; });
  document.dispatchEvent(new CustomEvent('public-link-ready', { detail: url }));
}
export function loadPublicLink(user, lwId) {
  if (window.__publicUrl) return Promise.resolve(window.__publicUrl);
  if (window.__publicUrlPromise) return window.__publicUrlPromise;           // un seul appel à la fois
  window.__publicUrlPromise = (async () => {
    try {
      const token = await user.getIdToken();
      const r = await fetch(`/api/profile/${encodeURIComponent(lwId)}?action=public-link`, { headers: { Authorization: 'Bearer ' + token } });
      const d = await r.json();
      if (d.success && d.url) { applyPublicLink(d.url); return d.url; }
    } catch (e) { console.warn('[public-link]', e.message); }
    return null;
  })().finally(() => { window.__publicUrlPromise = null; });
  return window.__publicUrlPromise;
}

// « Tarifs » est remplacé par l'action la plus utile selon l'abonnement actuel
// (celui du chef d'équipe pour les comptes d'une équipe : un seul abonnement pour toute l'équipe).
export function upgradeEntry(plan) {
  if (plan === 'business') return { icon: 'star', label: 'Mon abonnement', cta: false };
  if (plan === 'pro')      return { icon: 'arrowUp', label: 'Passer à Business', cta: true };
  return { icon: 'arrowUp', label: 'Passer à Pro', cta: true };
}

export function renderUserSidebar({ lwId, plan, isTeamOwner, user }) {
  const nav = document.querySelector('.sidebar-nav');
  if (!nav) return;

  const isPro      = ['pro', 'business'].includes(plan);
  const isBusiness = plan === 'business';
  const up = upgradeEntry(plan);
  // /prospects.html ou /prospects (cleanUrls) → "prospects"
  const page = (location.pathname.split('/').pop() || '').replace(/\.html$/, '');

  const item = (key, href, icon, label, external = false, cls = '') => `
      <a class="sidebar-item${key && key === page ? ' active' : ''}${cls ? ' ' + cls : ''}" href="${esc(href)}"${external ? ' target="_blank" rel="noopener"' : ''}${key === 'public' ? ' id="sb-pub" data-public-link' : ''}>
        <span class="s-icon">${renderIcon(icon)}</span>${label}
      </a>`;

  nav.innerHTML = `
    <div class="sidebar-section-label">Principal</div>
    ${item('dashboard',   'dashboard.html',   'user', 'Mon profil')}
    ${item('identifiants','identifiants.html','key', 'Identifiants')}
    ${item('ambassadeur', 'ambassadeur.html', 'handshake', 'Mon Espace Ambassadeur')}
    ${isBusiness   ? item('prospects', 'prospects.html', 'contact', 'Mes Prospects') : ''}
    ${isTeamOwner  ? item('equipe',    'equipe.html',    'team', 'Mon équipe')    : ''}
    ${isPro        ? item('analytics', 'analytics.html', 'chart', 'Analytics')     : ''}
    ${item('public', window.__publicUrl || '#', 'link', 'Profil public', true)}
    ${item('offres', 'offres.html', up.icon, up.label, false, up.cta ? 'sidebar-cta' : '')}
    <div class="sidebar-section-label" style="margin-top:8px">Compte</div>
    ${item('', 'commander.html', 'cart', 'Commander une carte', true)}
    ${item('', 'mailto:contact@leadwase.com', 'message', 'Support')}
    <div class="sidebar-section-label" style="margin-top:8px">Légal</div>
    ${item('', 'cgu.html', 'file', 'CGU', true)}
    ${item('', 'confidentialite.html', 'lock', 'Confidentialité', true)}
  `;

  const contextEntry = isTeamOwner
    ? { href: 'equipe.html', icon: 'team', label: 'Équipe', active: page === 'equipe' }
    : isBusiness
      ? { href: 'prospects.html', icon: 'contact', label: 'Prospects', active: page === 'prospects' }
      : isPro
        ? { href: 'analytics.html', icon: 'chart', label: 'Analytics', active: page === 'analytics' }
        : { href: 'commander.html', icon: 'cart', label: 'Carte', active: page === 'commander' };
  const bottomEntry = (href, icon, label, active = false) => `
    <a class="user-bottom-item${active ? ' active' : ''}" href="${esc(href)}"${active ? ' aria-current="page"' : ''}>
      <span class="user-bottom-icon">${renderIcon(icon)}</span><span>${label}</span>
    </a>`;
  let bottomNav = document.getElementById('user-bottom-nav');
  if (!bottomNav) {
    bottomNav = document.createElement('nav');
    bottomNav.id = 'user-bottom-nav';
    bottomNav.className = 'user-bottom-nav';
    bottomNav.setAttribute('aria-label', 'Navigation principale');
    document.body.appendChild(bottomNav);
  }
  document.body.classList.add('has-user-bottom-nav');
  bottomNav.innerHTML = [
    bottomEntry('dashboard.html', 'user', 'Profil', page === 'dashboard'),
    bottomEntry('identifiants.html', 'key', 'Identifiants', page === 'identifiants'),
    bottomEntry('ambassadeur.html', 'handshake', 'Ambassadeur', page === 'ambassadeur'),
    bottomEntry(contextEntry.href, contextEntry.icon, contextEntry.label, contextEntry.active),
    bottomEntry('offres.html', up.icon, 'Offres', page === 'offres'),
  ].join('');

  // Mobile : referme le menu après un clic sur un lien.
  nav.querySelectorAll('.sidebar-item').forEach(a =>
    a.addEventListener('click', () => { if (window.innerWidth <= 800 && window.closeSidebar) window.closeSidebar(); }));

  // « Profil public » : si le lien opaque n'est pas encore prêt, on l'attend puis on ouvre le BON profil
  // (jamais la page courante).
  const pub = document.getElementById('sb-pub');
  if (pub) pub.addEventListener('click', async (e) => {
    if (!pub.getAttribute('href') || pub.getAttribute('href') === '#') {
      e.preventDefault();
      const url = user ? await loadPublicLink(user, lwId) : null;
      if (url) window.open(url, '_blank', 'noopener');
    }
  });
  if (user) loadPublicLink(user, lwId);
}
