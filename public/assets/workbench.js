// Reviewer workbench page (/runs/<id>/workbench): edit extracted fields,
// mark documents checked, rebuild the report and move it through
// draft → in review → approved → issued. Talks to src/review/routes.js.
(function () {
  const { apiFetch } = window.Shell;
  const runId = location.pathname.split('/')[2];
  const api = (p) => `/api/runs/${encodeURIComponent(runId)}${p}`;
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const when = (iso) => (iso ? new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '');
  const STATUS = {
    draft: ['Draft', 'badge-warn'], in_review: ['In review', 'badge-info'], approved: ['Approved', 'badge-ok'], issued: ['Issued', 'badge-ok'],
  };
  const MOVE_LABELS = { in_review: 'Send for review', approved: 'Approve report', issued: 'Mark as issued', draft: 'Reopen as draft' };
  const documentsEl = document.getElementById('documents');
  const statusEl = document.getElementById('statusPanel');
  const noticeEl = document.getElementById('notice');
  const saveHint = document.getElementById('saveHint');
  const onlyFlagged = document.getElementById('onlyFlagged');
  let data = null;
  let run = null;

  // Field paths read as plain labels: parties[1].panNumber -> Party 2 · pan number
  const fieldLabel = (p) => p
    .replace(/([A-Za-z]+)\[(\d+)\]/g, (_m, k, i) => `${k.replace(/ies$/, 'y').replace(/s$/, '')} ${Number(i) + 1} ·`)
    .replace(/\./g, ' ')
    .replace(/([a-z])([A-Z])/g, (_m, a, b) => `${a} ${b.toLowerCase()}`)
    .replace(/^\w/, (c) => c.toUpperCase())
    .replace(/\s+/g, ' ')
    .replace(/ ·$/, '');

  function notice(message, kind = 'alert-error') {
    noticeEl.className = `alert ${kind}`;
    noticeEl.textContent = message;
    noticeEl.classList.toggle('hidden', !message);
  }

  async function call(method, path, body) {
    const res = await apiFetch(api(path), {
      method,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json.error || `Request failed (${res.status}).`);
    return json;
  }

  function renderStatus() {
    const r = data.review;
    const [label, cls] = STATUS[r.status];
    const locked = r.status === 'approved' || r.status === 'issued';
    const docs = data.documents.filter((d) => d.hasExtraction);
    const checked = docs.filter((d) => d.approved).length;
    const moves = data.allowedMoves.map((m) => `<button class="btn ${m === 'draft' ? '' : 'btn-primary'}" type="button" data-move="${m}">${MOVE_LABELS[m]}</button>`).join('');
    const reports = (run?.matters || []).map((m) => {
      const base = `/runs/${encodeURIComponent(runId)}/reports/${encodeURIComponent(m.matterId)}`;
      return `<a class="btn btn-sm btn-primary" href="${base}/view">Read ${esc(m.matterId)} report</a>`
        + `<a class="btn btn-sm" href="${base}.docx">Word</a><a class="btn btn-sm" href="${base}.pdf">PDF</a>`;
    }).join('');
    statusEl.innerHTML = `
      <div class="result-head"><h3>Report status <span class="badge ${cls}">${label}</span></h3>
        <span class="muted small">${r.statusBy ? `${esc(label)} by ${esc(r.statusBy)}, ${esc(when(r.statusAt))}` : ''}</span></div>
      <p class="muted small" style="margin:0;">${checked} of ${docs.length} documents checked · ${r.correctionCount} correction${r.correctionCount === 1 ? '' : 's'}${r.rebuiltAt ? ` · report rebuilt ${esc(when(r.rebuiltAt))}` : ''}${locked ? ' · editing is locked' : ''}</p>
      ${r.needsRebuild ? '<div class="alert alert-warn" style="margin:0;">There are corrections not yet in the report. Rebuild it to include them.</div>' : ''}
      <div class="btn-row">
        ${r.status !== 'issued' ? `<button class="btn" type="button" id="rebuild"${r.needsRebuild ? '' : ' disabled'}>Rebuild report</button>` : ''}
        ${moves}
        <a class="btn btn-ghost" href="/runs/${encodeURIComponent(runId)}/review" target="_blank" rel="noopener">Open read-only review</a>
      </div>
      ${reports ? `<div class="btn-row">${reports}</div>` : ''}`;
  }

  function fieldRow(doc, f, locked) {
    const pages = f.pages.map((p) => `<a href="/runs/${encodeURIComponent(runId)}/files/${encodeURIComponent(doc.fileName)}#page=${encodeURIComponent(p)}" target="_blank" rel="noopener" data-page="${esc(doc.label)} — page ${esc(p)}">p. ${esc(p)}</a>`).join(' ');
    const cls = f.corrected ? 'is-corrected' : f.flagged ? 'is-flagged' : 'is-plain';
    return `<tr class="${cls}">
      <td class="field">${esc(fieldLabel(f.path))}${f.flagged ? ' <span class="badge badge-warn">check</span>' : ''}</td>
      <td><input type="text" value="${esc(f.value ?? '')}"${f.masked ? ' placeholder="Type the full corrected number" data-masked="true"' : ''} data-label="${esc(doc.label)}" data-path="${esc(f.path)}" aria-label="${esc(fieldLabel(f.path))}"${locked ? ' disabled' : ''}>
        ${f.corrected ? `<div class="was">was: ${esc(f.original ?? '(empty)')}</div>` : ''}</td>
      <td class="pages">${pages}</td>
    </tr>`;
  }

  function renderDocuments() {
    const locked = data.review.status === 'approved' || data.review.status === 'issued';
    documentsEl.innerHTML = data.documents.map((d) => {
      const reasons = [...d.warnings, ...d.secondReadingReasons.map((r) => `Read twice: ${r}`)];
      const checkBtn = d.hasExtraction
        ? `<button class="btn btn-sm ${d.approved ? '' : 'btn-primary'}" type="button" data-approve="${esc(d.label)}" data-value="${d.approved ? 'false' : 'true'}"${locked ? ' disabled' : ''}>${d.approved ? 'Undo checked' : 'Mark as checked'}</button>`
        : '';
      return `<section class="panel wb-doc">
        <div class="wb-doc-head">
          <div><h3>${esc(d.label)}</h3><span class="muted small">${esc(d.documentType || 'Unrecognised')} · ${esc(d.confidence || '')} confidence${d.approved ? ` · <b>checked by ${esc(d.approved.by)}</b>, ${esc(when(d.approved.at))}` : ''}</span></div>
          ${checkBtn}
        </div>
        ${reasons.length ? `<ul class="wb-warn">${reasons.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>` : ''}
        ${d.hasExtraction ? `<table class="wb-fields" data-only-flagged="${onlyFlagged.checked}">
          <thead><tr><th>Field</th><th>Value</th><th>Source</th></tr></thead>
          <tbody>${d.fields.map((f) => fieldRow(d, f, locked)).join('')}</tbody></table>` : '<p class="muted small">Not one of the supported document types, so nothing was extracted.</p>'}
      </section>`;
    }).join('') || '<p class="muted">No documents.</p>';
  }

  async function load() {
    try {
      [data, run] = await Promise.all([call('GET', '/documents'), call('GET', '')]);
      renderStatus();
      renderDocuments();
    } catch (err) {
      notice(err.message);
      documentsEl.innerHTML = '';
    }
  }

  // Save a field when the reviewer leaves it, if it changed.
  documentsEl.addEventListener('change', async (e) => {
    const input = e.target.closest('input[data-path]');
    if (!input) return;
    // A masked Aadhaar left as "XXXX XXXX 1234" is not a correction.
    if (input.dataset.masked && /X{4}/.test(input.value)) return;
    saveHint.textContent = 'Saving…';
    try {
      await call('PUT', `/documents/${encodeURIComponent(input.dataset.label)}/fields`, { path: input.dataset.path, value: input.value });
      saveHint.textContent = `Saved ${fieldLabel(input.dataset.path)}.`;
      await load();
    } catch (err) {
      saveHint.textContent = '';
      notice(err.message);
    }
  });

  documentsEl.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-approve]');
    if (!btn) return;
    btn.disabled = true;
    try {
      await call('POST', `/documents/${encodeURIComponent(btn.dataset.approve)}/approve`, { approved: btn.dataset.value === 'true' });
      await load();
    } catch (err) {
      notice(err.message);
      btn.disabled = false;
    }
  });

  statusEl.addEventListener('click', async (e) => {
    const move = e.target.closest('[data-move]');
    const rebuild = e.target.closest('#rebuild');
    if (!move && !rebuild) return;
    (move || rebuild).disabled = true;
    notice('');
    try {
      if (rebuild) await call('POST', '/rebuild');
      else await call('POST', '/review-status', { status: move.dataset.move });
      notice(rebuild ? 'Report rebuilt with your corrections.' : `Report is now ${STATUS[move.dataset.move][0].toLowerCase()}.`, 'alert-ok');
      await load();
    } catch (err) {
      notice(err.message);
      (move || rebuild).disabled = false;
    }
  });

  // Page links open the scan beside the fields, at the cited page.
  const scanPanel = document.getElementById('scanPanel');
  documentsEl.addEventListener('click', (e) => {
    const link = e.target.closest('a[data-page]');
    if (!link || e.metaKey || e.ctrlKey) return;
    e.preventDefault();
    document.getElementById('scanTitle').textContent = link.dataset.page;
    document.getElementById('scanFrame').src = link.href;
    scanPanel.classList.remove('hidden');
    document.querySelector('.wb-layout').classList.add('has-scan');
  });
  document.getElementById('scanClose').addEventListener('click', () => {
    scanPanel.classList.add('hidden');
    document.querySelector('.wb-layout').classList.remove('has-scan');
    document.getElementById('scanFrame').removeAttribute('src');
  });

  onlyFlagged.addEventListener('change', () => {
    document.querySelectorAll('.wb-fields').forEach((t) => { t.dataset.onlyFlagged = String(onlyFlagged.checked); });
  });

  load();
}());
