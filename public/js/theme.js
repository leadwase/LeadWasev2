// Thème de profil : couleurs personnalisables par chaque utilisateur.
// Module partagé : éditeur du tableau de bord, page profil publique ET API
// (api/profile/[id].js) → seules des couleurs hexadécimales connues sont acceptées,
// jamais de CSS libre.

export const THEME_DEFAULTS = {
  bg: '#ffffff',
  waveFrom: '#22c55e',
  waveTo: '#04170a',
  cardBg: '',                 // '' = transparent
  text: '#0b1330',
  muted: '#6b7a99',
  accent: '#167a3c',
  tileBg: '#ffffff',
  bioBg: '#e4f4ea',
  saveBg: '#111111',
  saveText: '#ffffff',
  mainFrom: '#22b04f',
  mainTo: '#04170a',
  mainText: '#ffffff',
};

// Variable CSS associée à chaque clé.
export const THEME_VARS = {
  bg: '--t-bg', waveFrom: '--t-wave-from', waveTo: '--t-wave-to', cardBg: '--t-card-bg',
  text: '--t-text', muted: '--t-muted', accent: '--t-accent', tileBg: '--t-tile-bg', bioBg: '--t-bio-bg',
  saveBg: '--t-save-bg', saveText: '--t-save-text', mainFrom: '--t-main-from', mainTo: '--t-main-to',
  mainText: '--t-main-text',
};

// Organisation de l'éditeur (groupes + libellés).
export const THEME_GROUPS = [
  { title: 'Page', items: [
    ['bg', 'Fond de la page'],
    ['waveFrom', 'Vagues : couleur claire'],
    ['waveTo', 'Vagues : couleur foncée'],
    ['cardBg', 'Fond du cadre central', { transparentOption: true }],
  ] },
  { title: 'Textes et détails', items: [
    ['text', 'Titres et nom'],
    ['muted', 'Textes secondaires'],
    ['accent', 'Icônes, liens et détails'],
  ] },
  { title: 'Blocs', items: [
    ['tileBg', 'Fond des blocs (contacts, réseaux, adresse)'],
    ['bioBg', 'Fond de la bio'],
  ] },
  { title: 'Boutons', items: [
    ['saveBg', 'Bouton « Enregistrer » : fond'],
    ['saveText', 'Bouton « Enregistrer » : texte'],
    ['mainFrom', '« Échanger » et « Rendez-vous » : début du dégradé'],
    ['mainTo', '« Échanger » et « Rendez-vous » : fin du dégradé'],
    ['mainText', '« Échanger » et « Rendez-vous » : texte'],
  ] },
];

export const PRESETS = [
  { name: 'Vert & noir', theme: {} },
  { name: 'Océan', theme: { waveFrom: '#38bdf8', waveTo: '#0b1b3a', accent: '#0369a1', bioBg: '#e0f2fe', saveBg: '#0b1b3a', mainFrom: '#0ea5e9', mainTo: '#0b1b3a', muted: '#5b6f8f' } },
  { name: 'Violet', theme: { waveFrom: '#a78bfa', waveTo: '#1e1033', accent: '#6d28d9', bioBg: '#ede9fe', saveBg: '#1e1033', mainFrom: '#8b5cf6', mainTo: '#1e1033', muted: '#76699a' } },
  { name: 'Orange', theme: { waveFrom: '#fb923c', waveTo: '#1a0f05', accent: '#c2410c', bioBg: '#ffedd5', saveBg: '#1a0f05', mainFrom: '#f97316', mainTo: '#1a0f05', muted: '#8f7660' } },
  { name: 'Rose', theme: { waveFrom: '#f472b6', waveTo: '#2a0a1c', accent: '#be185d', bioBg: '#fce7f3', saveBg: '#2a0a1c', mainFrom: '#ec4899', mainTo: '#2a0a1c', muted: '#8f6a7e' } },
  { name: 'Rouge', theme: { waveFrom: '#f87171', waveTo: '#1f0808', accent: '#b91c1c', bioBg: '#fee2e2', saveBg: '#1f0808', mainFrom: '#ef4444', mainTo: '#1f0808', muted: '#8f6a6a' } },
  { name: 'Minimal', theme: { bg: '#f5f5f4', waveFrom: '#d6d3d1', waveTo: '#44403c', text: '#1c1917', muted: '#78716c', accent: '#44403c', bioBg: '#e7e5e4', saveBg: '#1c1917', mainFrom: '#57534e', mainTo: '#1c1917' } },
  { name: 'Sombre vert', theme: { bg: '#08110c', waveFrom: '#22c55e', waveTo: '#000000', text: '#e8f5ed', muted: '#8fb09b', accent: '#4ade80', tileBg: '#101a14', bioBg: '#12261a', saveBg: '#22c55e', saveText: '#04170a', mainFrom: '#22c55e', mainTo: '#0e6a30', mainText: '#04170a' } },
  { name: 'Noir & or', theme: { bg: '#0b0b0c', waveFrom: '#d4af37', waveTo: '#000000', text: '#f5f1e6', muted: '#a89f87', accent: '#d4af37', tileBg: '#17171a', bioBg: '#1c1a14', saveBg: '#d4af37', saveText: '#111111', mainFrom: '#d4af37', mainTo: '#6b5416', mainText: '#111111' } },
];

