/* Bouton « Continuer avec Keyridentités » placé au-dessus d'un formulaire de création de compte. */
window.KrvSignup = {
  attach(form, nameInput) {
    if (!form || form.dataset.krvReady) return;
    form.dataset.krvReady = '1';
    const box = document.createElement('div');
    const css = 'width:100%;box-sizing:border-box;padding:10px 12px;margin-bottom:8px;border-radius:10px;font-size:14px;';
    box.style.marginBottom = '16px';
    box.innerHTML = '<button type="button" style="' + css + 'background:#1d4ed8;color:#fff;border:0;font-weight:700;padding:14px;cursor:pointer">Continuer avec Keyridentités</button>'
      + '<div hidden><input placeholder="Nom" style="' + css + 'border:1px solid #94a3b8;color:#0f172a;background:#fff">'
      + '<input placeholder="N° de carte d\u2019identité (KV-2026-000000)" style="' + css + 'border:1px solid #94a3b8;color:#0f172a;background:#fff">'
      + '<button type="button" style="' + css + 'background:#1e3a8a;color:#fff;border:0;font-weight:600;cursor:pointer">Vérifier ma carte</button></div>'
      + '<p role="status" style="font-size:13px;margin:4px 0;text-align:center">ou remplis le formulaire ci-dessous</p>';
    form.parentNode.insertBefore(box, form);
    const [open, ok] = box.querySelectorAll('button'), [name, number] = box.querySelectorAll('input'), panel = box.querySelector('div'), msg = box.querySelector('p');
    open.onclick = () => { panel.hidden = !panel.hidden; };
    form.addEventListener('reset', () => { delete form.dataset.krvNumber; if (nameInput) nameInput.readOnly = false; });
    ok.onclick = async () => {
      try {
        const r = await fetch('/api/idsignup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: name.value, number: number.value }) });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(d.error || 'Vérification impossible.');
        form.dataset.krvName = name.value; form.dataset.krvNumber = number.value;
        if (nameInput) { nameInput.value = d.fullName; nameInput.readOnly = true; }
        panel.hidden = true; msg.textContent = 'Identité vérifiée : ' + d.fullName + '. Complète le formulaire ci-dessous.';
      } catch (e) { msg.textContent = e.message; }
    };
  },
  data(form) { return form && form.dataset.krvNumber ? { name: form.dataset.krvName, number: form.dataset.krvNumber } : undefined; }
};
