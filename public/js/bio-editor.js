// Éditeur de bio « type Word » : gras, italique, souligné, barré, indice/exposant, titres, police,
// taille, couleur du texte, surlignage, casse, alignement, listes à puces / numérotées, retraits,
// interligne, citation, code, lien, ligne de séparation, emoji, effacer la mise en forme.
// Le contenu est toujours nettoyé (bio-sanitize.js) avant enregistrement et avant affichage.
import { sanitizeBio, renderBio, normalizeLink, escapeHtml } from './bio-sanitize.js';

const SVG = (p, fill) => `<svg viewBox="0 0 24 24" width="18" height="18" fill="${fill ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${p}</svg>`;
const ICON = {
  undo: SVG('<path d="M9 14L4 9l5-5"/><path d="M4 9h10a6 6 0 010 12h-3"/>'),
  redo: SVG('<path d="M15 14l5-5-5-5"/><path d="M20 9H10a6 6 0 000 12h3"/>'),
  left: SVG('<path d="M3 6h18M3 12h12M3 18h16"/>'),
  center: SVG('<path d="M3 6h18M7 12h10M5 18h14"/>'),
  right: SVG('<path d="M3 6h18M9 12h12M5 18h16"/>'),
  justify: SVG('<path d="M3 6h18M3 12h18M3 18h18"/>'),
  ul: SVG('<path d="M9 6h12M9 12h12M9 18h12"/><circle cx="4" cy="6" r="1.2"/><circle cx="4" cy="12" r="1.2"/><circle cx="4" cy="18" r="1.2"/>', true),
  ol: SVG('<path d="M10 6h11M10 12h11M10 18h11"/><path d="M3.5 4.5L5 3.5V9M3 14.5c.4-1.2 2.7-1.2 2.7.3 0 1.1-2.5 2-2.7 3.2h3"/>'),
  indent: SVG('<path d="M3 6h18M11 12h10M11 18h10M3 9l3 3-3 3"/>'),
  outdent: SVG('<path d="M3 6h18M11 12h10M11 18h10M6 9l-3 3 3 3"/>'),
  link: SVG('<path d="M10 13a5 5 0 007 0l3-3a5 5 0 00-7-7l-1 1"/><path d="M14 11a5 5 0 00-7 0l-3 3a5 5 0 007 7l1-1"/>'),
  unlink: SVG('<path d="M10 13a5 5 0 007 0l3-3a5 5 0 00-7-7l-1 1"/><path d="M14 11a5 5 0 00-7 0l-3 3a5 5 0 007 7l1-1"/><path d="M4 4l16 16"/>'),
  hr: SVG('<path d="M3 12h18"/><path d="M7 7h10M7 17h10" opacity=".4"/>'),
  emoji: SVG('<circle cx="12" cy="12" r="9"/><path d="M8 14s1.5 2 4 2 4-2 4-2M9 9h.01M15 9h.01"/>'),
  clear: SVG('<path d="M4 7V4h16v3M9 20h6M12 4v16"/><path d="M3 21L21 3" opacity=".9"/>'),
};

