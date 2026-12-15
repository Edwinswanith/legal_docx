// Settings → Gemini API key. The key is sent once, checked with Google by the
// server, stored encrypted, and never sent back: only its last four characters.
(() => {
  const { apiFetch } = window.Shell;
  const $ = (id) => document.getElementById(id);
  const fmt = (iso) => new Date(iso).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' });

  function notice(text, kind = 'info') {
    $('keyNotice').className = `alert alert-${kind}`;
    $('keyNotice').textContent = text;
    $('keyNotice').classList.toggle('hidden', !text);
  }

  function line(strong, rest) {
    const box = $('keyStatus');
    box.replaceChildren();
    const b = document.createElement('strong');
    b.textContent = strong;
    box.append(b, document.createTextNode(rest ? ` ${rest}` : ''));
  }

  function show(status) {
    if (status.source === 'settings') {
      line(`Your key ending ${status.hint.replace(/^…/, '')} is in use.`, `Saved by ${status.setBy} on ${fmt(status.setAt)}.`);
    } else if (status.source === 'environment') {
      line('Using the key set on the server.', 'Save your own key here to use it instead.');
    } else {
      line('No key is set up.', 'Document reading and translation are paused until you add one.');
    }
    if (status.unreadable) notice('The saved key could not be decrypted (the server secret may have changed). Paste the key again.', 'warn');
    $('apiKeyLabel').textContent = status.source === 'settings' ? 'Replace with a new key' : 'Paste the key';
    $('keyRemove').classList.toggle('hidden', status.source !== 'settings');
  }

  async function send(method, body) {
    const res = await apiFetch('/api/admin/gemini-key', {
      method,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(out.error || 'Something went wrong. Please try again.');
    return out;
  }

  $('keyForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    const apiKey = $('apiKey').value.trim();
    if (!apiKey) return notice('Paste a Gemini API key first.', 'error');
    const btn = $('keySave');
    btn.disabled = true;
    btn.textContent = 'Checking with Google…';
    notice('');
    try {
      show(await send('PUT', { apiKey }));
      $('apiKey').value = '';
      notice('The key works and is saved. Every new upload and translation now uses it.', 'ok');
    } catch (err) {
      notice(err.message, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Check and save';
    }
  });

  $('keyRemove').addEventListener('click', async () => {
    if (!confirm('Remove the saved Gemini key? Uploads and translations will stop working until a key is added again.')) return;
    try {
      show(await send('DELETE'));
      notice('The saved key was removed.', 'ok');
    } catch (err) {
      notice(err.message, 'error');
    }
  });

  apiFetch('/api/gemini-key').then((r) => r.json()).then(show)
    .catch(() => notice('The key status could not be loaded. Refresh to try again.', 'error'));
})();
