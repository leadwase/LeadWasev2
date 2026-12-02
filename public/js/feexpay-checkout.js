/**
 * public/js/feexpay-checkout.js
 * Modale de paiement FeexPay partagée (Mobile Money Bénin + Carte bancaire).
 * Utilisation :
 *   LeadWaseCheckout.open({
 *     paymentId: 'xxxx',        // renvoyé par /api/orders/create, /subscriptions/create, ?action=buy-extra-card
 *     amount: 15000,
 *     onSuccess: (paymentId) => { ... redirection ... },
 *     onCancel:  () => { ... }  // optionnel
 *   });
 * Ne dépend d'aucun framework. Suppose que css/style.css est déjà chargé (variables --black, --green, etc.).
 */
(function () {
  const NETWORKS = [
    { id: 'mtn',     label: 'MTN Mobile Money', icon: '📱' },
    { id: 'moov',    label: 'Moov Money',       icon: '📲' },
    { id: 'celtiis', label: 'Celtiis Cash',     icon: '💠' },
    { id: 'coris',   label: 'Coris Money',      icon: '🏧' },
    { id: 'bmo',     label: 'B-MO',             icon: '🏦' },
  ];

  let injected = false;
  function injectStyles() {
    if (injected) return;
    injected = true;
    const css = `
    .fpay-overlay{position:fixed;inset:0;background:rgba(10,10,10,.6);display:flex;align-items:center;justify-content:center;z-index:9999;padding:16px}
    .fpay-modal{background:#fff;max-width:420px;width:100%;border-radius:4px;padding:28px;max-height:90vh;overflow-y:auto;font-family:inherit}
    .fpay-title{font-size:19px;font-weight:bold;color:var(--black,#0A0A0A);margin-bottom:4px}
    .fpay-sub{font-size:13px;color:var(--gray3,#888);margin-bottom:20px}
    .fpay-amount{font-size:26px;font-weight:bold;color:var(--black,#0A0A0A);margin-bottom:20px}
    .fpay-methods{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:8px}
    .fpay-method-btn{border:1px solid #ddd;border-radius:4px;padding:16px 10px;text-align:center;cursor:pointer;background:#fff;transition:.15s}
    .fpay-method-btn:hover{border-color:var(--green,#6ED62A)}
    .fpay-method-btn .fpay-icon{font-size:24px;display:block;margin-bottom:6px}
    .fpay-networks{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:16px}
    .fpay-net-btn{border:1px solid #ddd;border-radius:4px;padding:10px 8px;text-align:center;cursor:pointer;font-size:13px;font-weight:600;background:#fff}
    .fpay-net-btn.sel{border:2px solid var(--green,#6ED62A);background:#f3fbe9}
    .fpay-field{margin-bottom:12px}
    .fpay-field label{display:block;font-size:12px;font-weight:600;color:#555;margin-bottom:4px}
    .fpay-field input{width:100%;padding:11px;border:1px solid #ddd;border-radius:4px;font-size:15px;box-sizing:border-box}
    .fpay-row2{display:grid;grid-template-columns:1fr 1fr;gap:10px}
    .fpay-btn{width:100%;padding:14px;background:var(--black,#0A0A0A);color:#fff;border:none;border-radius:4px;font-weight:bold;font-size:15px;cursor:pointer;margin-top:6px}
    .fpay-btn:hover{background:var(--green,#6ED62A)}
    .fpay-btn:disabled{opacity:.6;cursor:not-allowed}
    .fpay-link{display:block;text-align:center;margin-top:14px;font-size:13px;color:#888;cursor:pointer;text-decoration:underline}
    .fpay-error{background:#fdeeee;color:#c0392b;padding:10px 12px;border-radius:4px;font-size:13px;margin-bottom:14px}
    .fpay-spinner{width:40px;height:40px;border:4px solid #eee;border-top-color:var(--green,#6ED62A);border-radius:50%;margin:10px auto 18px;animation:fpay-spin 1s linear infinite}
    @keyframes fpay-spin{to{transform:rotate(360deg)}}
    .fpay-center{text-align:center}
    .fpay-success-icon{font-size:48px;margin-bottom:10px}
    .fpay-close{position:absolute;top:14px;right:16px;cursor:pointer;font-size:20px;color:#999;background:none;border:none}
    .fpay-modal{position:relative}
    .fpay-hint{font-size:12px;color:#888;margin:-6px 0 14px}
    `;
    const style = document.createElement('style');
    style.textContent = css;
    document.head.appendChild(style);
  }

  function fmtAmount(a) {
    return Number(a || 0).toLocaleString('fr-FR') + ' FCFA';
  }

  function Checkout(opts) {
    injectStyles();
    const state = {
      paymentId: opts.paymentId,
      amount: opts.amount,
      method: null,
      network: null,
      phoneNumber: '',
      requiresOtp: false,
      pollTimer: null,
      pollStart: 0,
    };

    const overlay = document.createElement('div');
    overlay.className = 'fpay-overlay';
    const modal = document.createElement('div');
    modal.className = 'fpay-modal';
    overlay.appendChild(modal);

    function close() {
      if (state.pollTimer) clearInterval(state.pollTimer);
      overlay.remove();
    }
    function cancelAndClose() {
      close();
      if (opts.onCancel) opts.onCancel();
    }

    function render(html) { modal.innerHTML = html; }

    function screenMethods() {
      render(`
        <button class="fpay-close" aria-label="Fermer">✕</button>
        <div class="fpay-title">Choisissez un mode de paiement</div>
        <div class="fpay-amount">${fmtAmount(state.amount)}</div>
        <div class="fpay-methods">
          <div class="fpay-method-btn" data-m="momo"><span class="fpay-icon">📱</span>Mobile Money</div>
          <div class="fpay-method-btn" data-m="card"><span class="fpay-icon">💳</span>Carte bancaire</div>
        </div>
      `);
      modal.querySelector('.fpay-close').onclick = cancelAndClose;
      modal.querySelectorAll('.fpay-method-btn').forEach(b => {
        b.onclick = () => { state.method = b.dataset.m; state.method === 'momo' ? screenMomo() : screenCard(); };
      });
    }

    function screenMomo(error) {
      render(`
        <button class="fpay-close" aria-label="Fermer">✕</button>
        <div class="fpay-title">Mobile Money</div>
        <div class="fpay-sub">${fmtAmount(state.amount)} — choisissez votre réseau</div>
        ${error ? `<div class="fpay-error">${error}</div>` : ''}
        <div class="fpay-networks">
          ${NETWORKS.map(n => `<div class="fpay-net-btn${state.network === n.id ? ' sel' : ''}" data-n="${n.id}">${n.icon} ${n.label}</div>`).join('')}
        </div>
        <div class="fpay-field">
          <label>Numéro de téléphone</label>
          <input type="tel" id="fpay-phone" placeholder="Ex : 0166000000" value="${state.phoneNumber}">
        </div>
        <button class="fpay-btn" id="fpay-submit-momo">Payer ${fmtAmount(state.amount)}</button>
        <div class="fpay-link" id="fpay-back">← Changer de mode de paiement</div>
      `);
      modal.querySelector('.fpay-close').onclick = cancelAndClose;
      modal.querySelector('#fpay-back').onclick = screenMethods;
      modal.querySelectorAll('.fpay-net-btn').forEach(b => {
        b.onclick = () => { state.network = b.dataset.n; modal.querySelectorAll('.fpay-net-btn').forEach(x => x.classList.remove('sel')); b.classList.add('sel'); };
      });
      modal.querySelector('#fpay-submit-momo').onclick = submitMomo;
    }

    function screenCard(error) {
      render(`
        <button class="fpay-close" aria-label="Fermer">✕</button>
        <div class="fpay-title">Carte bancaire</div>
        <div class="fpay-sub">${fmtAmount(state.amount)} — paiement sécurisé via FeexPay</div>
        ${error ? `<div class="fpay-error">${error}</div>` : ''}
        <div class="fpay-field"><label>Email</label><input type="email" id="fpay-card-email" placeholder="vous@exemple.com"></div>
        <div class="fpay-field"><label>Téléphone</label><input type="tel" id="fpay-card-phone" placeholder="0166000000"></div>
        <div class="fpay-row2">
          <div class="fpay-field"><label>Ville</label><input type="text" id="fpay-card-city" value="Cotonou"></div>
          <div class="fpay-field"><label>Code postal</label><input type="text" id="fpay-card-zip" value="00229"></div>
        </div>
        <button class="fpay-btn" id="fpay-submit-card">Continuer vers le paiement →</button>
        <div class="fpay-link" id="fpay-back">← Changer de mode de paiement</div>
      `);
      modal.querySelector('.fpay-close').onclick = cancelAndClose;
      modal.querySelector('#fpay-back').onclick = screenMethods;
      modal.querySelector('#fpay-submit-card').onclick = submitCard;
    }

    function screenOtp(network, error) {
      const hint = network === 'bmo'
        ? 'Code reçu par SMS, valable 1 minute seulement.'
        : 'Entrez le code reçu par SMS pour confirmer le paiement.';
      render(`
        <div class="fpay-title">Code de confirmation</div>
        <div class="fpay-hint">${hint}</div>
        ${error ? `<div class="fpay-error">${error}</div>` : ''}
        <div class="fpay-field"><label>Code OTP</label><input type="text" inputmode="numeric" id="fpay-otp" placeholder="••••••"></div>
        <button class="fpay-btn" id="fpay-submit-otp">Confirmer</button>
        <div class="fpay-link" id="fpay-cancel-otp">Annuler</div>
      `);
      modal.querySelector('#fpay-submit-otp').onclick = submitOtp;
      modal.querySelector('#fpay-cancel-otp').onclick = async () => {
        try { await fetch('/api/webhook/payment?action=cancel', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ paymentId: state.paymentId }) }); } catch {}
        screenMomo();
      };
    }

    function screenWaiting() {
      render(`
        <div class="fpay-center">
          <div class="fpay-title">Confirmez sur votre téléphone</div>
          <div class="fpay-spinner"></div>
          <div class="fpay-sub" id="fpay-wait-msg">Une demande de paiement de ${fmtAmount(state.amount)} a été envoyée. Validez-la sur votre téléphone.</div>
          <div class="fpay-link" id="fpay-wait-cancel">Annuler et choisir un autre mode</div>
        </div>
      `);
      modal.querySelector('#fpay-wait-cancel').onclick = () => { if (state.pollTimer) clearInterval(state.pollTimer); screenMomo(); };
      startPolling();
    }

    function screenSuccess() {
      if (state.pollTimer) clearInterval(state.pollTimer);
      render(`
        <div class="fpay-center">
          <div class="fpay-success-icon">✅</div>
          <div class="fpay-title">Paiement confirmé</div>
          <div class="fpay-sub">Merci ! Nous finalisons votre commande...</div>
        </div>
      `);
      setTimeout(() => { close(); if (opts.onSuccess) opts.onSuccess(state.paymentId); }, 900);
    }

    function screenFailure(msg) {
      if (state.pollTimer) clearInterval(state.pollTimer);
      render(`
        <div class="fpay-center">
          <div class="fpay-success-icon">❌</div>
          <div class="fpay-title">Paiement échoué</div>
          <div class="fpay-sub">${msg || 'La transaction a été refusée ou annulée.'}</div>
          <button class="fpay-btn" id="fpay-retry">Réessayer</button>
        </div>
      `);
      modal.querySelector('#fpay-retry').onclick = screenMethods;
    }

    function isValidLocalPhone(phone) {
      let d = String(phone || '').replace(/\D/g, '');
      if (d.startsWith('229')) d = d.slice(3);
      if (d.length === 9 && !d.startsWith('0')) d = '0' + d;
      return /^0\d{9}$/.test(d);
    }

    async function submitMomo() {
      const phone = modal.querySelector('#fpay-phone').value.trim();
      if (!state.network) return screenMomo('Choisissez un réseau mobile money.');
      if (!phone) return screenMomo('Entrez votre numéro de téléphone.');
      if (!isValidLocalPhone(phone)) return screenMomo('Numéro invalide. Utilisez le format à 10 chiffres (ex : 0166000000).');
      state.phoneNumber = phone;
      const btn = modal.querySelector('#fpay-submit-momo');
      btn.disabled = true; btn.textContent = 'Envoi en cours...';
      try {
        const r = await fetch('/api/webhook/payment?action=initiate', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ paymentId: state.paymentId, method: 'momo', network: state.network, phoneNumber: phone }),
        });
        const d = await r.json();
        if (!d.success) return screenMomo(d.error || 'Échec de la demande de paiement.');
        state.requiresOtp = !!d.requiresOtp;
        if (d.status === 'FAILED') return screenFailure(d.message);
        if (state.requiresOtp) return screenOtp(state.network);
        return screenWaiting();
      } catch (e) {
        screenMomo('Erreur réseau. Vérifiez votre connexion et réessayez.');
      }
    }

    async function submitOtp() {
      const otp = modal.querySelector('#fpay-otp').value.trim();
      if (!otp) return screenOtp(state.network, 'Entrez le code reçu par SMS.');
      const btn = modal.querySelector('#fpay-submit-otp');
      btn.disabled = true; btn.textContent = 'Vérification...';
      try {
        const r = await fetch('/api/webhook/payment?action=confirm-otp', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ paymentId: state.paymentId, otp }),
        });
        const d = await r.json();
        if (!d.success) return screenOtp(state.network, d.error || 'Code invalide ou expiré.');
        if (d.status === 'success') return screenSuccess();
        if (d.status === 'failed') return screenFailure();
        return screenWaiting(); // Coris encore PENDING : on bascule sur le polling
      } catch (e) {
        screenOtp(state.network, 'Erreur réseau. Réessayez.');
      }
    }

    async function submitCard() {
      const email = modal.querySelector('#fpay-card-email').value.trim();
      const phone = modal.querySelector('#fpay-card-phone').value.trim();
      const city  = modal.querySelector('#fpay-card-city').value.trim();
      const zip   = modal.querySelector('#fpay-card-zip').value.trim();
      if (!email || !phone) return screenCard('Email et téléphone requis.');
      if (!isValidLocalPhone(phone)) return screenCard('Numéro invalide. Utilisez le format à 10 chiffres (ex : 0166000000).');
      const btn = modal.querySelector('#fpay-submit-card');
      btn.disabled = true; btn.textContent = 'Redirection...';
      try {
        const r = await fetch('/api/webhook/payment?action=initiate', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ paymentId: state.paymentId, method: 'card', phoneNumber: phone, email, city, zip, country: 'BJ' }),
        });
        const d = await r.json();
        if (!d.success || !d.payUrl) return screenCard(d.error || 'Impossible de générer le paiement par carte.');
        window.location.href = d.payUrl;
      } catch (e) {
        screenCard('Erreur réseau. Réessayez.');
      }
    }

    function startPolling() {
      state.pollStart = Date.now();
      state.pollTimer = setInterval(async () => {
        try {
          const r = await fetch(`/api/webhook/payment?action=status&paymentId=${encodeURIComponent(state.paymentId)}`);
          const d = await r.json();
          if (!d.success) return;
          if (d.status === 'success') return screenSuccess();
          if (d.status === 'failed' || d.status === 'feexpay_error' || d.status === 'gateway_error') return screenFailure();
          const elapsed = Date.now() - state.pollStart;
          if (elapsed > 60000) {
            const msgEl = modal.querySelector('#fpay-wait-msg');
            if (msgEl) msgEl.textContent = "Toujours en attente... Vérifiez que vous avez bien validé la demande sur votre téléphone.";
          }
        } catch {}
      }, 3000);
    }

    overlay.addEventListener('click', (e) => { if (e.target === overlay) cancelAndClose(); });
    document.body.appendChild(overlay);
    screenMethods();
  }

  window.LeadWaseCheckout = { open: Checkout };
})();
