// Nettoyage des bios « riches » (mises en forme type Word).
// Module partagé : utilisé par l'éditeur du tableau de bord, par la page profil
// ET par l'API (api/profile/[id].js) → une seule liste blanche, pas de dérive.
// Aucun script, aucun événement (onclick…), aucun lien javascript: : tout ce qui n'est pas
// explicitement autorisé est supprimé.

const TAGS = new Set([
  'p', 'br', 'div', 'span', 'strong', 'b', 'em', 'i', 'u', 's', 'strike', 'del', 'ins',
  'sub', 'sup', 'h1', 'h2', 'h3', 'h4', 'ul', 'ol', 'li', 'blockquote', 'a', 'hr',
  'pre', 'code', 'mark',
]);
const VOID = new Set(['br', 'hr']);
const BLOCK = new Set(['p', 'div', 'h1', 'h2', 'h3', 'h4', 'ul', 'ol', 'blockquote', 'pre', 'hr']);
// Balises dont le contenu est supprimé en entier.
const DROP = new Set([
  'script', 'style', 'iframe', 'object', 'embed', 'noscript', 'template', 'textarea', 'title', 'svg',
  'math', 'head', 'select', 'option', 'form', 'button', 'input', 'audio', 'video', 'canvas', 'applet',
]);
const MAX_INPUT = 40000;
const MAX_DEPTH = 24;
const CTRL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };
export function decodeEntities(s) {
  return String(s).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const n = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : '';
    }
    return NAMED[e.toLowerCase()] ?? m;
  });
}
const escText = (s) => s
  .replace(/&(?!(?:[a-z]{2,8}|#\d{1,7}|#x[0-9a-f]{1,6});)/gi, '&amp;')
  .replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escAttr = (s) => s
  .replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
export const escapeHtml = (s) => String(s ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// ── Liens ────────────────────────────────────────────────────────────────────
// Accepte une adresse web, un email ou un numéro ; refuse tout autre schéma.
export function normalizeLink(raw) {
  let u = decodeEntities(String(raw ?? ''))
    .replace(/[\u0000-\u0020\u007f-\u009f\u200b-\u200f\u2028\u2029\ufeff]/g, '')
    .slice(0, 500);
  if (!u || u[0] === '#') return '';
  if (/^[^\s@/:]+@[^\s@/:]+\.[a-z]{2,}$/i.test(u)) u = 'mailto:' + u;
  else if (/^\+?\d[\d().-]{5,}$/.test(u)) u = 'tel:' + u;
  else if (/^(https?:|mailto:|tel:)/i.test(u)) { /* ok */ }
  else if (/^[a-z][a-z0-9+.-]*:/i.test(u)) return '';          // javascript:, data:, vbscript:…
  else if (u.startsWith('//')) u = 'https:' + u;
  else u = 'https://' + u.replace(/^\/+/, '');
  return u.replace(/"/g, '%22').replace(/'/g, '%27').replace(/</g, '%3C')
          .replace(/>/g, '%3E').replace(/`/g, '%60');
}

// ── Styles CSS autorisés (couleurs, tailles, polices, alignement…) ──────────
const COLOR = /^(?:#[0-9a-f]{3,8}|rgba?\(\s*\d{1,3}(?:\.\d+)?%?\s*[, ]\s*\d{1,3}(?:\.\d+)?%?\s*[, ]\s*\d{1,3}(?:\.\d+)?%?\s*(?:[,/]\s*[\d.]+%?\s*)?\)|hsla?\(\s*[\d.]+(?:deg)?\s*,\s*[\d.]+%\s*,\s*[\d.]+%\s*(?:,\s*[\d.]+%?\s*)?\)|[a-z]{3,24})$/i;
const FONTS = new Set([
  'arial', 'helvetica', 'helvetica neue', 'verdana', 'geneva', 'tahoma', 'trebuchet ms', 'georgia',
  'times new roman', 'times', 'palatino', 'palatino linotype', 'book antiqua', 'courier new', 'courier',
  'comic sans ms', 'impact', 'brush script mt', 'lucida console', 'segoe ui', 'system-ui', 'inter',
  'dm sans', 'serif', 'sans-serif', 'monospace', 'cursive',
]);
const SIZE_WORDS = new Set([
  'xx-small', 'x-small', 'small', 'medium', 'large', 'x-large', 'xx-large', 'xxx-large',
  'smaller', 'larger',
]);
const lengthOk = (v, max, min = -max) => {
  const m = /^(-?\d{1,3}(?:\.\d+)?)(px|pt|em|rem|%)$/.exec(v);
  return !!m && +m[1] <= max && +m[1] >= min;
};
const STYLE_RULES = {
  'color': (v) => COLOR.test(v) && v,
  'background-color': (v) => COLOR.test(v) && v,
  'font-size': (v) => (SIZE_WORDS.has(v) || (lengthOk(v, 120, 0.5) && !v.startsWith('-'))) && v,
  'font-family': (v) => {
    const parts = v.split(',').map((t) => t.trim().replace(/^["']|["']$/g, '').trim().toLowerCase());
    if (!parts.length || parts.length > 6 || !parts.every((t) => FONTS.has(t))) return false;
    return parts.map((t) => (t.includes(' ') ? `'${t.replace(/\b\w/g, (c) => c.toUpperCase())}'` : t)).join(', ');
  },
  'font-weight': (v) => /^(?:normal|bold|bolder|lighter|[1-9]00)$/.test(v) && v,
  'font-style': (v) => /^(?:normal|italic|oblique)$/.test(v) && v,
  'text-decoration': (v) => /^(?:none|(?:underline|line-through|overline)(?: (?:underline|line-through|overline))*)$/.test(v) && v,
  'text-decoration-line': (v) => /^(?:none|(?:underline|line-through|overline)(?: (?:underline|line-through|overline))*)$/.test(v) && v,
  'text-align': (v) => /^(?:left|right|center|justify|start|end)$/.test(v) && v,
  'text-transform': (v) => /^(?:none|uppercase|lowercase|capitalize)$/.test(v) && v,
  'line-height': (v) => /^(?:normal|\d(?:\.\d{1,2})?|\d{2,3}%|\d(?:\.\d{1,2})?em|\d{1,3}px)$/.test(v) && v,
  'letter-spacing': (v) => /^-?\d(?:\.\d{1,2})?(?:px|em)$/.test(v) && v,
  'margin-left': (v) => lengthOk(v, 200, 0) && v,
  'padding-left': (v) => lengthOk(v, 200, 0) && v,
  'text-indent': (v) => lengthOk(v, 200, 0) && v,
  'margin-top': (v) => lengthOk(v, 60, 0) && v,
  'margin-bottom': (v) => lengthOk(v, 60, 0) && v,
};
export function cleanStyle(raw) {
  const css = decodeEntities(String(raw ?? '')).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\\/g, '');
  const out = [];
  for (const decl of css.split(';').slice(0, 30)) {
    const i = decl.indexOf(':');
    if (i < 1) continue;
    const prop = decl.slice(0, i).trim().toLowerCase();
    const val = decl.slice(i + 1).replace(/!important/i, '').trim().replace(/\s+/g, ' ').toLowerCase();
    const rule = STYLE_RULES[prop];
    if (!rule || !val || val.length > 140) continue;
    const ok = rule(val);
    if (ok) out.push(`${prop}: ${ok}`);
    if (out.length >= 12) break;
  }
  return out.join('; ');
}

function parseAttrs(str) {
  const attrs = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m, n = 0;
  while ((m = re.exec(str)) && n++ < 16) {
    const k = m[1].toLowerCase();
    if (!(k in attrs)) attrs[k] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? '');
  }
  return attrs;
}

// ── Nettoyeur principal : HTML quelconque → HTML sûr ────────────────────────
export function sanitizeBio(input) {
  const src = String(input ?? '').slice(0, MAX_INPUT).replace(CTRL, '');
  const re = /<!--[\s\S]*?-->|<\/?([a-zA-Z][a-zA-Z0-9:-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/g;
  let out = '', last = 0, m, skip = null;
  const stack = [];
  const text = (t) => { if (!skip && t) out += escText(t); };

  while ((m = re.exec(src))) {
    text(src.slice(last, m.index));
    last = re.lastIndex;
    if (!m[1]) continue;                                   // commentaire
    const isClose = m[0][1] === '/';
    const orig = m[1].toLowerCase();
    if (skip) { if (isClose && orig === skip) skip = null; continue; }
    if (DROP.has(orig)) { if (!isClose && !/\/\s*>$/.test(m[0])) skip = orig; continue; }
    const name = orig === 'font' ? 'span' : orig;
    if (!TAGS.has(name)) continue;                         // balise inconnue : on garde le texte

    if (isClose) {
      const i = stack.lastIndexOf(name);
      if (i === -1) continue;
      while (stack.length > i) out += `</${stack.pop()}>`;
      continue;
    }
    if (BLOCK.has(name) && stack[stack.length - 1] === 'p') out += `</${stack.pop()}>`;   // pas de bloc dans un <p>
    if (VOID.has(name)) { out += `<${name}>`; continue; }
    if (stack.length >= MAX_DEPTH) continue;
    if (name === 'a' && stack.includes('a')) continue;

    const attrs = parseAttrs(m[2]);
    let style = attrs.style || '';
    if (orig === 'font') {                                 // anciens navigateurs : <font color face>
      if (attrs.color) style += `;color:${attrs.color}`;
      if (attrs.face) style += `;font-family:${attrs.face}`;
    }
    style = cleanStyle(style);

    let tag = `<${name}`;
    if (name === 'a') {
      const href = normalizeLink(attrs.href);
      if (!href) continue;                                 // lien invalide : texte conservé
      tag += ` href="${escAttr(href)}" target="_blank" rel="noopener noreferrer nofollow ugc"`;
    }
    if (style) tag += ` style="${escAttr(style)}"`;
    out += tag + '>';
    stack.push(name);
  }
  text(src.slice(last));
  while (stack.length) out += `</${stack.pop()}>`;
  return out.trim();
}

// ── Affichage : gère aussi les anciennes bios en texte brut ─────────────────
const KNOWN_TAG = /<\/?(?:p|br|div|span|strong|b|em|i|u|s|h[1-4]|ul|ol|li|blockquote|a|hr|pre|code|mark|sub|sup|strike|del|ins|font)\b[^>]*>/i;
export function renderBio(raw) {
  const s = String(raw ?? '');
  if (!s.trim()) return '';
  if (KNOWN_TAG.test(s)) return sanitizeBio(s);
  return s.replace(CTRL, '').trim().split(/\n{2,}/)
    .map((para) => `<p>${escText(para).replace(/\r?\n/g, '<br>')}</p>`).join('');
}

// Version texte brut (aperçus, exports…).
export function bioToText(raw) {
  return decodeEntities(
    renderBio(raw)
      .replace(/<li[^>]*>/gi, '• ')
      .replace(/<br\s*\/?>|<\/(?:p|div|li|h[1-4]|blockquote|pre)>|<hr[^>]*>/gi, '\n')
      .replace(/<[^>]+>/g, ''),
  ).replace(/\u00a0/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}
