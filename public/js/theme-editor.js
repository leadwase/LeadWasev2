// Éditeur d'apparence du profil : thèmes prêts à l'emploi, sélecteurs de couleurs,
// aperçu en direct et alertes de lisibilité.
import {
  THEME_DEFAULTS, THEME_GROUPS, PRESETS, resolveTheme, sanitizeTheme, normalizeHex,
  applyTheme, contrastWarnings,
} from './theme.js';

const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };

export function mountThemeEditor(host, opts = {}) {
  let theme = resolveTheme(opts.value);
  const inputs = {};          // key → { color, hex, transparent? }

  const root = el('div', 'th-ed');
  host.replaceChildren(root);

  // ── Thèmes prêts à l'emploi ──
  root.append(el('div', 'th-title', 'Thèmes prêts à l\'emploi'));
  const presets = el('div', 'th-presets');
  PRESETS.forEach((p) => {
    const full = resolveTheme(p.theme);
    const b = el('button', 'th-preset');
    b.type = 'button';
    b.innerHTML = `<span class="th-chip" style="background:linear-gradient(135deg,${full.waveFrom},${full.waveTo})"></span><span>${p.name}</span>`;
    b.addEventListener('click', () => { theme = full; refresh(); changed(); });
    presets.append(b);
  });
  root.append(presets);

  // ── Disposition : couleurs à gauche, aperçu à droite ──
  const layout = el('div', 'th-layout');
  const controls = el('div', 'th-controls');
  const previewCol = el('div', 'th-previewcol');
  layout.append(controls, previewCol);
  root.append(layout);

  THEME_GROUPS.forEach((grp) => {
    controls.append(el('div', 'th-title', grp.title));
    grp.items.forEach(([key, label, o = {}]) => {
      const row = el('div', 'th-row');
      const lab = el('label', 'th-label', label);
      const color = el('input', 'th-color'); color.type = 'color';
      const hex = el('input', 'th-hex'); hex.type = 'text'; hex.maxLength = 7; hex.spellcheck = false;
      hex.setAttribute('aria-label', label + ' (code hexadécimal)');
      color.setAttribute('aria-label', label);
      color.addEventListener('input', () => { theme[key] = color.value; refresh(true); changed(); });
      hex.addEventListener('input', () => {
        const h = normalizeHex(hex.value.startsWith('#') ? hex.value : '#' + hex.value);
        hex.classList.toggle('bad', !h);
        if (h) { theme[key] = h; refresh(true); changed(); }
      });
      row.append(lab, color, hex);
      inputs[key] = { color, hex };
      if (o.transparentOption) {
        const t = el('label', 'th-transp');
        const cb = document.createElement('input'); cb.type = 'checkbox';
        t.append(cb, document.createTextNode(' Transparent'));
        cb.addEventListener('change', () => { theme[key] = cb.checked ? '' : (color.value || '#ffffff'); refresh(); changed(); });
        row.append(t);
        inputs[key].transparent = cb;
      }
      controls.append(row);
    });
  });

  const reset = el('button', 'th-reset', 'Rétablir les couleurs d\'origine');
  reset.type = 'button';
  reset.addEventListener('click', () => { theme = resolveTheme({}); refresh(); changed(); });
  controls.append(reset);

  // ── Aperçu en direct (reprend la mise en page du profil) ──
  previewCol.append(el('div', 'th-title', 'Aperçu'));
  const preview = el('div', 'th-preview');
  preview.innerHTML = `
    <div class="thp-waves"></div>
    <div class="thp-head"><span class="thp-brand">Lead<em>Wase</em></span><span class="thp-pill">✓ Profil vérifié</span></div>
    <div class="thp-card">
      <div class="thp-id"><span class="thp-av">AB</span><div><div class="thp-name">Prénom Nom</div><div class="thp-job">Titre / Poste</div></div></div>
      <div class="thp-bio">Votre bio, avec <b>mise en forme</b> et <a>liens</a>.</div>
      <div class="thp-btns"><span class="thp-save">Enregistrer</span><span class="thp-main">Échanger</span></div>
      <div class="thp-tiles"><span class="thp-tile"><i></i>Téléphone</span><span class="thp-tile"><i></i>Email</span></div>
      <div class="thp-social"><span class="thp-tile">LinkedIn</span><span class="thp-tile">Instagram</span></div>
      <div class="thp-rdv">Prendre rendez-vous</div>
    </div>`;
  previewCol.append(preview);
  const warn = el('div', 'th-warn'); warn.hidden = true;
  previewCol.append(warn);

  function refresh(keepFields) {
    applyTheme(theme, preview);
    preview.style.background = 'var(--t-bg)';
    for (const [key, ctl] of Object.entries(inputs)) {
      const v = theme[key];
      if (ctl.transparent) {
        ctl.transparent.checked = !v;
        ctl.color.disabled = ctl.hex.disabled = !v ? true : false;
      }
      if (!keepFields) {
        ctl.color.value = v || '#ffffff';
        ctl.hex.value = v || '';
        ctl.hex.classList.remove('bad');
      } else if (document.activeElement === ctl.color) ctl.hex.value = v;
      else if (document.activeElement === ctl.hex) ctl.color.value = v;
    }
    const w = contrastWarnings(theme);
    warn.hidden = !w.length;
    warn.innerHTML = w.length ? '<b>⚠ Lisibilité :</b><ul>' + w.map((m) => `<li>${m}</li>`).join('') + '</ul>' : '';
  }
  function changed() { if (opts.onChange) opts.onChange(); }

  refresh();
  return {
    // Thème à enregistrer : seulement les couleurs qui diffèrent du design d'origine.
    getTheme() {
      const t = sanitizeTheme(theme);
      const out = {};
      for (const k of Object.keys(THEME_DEFAULTS)) if (k in t && t[k] !== THEME_DEFAULTS[k]) out[k] = t[k];
      return out;
    },
    setTheme(v) { theme = resolveTheme(v); refresh(); },
  };
}
