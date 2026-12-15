// History page: the user's runs (admins: everyone's) with cost, and for
// admins a spend-per-month table that downloads as CSV for accounts.
(function () {
  const { apiFetch } = window.Shell;
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const rupees = (n) => '₹' + Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const when = (iso) => (iso ? new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '—');
  const STATUS = {
    done: ['Done', 'badge-ok'], running: ['Processing', 'badge-info'], queued: ['Waiting', 'badge-info'], error: ['Failed', 'badge-danger'],
  };
  let spend = [];

  function showError(message) {
    const el = document.getElementById('error');
    el.textContent = message;
    el.classList.remove('hidden');
  }

  function renderRuns({ runs, busy }, isAdmin) {
    document.querySelectorAll('.admin-col').forEach((el) => el.classList.toggle('hidden', !isAdmin));
    const rows = runs.map((r) => {
      const [label, cls] = STATUS[r.status] || [r.status, ''];
      const deleted = r.uploadsDeletedAt ? ' <span class="badge" title="Source scans deleted under the retention policy">Scans deleted</span>' : '';
      return `<tr>
        <td>${esc(when(r.startedAt))}</td>
        <td class="admin-col${isAdmin ? '' : ' hidden'}">${esc(r.startedBy)}</td>
        <td><span class="badge ${cls}">${esc(label)}</span>${deleted}</td>
        <td class="num">${r.documentCount}</td>
        <td class="num">${r.matterCount}</td>
        <td class="num">${rupees(r.inr)}</td>
        <td><a href="/?run=${encodeURIComponent(r.id)}">Open</a></td>
      </tr>`;
    });
    document.getElementById('runRows').innerHTML = rows.join('') || '<tr><td colspan="7" class="muted">No runs yet.</td></tr>';
    document.getElementById('busy').textContent = busy.active || busy.queued
      ? `Now processing ${busy.active} run(s)${busy.queued ? `, ${busy.queued} waiting` : ''}.` : '';
  }

  function renderSpend(months) {
    spend = months;
    document.getElementById('spendRows').innerHTML = months.map((m) => `<tr><td>${esc(m.month)}</td><td>${esc(m.user)}</td><td class="num">${m.runs}</td><td class="num">${m.documents}</td><td class="num">${rupees(m.inr)}</td></tr>`).join('')
      || '<tr><td colspan="5" class="muted">Nothing yet.</td></tr>';
    document.getElementById('spendSection').classList.remove('hidden');
  }

  document.getElementById('csv').addEventListener('click', () => {
    const quote = (v) => `"${String(v).replace(/"/g, '""')}"`;
    const lines = [['Month', 'User', 'Runs', 'Documents', 'Cost (INR)'], ...spend.map((m) => [m.month, m.user, m.runs, m.documents, m.inr.toFixed(2)])];
    const blob = new Blob([lines.map((l) => l.map(quote).join(',')).join('\n')], { type: 'text/csv' });
    const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: 'gemini-spend-by-month.csv' });
    a.click();
    URL.revokeObjectURL(a.href);
  });

  window.Shell.me.then(async (user) => {
    const isAdmin = user?.role === 'admin';
    if (isAdmin) document.getElementById('lede').textContent = 'Every run by every user, newest first, with what it cost in Gemini usage.';
    try {
      renderRuns(await (await apiFetch('/api/runs?limit=200')).json(), isAdmin);
      if (isAdmin) renderSpend((await (await apiFetch('/api/runs/spend')).json()).months);
    } catch (err) {
      showError(err.message || 'Could not load the history.');
    }
  });
}());