const FONTS = [
  ['Police', ''], ['Par défaut', 'inherit'], ['Arial', 'Arial, Helvetica, sans-serif'],
  ['Verdana', 'Verdana, Geneva, sans-serif'], ['Trebuchet MS', "'Trebuchet MS', sans-serif"],
  ['Tahoma', 'Tahoma, Geneva, sans-serif'], ['Georgia', 'Georgia, serif'],
  ['Times New Roman', "'Times New Roman', Times, serif"], ['Palatino', "'Palatino Linotype', Palatino, serif"],
  ['Courier New', "'Courier New', Courier, monospace"], ['Comic Sans', "'Comic Sans MS', cursive"],
  ['Impact', 'Impact, sans-serif'], ['Script', "'Brush Script MT', cursive"],
];
const SIZES = [10, 12, 14, 16, 18, 20, 24, 28, 32, 40, 48];
const BLOCKS = [['Paragraphe', 'p'], ['Titre 1', 'h1'], ['Titre 2', 'h2'], ['Titre 3', 'h3'], ['Citation', 'blockquote'], ['Code', 'pre']];
const LINE_HEIGHTS = ['1', '1.15', '1.5', '1.8', '2', '2.5'];
const COLORS = [
  '#000000', '#434343', '#666666', '#999999', '#cccccc', '#ffffff',
  '#e53935', '#fb8c00', '#fdd835', '#43a047', '#1e88e5', '#8e24aa',
  '#b71c1c', '#e65100', '#f9a825', '#1a7a3c', '#0d47a1', '#4a148c',
  '#ff8a80', '#ffcc80', '#fff59d', '#a5d6a7', '#90caf9', '#ce93d8',
];
const EMOJIS = ['😀', '😊', '😍', '😎', '🤝', '👍', '👋', '🙏', '💪', '🔥', '⭐', '✨', '🎯', '🚀', '💡', '📱', '📞', '✉️', '🌍', '🏆', '💼', '📈', '✅', '❤️', '🎉', '☀️', '🌱', '💎'];

const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };

