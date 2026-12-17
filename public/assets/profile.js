// Firm profile page: company name and logo for the report letterhead, with a
// live preview. The server checks everything again (type by content, size).
(() => {
  const { apiFetch } = window.Shell;
  const MAX_BYTES = 1024 * 1024;
  const $ = (id) => document.getElementById(id);
  const form = $('profileForm');
  let saved = null;      // the profile as the server has it
  let pickedLogo = null; // data URL of a newly chosen file

  function notice(text, kind = 'info') {
    $('notice').className = `alert alert-${kind}`;
    $('notice').textContent = text;
    $('notice').classList.toggle('hidden', !text);
  }

  const TYPES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', svg: 'image/svg+xml', webp: 'image/webp' };
  // The browser's type, or else the file extension (some systems give SVG and WebP no type).
  function logoType(file) {
    if (Object.values(TYPES).includes(file.type)) return file.type;
    return file.type ? null : TYPES[(file.name.split('.').pop() || '').toLowerCase()] || null;
  }

  const choice = () => form.querySelector('input[name="logo"]:checked').value;

  // What the header would look like with the form as it stands.
  function preview() {
    $('previewName').textContent = $('companyName').value.trim() || 'Company name';
    const c = choice();
    const src = c === 'upload' ? pickedLogo
      : c === 'default' ? '/assets/brand/bizzzup-logo.png'
        : c === 'keep' ? saved?.logoUrl : null;
    $('previewLogo').classList.toggle('hidden', !src);
    if (src) $('previewLogo').src = src;
    $('uploadRow').classList.toggle('hidden', c !== 'upload');
  }

  function show(profile) {
    saved = profile;
    $('companyName').value = profile.companyName;
    form.querySelector('input[name="logo"][value="keep"]').checked = true;
    pickedLogo = null;
    $('logoFile').value = '';
    const kind = { default: 'the Bizzzup logo', custom: 'your uploaded logo', none: 'no logo' }[profile.logo];
    $('lastChange').textContent = profile.updatedAt
      ? `Currently ${kind}. Last changed by ${profile.updatedBy} on ${new Date(profile.updatedAt).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' })}.`
      : `Currently the default: Bizzzup with ${kind}.`;
    preview();
  }

  $('logoFile').addEventListener('change', () => {
    const file = $('logoFile').files[0];
    pickedLogo = null;
    notice('');
    if (!file) return preview();
    const type = logoType(file);
    if (!type) {
      $('logoFile').value = '';
      notice('Choose a PNG, JPEG, SVG or WebP image.', 'error');
      return preview();
    }
    if (file.size > MAX_BYTES) {
      $('logoFile').value = '';
      notice('That image is larger than 1 MB — please use a smaller file.', 'error');
      return preview();
    }
    const reader = new FileReader();
    reader.onload = () => { pickedLogo = String(reader.result).replace(/^data:[^;]*;/, `data:${type};`); preview(); };
    reader.readAsDataURL(file);
    return undefined;
  });

  form.addEventListener('change', preview);
  $('companyName').addEventListener('input', preview);

  async function save(body, button) {
    button.disabled = true;
    notice('');
    try {
      const res = await apiFetch('/api/admin/branding', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const out = await res.json().catch(() => ({}));
      if (res.status === 413) throw new Error('That image is too large — please use one under 1 MB.');
      if (!res.ok) throw new Error(out.error || 'The profile could not be saved.');
      show(out);
      notice(/^data:image\/(svg\+xml|webp);/.test(body.logo || '')
        ? 'Saved. Your logo was converted to PNG for Word and PDF — the preview shows exactly what reports will carry.'
        : 'Saved. Every report downloaded from now on carries this header.', 'ok');
    } catch (err) {
      notice(err.message, 'error');
    } finally {
      button.disabled = false;
    }
  }

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const c = choice();
    if (c === 'upload' && !pickedLogo) return notice('Choose a logo file first, or pick another option.', 'error');
    return save({ companyName: $('companyName').value, logo: c === 'upload' ? pickedLogo : c }, $('saveBtn'));
  });

  $('resetBtn').addEventListener('click', () => save({ companyName: 'Bizzzup', logo: 'default' }, $('resetBtn')));

  apiFetch('/api/branding').then((r) => r.json()).then(show).catch(() => notice('The profile could not be loaded. Refresh to try again.', 'error'));
})();
