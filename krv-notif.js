/* Bouton « Notifications » : e-mail KV du compte et désactivation. */
(() => {
const tag = document.currentScript;
window.addEventListener('DOMContentLoaded', () => {
  const app = tag.dataset.krvApp;
  const b = document.createElement('button'), d = document.createElement('dialog');
  b.type = 'button'; b.textContent = '🔔'; b.title = 'Notifications';
  b.style.cssText = 'position:fixed;left:12px;bottom:80px;z-index:9999;width:42px;height:42px;border-radius:50%;border:1px solid #cbd5e1;background:#fff;font-size:18px;cursor:pointer';
  d.style.cssText = 'border:0;border-radius:14px;padding:18px;width:min(320px,90vw);background:#fff;color:#0f172a';
  d.innerHTML = '<form method="dialog"><b>Notifications</b><p><input type="email" placeholder="nom@keyrville.kv" style="width:100%;box-sizing:border-box;padding:9px;border:1px solid #94a3b8;border-radius:8px;color:#0f172a;background:#fff"></p>'
    + '<p><label><input type="checkbox"> Désactiver les notifications</label></p><p role="status"></p><button value="x">Fermer</button> <button type="button"><b>Enregistrer</b></button></form>';
  document.body.append(b, d);
  const [mail, off] = d.querySelectorAll('input'), msg = d.querySelector('[role=status]'), save = d.querySelector('button[type=button]');
  const call = async (body) => {
    const r = await fetch('/api/notifprefs?app=' + app, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : { cache: 'no-store' });
    const j = await r.json(); if (!r.ok) throw new Error(j.error); return j;
  };
  b.onclick = async () => {
    msg.textContent = ''; save.disabled = true; d.showModal();
    try { const p = await call(); mail.value = p.email; off.checked = p.off; save.disabled = false; } catch (e) { msg.textContent = e.message; }
  };
  save.onclick = async () => { try { await call({ email: mail.value, off: off.checked }); msg.textContent = 'Enregistré.'; } catch (e) { msg.textContent = e.message; } };
});
})();