export function mountBioEditor(host, opts = {}) {
  const maxText = opts.maxText ?? 2500;
  const maxHtml = opts.maxHtml ?? 9000;

  const root = el('div', 'bio-ed');
  const bar = el('div', 'bio-tb');
  bar.setAttribute('role', 'toolbar');
  bar.setAttribute('aria-label', 'Mise en forme de la bio');
  const area = el('div', 'bio-area bio-rich');
  area.contentEditable = 'true';
  area.spellcheck = true;
  area.setAttribute('role', 'textbox');
  area.setAttribute('aria-multiline', 'true');
  area.setAttribute('aria-label', 'Bio');
  area.dataset.placeholder = opts.placeholder || 'Décrivez votre activité… Mettez en forme comme dans Word.';
  const foot = el('div', 'bio-foot');
  const count = el('span', 'bio-count');
  foot.append(count, el('span', 'bio-hint', 'Ctrl+B gras · Ctrl+I italique · Ctrl+U souligné · Ctrl+K lien'));
  root.append(bar, area, foot);
  host.replaceChildren(root);

  // ── Sélection : on la mémorise pour les menus/champs qui prennent le focus ──
  let saved = null;
  document.addEventListener('selectionchange', () => {
    const s = window.getSelection();
    if (s && s.rangeCount && area.contains(s.anchorNode)) { saved = s.getRangeAt(0).cloneRange(); syncState(); }
  });
  const restore = () => {
    const s = window.getSelection();
    const inside = s.rangeCount > 0 && area.contains(s.anchorNode);
    area.focus({ preventScroll: true });
    if (!inside && saved) { s.removeAllRanges(); s.addRange(saved); }
  };
  // Une ligne = un paragraphe : évite les <p> imbriqués quand on aligne/formate du texte avec des <br>.
  const splitBreaks = () => {
    area.querySelectorAll('p').forEach((p) => {
      const kids = [...p.childNodes];
      const brs = kids.filter((n) => n.nodeName === 'BR');
      const trailing = kids.length && kids[kids.length - 1].nodeName === 'BR' ? 1 : 0;
      if (brs.length - trailing < 1) return;
      const parts = [[]];
      kids.forEach((n) => { if (n.nodeName === 'BR') parts.push([]); else parts[parts.length - 1].push(n); });
      if (parts.length > 1 && !parts[parts.length - 1].length) parts.pop();
      const frag = document.createDocumentFragment();
      parts.forEach((nodes) => {
        const np = p.cloneNode(false);
        if (nodes.length) nodes.forEach((n) => np.append(n)); else np.append(document.createElement('br'));
        frag.append(np);
      });
      p.replaceWith(frag);
    });
  };
  const cmd = (name, val = null) => { document.execCommand('styleWithCSS', false, true); return document.execCommand(name, false, val); };
  // Retire une propriété de style sur les éléments touchés par la sélection (sans effacer le reste).
  const stripStyle = (prop) => {
    const s = window.getSelection();
    area.querySelectorAll(`[style*="${prop}"]`).forEach((n) => { if (s.rangeCount && s.containsNode(n, true)) n.style.removeProperty(prop); });
    area.querySelectorAll('font[color], font[face]').forEach((n) => { if (s.rangeCount && s.containsNode(n, true)) n.removeAttribute(prop === 'color' ? 'color' : 'face'); });
  };
  const run = (fn) => { restore(); fn(); changed(); };

  // ── Fabrique de contrôles ──
  const toggles = [];
  const group = () => { const g = el('div', 'bio-grp'); bar.append(g); return g; };
  const button = (g, html, title, onClick, state) => {
    const b = el('button', 'bio-btn', html);
    b.type = 'button'; b.title = title; b.setAttribute('aria-label', title);
    b.addEventListener('mousedown', (e) => e.preventDefault());       // garde la sélection
    b.addEventListener('click', onClick);
    if (state) toggles.push([b, state]);
    g.append(b); return b;
  };
  const select = (g, title, options, onChange, cls = '') => {
    const s = el('select', 'bio-sel ' + cls);
    s.title = title; s.setAttribute('aria-label', title);
    options.forEach(([label, value]) => s.append(new Option(label, value)));
    s.addEventListener('change', () => { const v = s.value; if (v !== '') onChange(v); if (!cls.includes('keep')) s.selectedIndex = 0; });
    g.append(s); return s;
  };

  // ── Fenêtres flottantes (couleurs, lien, emoji) ──
  let openPop = null;
  const closePop = () => { if (openPop) { openPop.hidden = true; openPop = null; } };
  document.addEventListener('mousedown', (e) => { if (openPop && !openPop.contains(e.target) && !openPop.__btn.contains(e.target)) closePop(); });
  const popover = (g, btn, build) => {
    const p = el('div', 'bio-pop'); p.hidden = true; p.__btn = btn;
    build(p); g.style.position = 'relative'; g.append(p);
    btn.addEventListener('click', () => {
      const wasOpen = openPop === p; closePop();
      if (!wasOpen) { p.hidden = false; openPop = p; p.dispatchEvent(new Event('open')); }
    });
    return p;
  };

  // Groupe 1 : annuler / rétablir
  let g = group();
  button(g, ICON.undo, 'Annuler (Ctrl+Z)', () => run(() => cmd('undo')));
  button(g, ICON.redo, 'Rétablir (Ctrl+Y)', () => run(() => cmd('redo')));

  // Groupe 2 : style de paragraphe, police, taille
  g = group();
  const blockSel = select(g, 'Style de paragraphe', BLOCKS, (v) => run(() => cmd('formatBlock', `<${v}>`)), 'keep bio-sel-block');
  select(g, 'Police', FONTS, (v) => run(() => {
    if (v === 'inherit') { stripStyle('font-family'); return; }
    cmd('fontName', v);
  }), 'bio-sel-font');
  let lastSize = 16;
  const fixSizes = (px) => area.querySelectorAll('font[size="7"], span[style*="xxx-large"]').forEach((n) => {
    let target = n;
    if (n.tagName === 'FONT') {
      target = document.createElement('span');
      while (n.firstChild) target.append(n.firstChild);
      n.replaceWith(target);
    }
    target.style.fontSize = px + 'px';
    target.querySelectorAll('[style*="font-size"]').forEach((c) => c.style.removeProperty('font-size'));
  });
  select(g, 'Taille du texte', [['Taille', ''], ...SIZES.map((n) => [String(n), String(n)])], (v) => run(() => {
    lastSize = +v; cmd('fontSize', '7'); fixSizes(lastSize);
  }), 'bio-sel-size');

  // Groupe 3 : styles de caractères
  g = group();
  button(g, '<b>B</b>', 'Gras (Ctrl+B)', () => run(() => cmd('bold')), 'bold');
  button(g, '<i>I</i>', 'Italique (Ctrl+I)', () => run(() => cmd('italic')), 'italic');
  button(g, '<u>U</u>', 'Souligné (Ctrl+U)', () => run(() => cmd('underline')), 'underline');
  button(g, '<s>S</s>', 'Barré', () => run(() => cmd('strikeThrough')), 'strikeThrough');
  button(g, 'x<sub>2</sub>', 'Indice', () => run(() => cmd('subscript')), 'subscript');
  button(g, 'x<sup>2</sup>', 'Exposant', () => run(() => cmd('superscript')), 'superscript');

  // Groupe 4 : couleurs, surlignage, casse
  g = group();
  const palette = (g, html, title, apply) => {
    const b = button(g, html, title, () => {});
    popover(g, b, (p) => {
      p.classList.add('bio-pop-colors');
      const grid = el('div', 'bio-colors');
      COLORS.forEach((c) => {
        const sw = el('button', 'bio-sw'); sw.type = 'button'; sw.style.background = c; sw.title = c;
        sw.addEventListener('mousedown', (e) => e.preventDefault());
        sw.addEventListener('click', () => { run(() => apply(c)); closePop(); });
        grid.append(sw);
      });
      const custom = el('label', 'bio-custom', 'Autre couleur… ');
      const inp = document.createElement('input'); inp.type = 'color'; inp.value = '#1a7a3c';
      inp.addEventListener('change', () => { run(() => apply(inp.value)); closePop(); });
      custom.append(inp);
      const none = el('button', 'bio-none', 'Aucune couleur'); none.type = 'button';
      none.addEventListener('mousedown', (e) => e.preventDefault());
      none.addEventListener('click', () => { run(() => apply(null)); closePop(); });
      p.append(grid, custom, none);
    });
  };
  palette(g, '<span class="bio-ico-a">A</span>', 'Couleur du texte', (c) => {
    if (c) cmd('foreColor', c); else stripStyle('color');
  });
  palette(g, '<span class="bio-ico-hl">ab</span>', 'Surlignage', (c) => {
    if (c) { if (!cmd('hiliteColor', c)) cmd('backColor', c); } else { if (!cmd('hiliteColor', 'transparent')) cmd('backColor', 'transparent'); }
  });
  const convert = {
    upper: (t) => t.toLocaleUpperCase('fr'),
    lower: (t) => t.toLocaleLowerCase('fr'),
    title: (t) => t.toLocaleLowerCase('fr').replace(/(^|[\s\-'’(«"])(\p{L})/gu, (m, a, b) => a + b.toLocaleUpperCase('fr')),
  };
  select(g, 'Majuscules / minuscules', [['Aa Casse', ''], ['MAJUSCULES', 'upper'], ['minuscules', 'lower'], ['Première Lettre', 'title']], (mode) => run(() => {
    const sel = window.getSelection();
    if (!sel.rangeCount || sel.isCollapsed) return;
    const r = sel.getRangeAt(0);
    const rootNode = r.commonAncestorContainer.nodeType === 3 ? r.commonAncestorContainer.parentNode : r.commonAncestorContainer;
    const walker = document.createTreeWalker(rootNode, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (walker.nextNode()) if (r.intersectsNode(walker.currentNode)) nodes.push(walker.currentNode);
    const [sc, so, ec, eo] = [r.startContainer, r.startOffset, r.endContainer, r.endOffset];
    nodes.forEach((n) => {
      const s = n === sc ? so : 0;
      const e = n === ec ? eo : n.data.length;
      n.data = n.data.slice(0, s) + convert[mode](n.data.slice(s, e)) + n.data.slice(e);
    });
    // Modifier le texte déplace la sélection : on la remet pour pouvoir enchaîner (couleur, gras…).
    const nr = document.createRange();
    nr.setStart(sc, Math.min(so, sc.nodeType === 3 ? sc.data.length : sc.childNodes.length));
    nr.setEnd(ec, Math.min(eo, ec.nodeType === 3 ? ec.data.length : ec.childNodes.length));
    sel.removeAllRanges(); sel.addRange(nr);
  }), 'bio-sel-case');

  // Groupe 5 : alignement
  g = group();
  button(g, ICON.left, 'Aligner à gauche', () => run(() => cmd('justifyLeft')), 'justifyLeft');
  button(g, ICON.center, 'Centrer', () => run(() => cmd('justifyCenter')), 'justifyCenter');
  button(g, ICON.right, 'Aligner à droite', () => run(() => cmd('justifyRight')), 'justifyRight');
  button(g, ICON.justify, 'Justifier', () => run(() => cmd('justifyFull')), 'justifyFull');

  // Groupe 6 : listes, retraits, interligne
  g = group();
  button(g, ICON.ul, 'Liste à puces', () => run(() => cmd('insertUnorderedList')), 'insertUnorderedList');
  button(g, ICON.ol, 'Liste numérotée', () => run(() => cmd('insertOrderedList')), 'insertOrderedList');
  button(g, ICON.outdent, 'Diminuer le retrait', () => run(() => cmd('outdent')));
  button(g, ICON.indent, 'Augmenter le retrait', () => run(() => cmd('indent')));
  select(g, 'Interligne', [['Interligne', ''], ...LINE_HEIGHTS.map((v) => [v, v])], (v) => run(() => {
    const s = window.getSelection();
    if (!s.rangeCount) return;
    area.querySelectorAll('p, div, h1, h2, h3, h4, li, blockquote, pre').forEach((b) => {
      if (s.containsNode(b, true) && !b.querySelector('p, div, li, h1, h2, h3, h4, blockquote, pre')) b.style.lineHeight = v;
    });
  }), 'bio-sel-lh');

  // Groupe 7 : lien, séparateur, emoji, effacer
  g = group();
  const linkBtn = button(g, ICON.link, 'Insérer / modifier un lien (Ctrl+K)', () => {}, null);
  const linkPop = popover(g, linkBtn, (p) => {
    p.classList.add('bio-pop-link');
    const txt = el('input', 'bio-in'); txt.placeholder = 'Texte à afficher (facultatif)'; txt.type = 'text';
    const url = el('input', 'bio-in'); url.placeholder = 'Adresse : https://… , email ou numéro'; url.type = 'text';
    const err = el('div', 'bio-err'); err.hidden = true;
    const ok = el('button', 'bio-ok', 'Appliquer'); ok.type = 'button';
    const apply = () => {
      const href = normalizeLink(url.value);
      if (!href) { err.textContent = 'Adresse invalide (http, https, email ou téléphone).'; err.hidden = false; return; }
      err.hidden = true;
      run(() => {
        const s = window.getSelection();
        const anchor = s.anchorNode && (s.anchorNode.nodeType === 3 ? s.anchorNode.parentElement : s.anchorNode).closest?.('a');
        if (anchor && area.contains(anchor)) { anchor.setAttribute('href', href); if (txt.value.trim()) anchor.textContent = txt.value.trim(); }
        else if (s.isCollapsed || !s.rangeCount) {
          cmd('insertHTML', `<a href="${escapeHtml(href)}">${escapeHtml(txt.value.trim() || url.value.trim())}</a>&nbsp;`);
        } else cmd('createLink', href);
      });
      closePop();
    };
    ok.addEventListener('click', apply);
    url.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); apply(); } });
    p.append(txt, url, err, ok);
    p.addEventListener('open', () => {
      const s = window.getSelection();
      const a = saved && saved.startContainer && (saved.startContainer.nodeType === 3 ? saved.startContainer.parentElement : saved.startContainer).closest?.('a');
      url.value = a ? a.getAttribute('href') || '' : '';
      txt.value = ''; txt.hidden = !!(saved && !saved.collapsed) || !!a; err.hidden = true;
      setTimeout(() => url.focus(), 0);
    });
  });
  button(g, ICON.unlink, 'Retirer le lien', () => run(() => cmd('unlink')));
  button(g, ICON.hr, 'Ligne de séparation', () => run(() => cmd('insertHorizontalRule')));
  const emojiBtn = button(g, ICON.emoji, 'Emoji', () => {});
  popover(g, emojiBtn, (p) => {
    p.classList.add('bio-pop-emoji');
    EMOJIS.forEach((em) => {
      const b = el('button', 'bio-em', em); b.type = 'button';
      b.addEventListener('mousedown', (e) => e.preventDefault());
      b.addEventListener('click', () => { run(() => cmd('insertText', em)); closePop(); });
      p.append(b);
    });
  });
  button(g, ICON.clear, 'Effacer la mise en forme', () => run(() => {
    cmd('removeFormat'); cmd('unlink');
    const s = window.getSelection();
    area.querySelectorAll('[style]').forEach((n) => { if (s.rangeCount && s.containsNode(n, true)) n.removeAttribute('style'); });
    cmd('formatBlock', '<p>');
  }));

  // ── État des boutons (gras actif, bloc courant…) ──
  function syncState() {
    toggles.forEach(([b, name]) => { let on = false; try { on = document.queryCommandState(name); } catch { /* */ } b.classList.toggle('on', on); });
    try {
      const v = (document.queryCommandValue('formatBlock') || '').toLowerCase().replace(/[<>]/g, '');
      blockSel.value = BLOCKS.some(([, k]) => k === v) ? v : 'p';
    } catch { /* */ }
  }

  // ── Collage propre (Word, web…) : on garde la mise en forme utile, rien de dangereux ──
  area.addEventListener('paste', (e) => {
    e.preventDefault();
    const dt = e.clipboardData;
    const html = dt.getData('text/html');
    const plain = dt.getData('text/plain');
    const ins = html ? sanitizeBio(html) : renderBio(plain);
    document.execCommand('insertHTML', false, ins);
    splitBreaks(); changed();
  });
  area.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); linkBtn.click(); }
    if (e.key === 'Enter' && e.shiftKey) { e.preventDefault(); document.execCommand('insertParagraph'); }
  });

  // ── Compteur et limites ──
  const textLen = () => area.textContent.replace(/\u200b/g, '').trim().length;
  const isEmpty = () => !textLen() && !area.querySelector('hr, ul, ol');
  const getHTML = () => (isEmpty() ? '' : sanitizeBio(area.innerHTML).replace(/<p[^>]*><\/p>/g, '').replace(/(?:<(?:p|div)[^>]*><br><\/(?:p|div)>)+$/g, ''));
  function updateCount() {
    const n = textLen();
    count.textContent = `${n} / ${maxText} caractères`;
    count.classList.toggle('over', n > maxText);
    area.classList.toggle('is-empty', isEmpty());
  }
  function changed() {
    if (area.firstChild && area.firstChild.nodeType === 3 && area.textContent.trim()) { restore(); cmd('formatBlock', '<p>'); }
    fixSizes(lastSize);
    updateCount(); syncState();
    if (opts.onChange) opts.onChange();
  }
  area.addEventListener('input', changed);
  area.addEventListener('focus', () => { document.execCommand('defaultParagraphSeparator', false, 'p'); });

  const api = {
    setHTML(v) { area.innerHTML = renderBio(v) || '<p><br></p>'; splitBreaks(); saved = null; updateCount(); },
    getHTML,
    getText: () => area.innerText.trim(),
    isEmpty,
    focus: () => area.focus(),
    // Renvoie un message d'erreur, ou '' si tout est bon.
    validate() {
      if (textLen() > maxText) return `La bio est trop longue (${textLen()} / ${maxText} caractères).`;
      if (getHTML().length > maxHtml) return 'La mise en forme est trop lourde : simplifiez les couleurs/polices ou raccourcissez le texte.';
      return '';
    },
  };
  api.setHTML(opts.value || '');
  return api;
}
