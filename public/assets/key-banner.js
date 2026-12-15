// Intake page: warn before anyone uploads when no Gemini key is set up.
(() => {
  const { apiFetch, me } = window.Shell;
  const banner = document.getElementById('keyBanner');
  if (!banner) return;
  Promise.all([apiFetch('/api/gemini-key').then((r) => (r.ok ? r.json() : null)), me]).then(([status, user]) => {
    if (!status || status.configured) return;
    banner.replaceChildren(document.createTextNode('No Gemini API key is set up, so documents can’t be read yet. '));
    if (user?.role === 'admin') {
      const a = document.createElement('a');
      a.href = '/settings#gemini';
      a.textContent = 'Add your key in Settings.';
      banner.append(a);
    } else {
      banner.append(document.createTextNode('Ask an admin to add one in Settings.'));
    }
    banner.classList.remove('hidden');
  }).catch(() => {});
})();
