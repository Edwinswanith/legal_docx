// Glossary editor on the admin page: load the terms as "English = Tamil"
// lines, save them back; the server validates and replies with the saved list.
(function () {
  const text = document.getElementById('glossaryText');
  const save = document.getElementById('glossarySave');
  const hint = document.getElementById('glossaryHint');
  if (!text || !save) return;
  const toText = (terms) => terms.map(([en, ta]) => `${en} = ${ta}`).join('\n');
  const call = (method, body) => fetch('/api/admin/glossary', {
    method,
    headers: { 'X-Requested-With': 'fetch', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });

  call('GET').then((r) => (r.ok ? r.json() : null)).then((b) => { if (b) text.value = toText(b.terms); }).catch(() => {});

  save.addEventListener('click', async () => {
    save.disabled = true;
    hint.textContent = 'Saving…';
    try {
      const res = await call('PUT', { text: text.value });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || `Could not save (${res.status}).`);
      text.value = toText(body.terms);
      hint.textContent = `Saved ${body.terms.length} terms.`;
    } catch (err) {
      hint.textContent = err.message;
    } finally {
      save.disabled = false;
    }
  });
}());