const HEX = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;
export function normalizeHex(v) {
  if (typeof v !== 'string') return '';
  const s = v.trim().toLowerCase();
  if (!HEX.test(s)) return '';
  return s.length === 4 ? '#' + s[1] + s[1] + s[2] + s[2] + s[3] + s[3] : s;
}

// Ne garde que les clés connues avec une couleur valide (ou '' pour un cadre transparent).
export function sanitizeTheme(t) {
  const out = {};
  if (!t || typeof t !== 'object') return out;
  for (const k of Object.keys(THEME_DEFAULTS)) {
    if (!(k in t)) continue;
    if (k === 'cardBg' && (t[k] === '' || t[k] === null)) { out[k] = ''; continue; }
    const h = normalizeHex(t[k]);
    if (h) out[k] = h;
  }
  return out;
}
export const resolveTheme = (t) => ({ ...THEME_DEFAULTS, ...sanitizeTheme(t) });

// ── Contraste (WCAG) ────────────────────────────────────────────────────────
const lin = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
export function luminance(hex) {
  const h = normalizeHex(hex) || '#000000';
  const n = parseInt(h.slice(1), 16);
  return 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255);
}
export function contrastRatio(a, b) {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}
export const onColor = (bg) => (luminance(bg) > 0.4 ? '#111111' : '#ffffff');

// Vérifie les associations texte/fond les plus importantes → liste de messages.
export function contrastWarnings(theme) {
  const t = resolveTheme(theme);
  const page = t.cardBg || t.bg;
  const checks = [
    ['Les titres sont peu lisibles sur le fond de la page', t.text, page],
    ['Les textes secondaires sont peu lisibles sur le fond de la page', t.muted, page],
    ['Les titres sont peu lisibles sur les blocs', t.text, t.tileBg],
    ['Le texte de la bio est peu lisible sur son fond', t.text, t.bioBg],
    ['Le texte du bouton « Enregistrer » est peu lisible', t.saveText, t.saveBg],
    ['Le texte des boutons « Échanger » / « Rendez-vous » est peu lisible', t.mainText, t.mainFrom],
    ['Le texte des boutons « Échanger » / « Rendez-vous » est peu lisible à la fin du dégradé', t.mainText, t.mainTo],
    ['Les icônes et liens sont peu visibles sur les blocs', t.accent, t.tileBg],
  ];
  const seen = new Set();
  return checks.filter(([, a, b]) => contrastRatio(a, b) < 3).map(([m]) => m).filter((m) => !seen.has(m) && seen.add(m));
}

// Applique le thème sur un élément (par défaut toute la page) via des variables CSS.
export function applyTheme(theme, el = document.documentElement) {
  const t = resolveTheme(theme);
  for (const [k, v] of Object.entries(THEME_VARS)) el.style.setProperty(v, k === 'cardBg' && !t[k] ? 'transparent' : t[k]);
  el.style.setProperty('--t-on-wave', onColor(t.waveTo));
}
