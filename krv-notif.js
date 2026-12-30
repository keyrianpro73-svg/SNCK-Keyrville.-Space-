/* Bouton « Notifications » : e-mail KV du compte et désactivation. */
(() => {
  const tag = document.currentScript;
  const start = () => {
    const app = tag && tag.dataset.krvApp;
    if (!app || document.querySelector('.krv-notif-button')) return;

    const style = document.createElement('style');
    style.textContent = `
      .krv-notif-button,.krv-notif-dialog{font-family:Inter,ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
      .krv-notif-button{position:fixed;left:20px;bottom:24px;z-index:9998;display:grid;place-items:center;width:54px;height:54px;padding:0;border:1px solid rgba(255,255,255,.24);border-radius:50%;background:linear-gradient(145deg,#1e3a8a,#172554);color:#fff;box-shadow:0 8px 24px rgba(15,23,42,.25),inset 0 1px rgba(255,255,255,.2);cursor:pointer;transition:transform .18s ease,box-shadow .18s ease,background .18s ease}
      .krv-notif-button:hover{transform:translateY(-3px);box-shadow:0 12px 28px rgba(15,23,42,.3),inset 0 1px rgba(255,255,255,.2)}
      .krv-notif-button:focus-visible,.krv-notif-dialog button:focus-visible,.krv-notif-dialog input:focus-visible{outline:3px solid #60a5fa;outline-offset:3px}
      .krv-notif-button svg{width:23px;height:23px}
      .krv-notif-dialog{width:min(420px,calc(100vw - 32px));max-width:none;max-height:calc(100dvh - 32px);padding:0;overflow:auto;border:1px solid #e2e8f0;border-radius:22px;background:#fff;color:#0f172a;box-shadow:0 24px 80px rgba(15,23,42,.28)}
      .krv-notif-dialog[open]{animation:krv-notif-enter .2s ease-out}
      .krv-notif-dialog::backdrop{background:rgba(15,23,42,.52);backdrop-filter:blur(3px)}
      .krv-notif-head{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;padding:24px 24px 20px;background:linear-gradient(135deg,#eff6ff,#f8fafc)}
      .krv-notif-heading{display:flex;align-items:center;gap:13px}
      .krv-notif-mark{display:grid;place-items:center;flex:0 0 44px;height:44px;border-radius:15px;background:#dbeafe;color:#1d4ed8}
      .krv-notif-mark svg{width:22px;height:22px}
      .krv-notif-title{margin:0;font-size:18px;font-weight:750;letter-spacing:-.025em}
      .krv-notif-subtitle{margin:4px 0 0;color:#64748b;font-size:13px;line-height:1.45}
      .krv-notif-close{display:grid;place-items:center;width:34px;height:34px;flex:0 0 34px;border:0;border-radius:11px;background:transparent;color:#64748b;cursor:pointer}
      .krv-notif-close:hover{background:#e2e8f0;color:#0f172a}
      .krv-notif-close svg{width:18px;height:18px}
      .krv-notif-form{padding:22px 24px 24px}
      .krv-notif-label{display:block;margin-bottom:8px;color:#334155;font-size:13px;font-weight:700}
      .krv-notif-email{box-sizing:border-box;width:100%;height:46px;padding:0 13px;border:1px solid #cbd5e1;border-radius:12px;background:#fff;color:#0f172a;font:inherit;font-size:14px;transition:border-color .15s,box-shadow .15s}
      .krv-notif-email::placeholder{color:#94a3b8}
      .krv-notif-email:focus{border-color:#3b82f6;box-shadow:0 0 0 4px rgba(59,130,246,.12);outline:0}
      .krv-notif-hint{margin:8px 0 20px;color:#64748b;font-size:12px;line-height:1.5}
      .krv-notif-toggle{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:15px 14px;border:1px solid #e2e8f0;border-radius:14px;background:#f8fafc}
      .krv-notif-toggle-copy{min-width:0}
      .krv-notif-toggle-title{display:block;color:#1e293b;font-size:13px;font-weight:700}
      .krv-notif-toggle-desc{display:block;margin-top:3px;color:#64748b;font-size:12px;line-height:1.4}
      .krv-notif-switch{position:relative;display:inline-flex;flex:0 0 42px;width:42px;height:24px}
      .krv-notif-switch input{position:absolute;width:1px;height:1px;opacity:0}
      .krv-notif-track{width:42px;height:24px;border-radius:999px;background:#cbd5e1;cursor:pointer;transition:background .18s}
      .krv-notif-track::after{position:absolute;top:3px;left:3px;width:18px;height:18px;border-radius:50%;background:#fff;box-shadow:0 1px 3px rgba(15,23,42,.2);content:"";transition:transform .18s}
      .krv-notif-switch input:checked+.krv-notif-track{background:#2563eb}
      .krv-notif-switch input:checked+.krv-notif-track::after{transform:translateX(18px)}
      .krv-notif-switch input:focus-visible+.krv-notif-track{outline:3px solid #60a5fa;outline-offset:3px}
      .krv-notif-status{min-height:20px;margin:12px 0 0;font-size:13px;line-height:1.5}
      .krv-notif-status[data-kind=error]{color:#b91c1c}
      .krv-notif-status[data-kind=success]{color:#047857}
      .krv-notif-actions{display:flex;justify-content:flex-end;gap:10px;margin-top:16px}
      .krv-notif-actions button{min-height:42px;padding:0 16px;border:1px solid #cbd5e1;border-radius:11px;background:#fff;color:#334155;font:inherit;font-size:13px;font-weight:700;cursor:pointer;transition:background .15s,border-color .15s,transform .15s}
      .krv-notif-actions button:hover:not(:disabled){background:#f8fafc;border-color:#94a3b8}
      .krv-notif-actions .krv-notif-save{border-color:#1d4ed8;background:#1d4ed8;color:#fff;box-shadow:0 3px 8px rgba(29,78,216,.2)}
      .krv-notif-actions .krv-notif-save:hover:not(:disabled){transform:translateY(-1px);border-color:#1e40af;background:#1e40af}
      .krv-notif-actions button:disabled{cursor:wait;opacity:.55}
      @keyframes krv-notif-enter{from{opacity:0;transform:translateY(8px) scale(.98)}to{opacity:1;transform:translateY(0) scale(1)}}
      @media(max-width:480px){.krv-notif-button{left:14px;bottom:16px;width:50px;height:50px}.krv-notif-head{padding:20px 18px 17px}.krv-notif-form{padding:19px 18px 20px}}
      @media(prefers-reduced-motion:reduce){.krv-notif-button,.krv-notif-dialog,.krv-notif-track,.krv-notif-track::after{animation:none;transition:none}}
    `;
    document.head.append(style);

    const button = document.createElement('button');
    button.className = 'krv-notif-button';
    button.type = 'button';
    button.setAttribute('aria-label', 'Ouvrir les préférences de notification');
    button.setAttribute('aria-haspopup', 'dialog');
    button.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9"/><path d="M10 21h4"/></svg>';

    const dialog = document.createElement('dialog');
    dialog.className = 'krv-notif-dialog';
    dialog.setAttribute('aria-labelledby', 'krv-notif-title');
    dialog.innerHTML = `
      <header class="krv-notif-head">
        <div class="krv-notif-heading">
          <span class="krv-notif-mark" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9"/><path d="M10 21h4"/></svg></span>
          <div><h2 class="krv-notif-title" id="krv-notif-title">Vos notifications</h2><p class="krv-notif-subtitle">Choisissez comment recevoir les actualités de Keyrville.</p></div>
        </div>
        <button class="krv-notif-close" type="button" aria-label="Fermer">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="m18 6-12 12M6 6l12 12"/></svg>
        </button>
      </header>
      <form class="krv-notif-form">
        <label class="krv-notif-label" for="krv-notif-email">Adresse KV Mail</label>
        <input class="krv-notif-email" id="krv-notif-email" type="email" autocomplete="email" maxlength="120" placeholder="nom@keyrville.kv">
        <p class="krv-notif-hint">Les alertes seront envoyées dans votre messagerie KVMess.</p>
        <label class="krv-notif-toggle">
          <span class="krv-notif-toggle-copy"><span class="krv-notif-toggle-title">Mettre en pause</span><span class="krv-notif-toggle-desc">Ne plus recevoir de notifications pour le moment.</span></span>
          <span class="krv-notif-switch"><input type="checkbox" aria-label="Désactiver les notifications"><span class="krv-notif-track"></span></span>
        </label>
        <p class="krv-notif-status" role="status" aria-live="polite"></p>
        <div class="krv-notif-actions"><button class="krv-notif-cancel" type="button">Fermer</button><button class="krv-notif-save" type="submit">Enregistrer</button></div>
      </form>
    `;
    document.body.append(button, dialog);

    const form = dialog.querySelector('form');
    const email = dialog.querySelector('.krv-notif-email');
    const off = dialog.querySelector('input[type=checkbox]');
    const status = dialog.querySelector('.krv-notif-status');
    const save = dialog.querySelector('.krv-notif-save');
    const close = () => dialog.close();
    const showStatus = (text, kind = '') => {
      status.textContent = text;
      status.dataset.kind = kind;
    };
    const call = async (body) => {
      const url = new URL('/api/notifprefs', window.location.origin);
      url.searchParams.set('app', app);
      const response = await fetch(url, body
        ? { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
        : { cache: 'no-store', credentials: 'same-origin' });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || 'Une erreur est survenue. Réessayez.');
      return result;
    };

    button.addEventListener('click', async () => {
      showStatus('');
      email.value = '';
      off.checked = false;
      save.disabled = true;
      dialog.showModal();
      try {
        const preferences = await call();
        email.value = preferences.email || '';
        off.checked = preferences.off === true;
        save.disabled = false;
        email.focus();
      } catch (error) {
        showStatus(error.message || 'Impossible de charger vos préférences.', 'error');
      }
    });
    dialog.querySelectorAll('.krv-notif-close,.krv-notif-cancel').forEach((control) => control.addEventListener('click', close));
    dialog.addEventListener('click', (event) => {
      if (event.target === dialog) close();
    });
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (!form.reportValidity()) return;
      save.disabled = true;
      showStatus('Enregistrement…');
      try {
        await call({ email: email.value.trim(), off: off.checked });
        showStatus('Préférences enregistrées.', 'success');
      } catch (error) {
        showStatus(error.message || 'Impossible d’enregistrer vos préférences.', 'error');
      } finally {
        save.disabled = false;
      }
    });
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
})();
