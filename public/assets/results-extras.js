// Two panels under the report on the intake page:
//  - Gemini usage: tokens used by this run and what they cost, in ₹.
//  - Translate: Tamil ⇄ English translation of each finished document.
// Loaded as a plain script; exposes window.ResultsExtras.

(function () {
  const STEP_NAMES = { classify: 'Identifying documents', extract: 'Reading deeds', translate: 'Translations' };
  const DIRECTIONS = [
    { id: 'ta-en', label: 'Tamil → English' },
    { id: 'en-ta', label: 'English → Tamil' },
  ];

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const num = (n) => Number(n || 0).toLocaleString('en-IN');
  const rupees = (n) => '₹' + Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const dollars = (n) => '$' + Number(n || 0).toFixed(4);

  function usageHtml(u) {
    if (!u || !u.calls) return '';
    const rows = Object.entries(u.byStep || {}).map(([step, t]) => `
      <tr><td>${esc(STEP_NAMES[step] || step)}</td><td class="num">${num(t.calls)}</td><td class="num">${num(t.inputTokens)}</td>
      <td class="num">${num(t.outputTokens + t.thinkingTokens)}</td><td class="num">${rupees(t.inr)}</td></tr>`).join('');
    const models = Object.keys(u.byModel || {}).map(esc).join(', ');
    const unpriced = (u.unpricedModels || []).length
      ? `<p class="alert alert-warn small">No price on file for ${u.unpricedModels.map(esc).join(', ')} — those calls are counted in tokens but not in the cost.</p>`
      : '';
    return `
      <div class="panel usage-panel">
        <div class="result-head"><h3>Gemini usage</h3><span class="usage-total">${rupees(u.inr)}</span></div>
        <p class="muted small">${num(u.totalTokens)} tokens over ${num(u.calls)} calls · ${dollars(u.usd)} at ₹${esc(u.usdToInr)} per $ · models: ${models}</p>
        <table class="usage-table">
          <thead><tr><th>Step</th><th class="num">Calls</th><th class="num">Input tokens</th><th class="num">Output tokens<span class="muted"> (incl. thinking)</span></th><th class="num">Cost</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
        ${unpriced}
        <p class="hint">Estimate from Google’s published Paid Tier prices. Your Google Cloud bill is the final word.</p>
      </div>`;
  }

  function jobFor(state, label, direction) {
    return (state.translations || []).find((j) => j.label === label && j.direction === direction);
  }

  function jobStatusHtml(job, runId) {
    if (!job) return '';
    if (job.status === 'running') {
      const part = job.chunksTotal ? ` (${job.chunksDone} of ${job.chunksTotal} parts)` : '';
      return `<span class="badge badge-info">Translating${esc(part)}…</span>`;
    }
    if (job.status === 'error') return `<span class="badge badge-danger">${esc(job.error)}</span>`;
    const missing = job.missingPages?.length ? ` <span class="badge badge-warn">Pages ${esc(job.missingPages.join(', '))} not translated</span>` : '';
    return `<a class="btn btn-sm" href="/runs/${encodeURIComponent(runId)}/translations/${encodeURIComponent(job.key)}.docx">Download ${esc(job.directionLabel)} (.docx)</a>${missing}`;
  }

  function translateHtml(state) {
    const files = (state.files || []).filter((f) => f.stage === 'done');
    if (!files.length) return '';
    if (state.uploadsDeletedAt) {
      return `<div class="panel"><h3 class="panel-title">Translate documents</h3><p class="panel-sub">The scans for this run were deleted on ${esc(new Date(state.uploadsDeletedAt).toLocaleDateString())} under the retention policy, so they can no longer be translated. Earlier translations can still be downloaded:</p><div class="translate-status">${(state.translations || []).filter((j) => j.status === 'done').map((j) => jobStatusHtml(j, state.id)).join(' ') || '<span class="muted small">None.</span>'}</div></div>`;
    }
    const busy = (state.translations || []).some((j) => j.status === 'running');
    const rows = files.map((f, i) => {
      const jobs = DIRECTIONS.map((d) => jobStatusHtml(jobFor(state, f.label, d.id), state.id)).filter(Boolean).join(' ');
      return `
        <li class="translate-row">
          <div class="translate-doc"><b>${esc(f.label)}</b><span class="muted small">${esc(f.documentTypeLabel || '')}${f.pages ? ` · ${f.pages} pages` : ''}</span></div>
          <div class="translate-controls">
            <select aria-label="Translation direction for ${esc(f.label)}" data-direction="${i}">
              ${DIRECTIONS.map((d) => `<option value="${d.id}">${d.label}</option>`).join('')}
            </select>
            <button class="btn btn-sm" type="button" data-translate="${i}" ${busy ? 'disabled' : ''}>Translate</button>
          </div>
          <div class="translate-status">${jobs}</div>
        </li>`;
    }).join('');
    return `
      <div class="panel">
        <h3 class="panel-title">Translate documents</h3>
        <p class="panel-sub">A full translation of the scanned document, page by page, as a Word file. One translation runs at a time.</p>
        <ul class="translate-list">${rows}</ul>
        <p class="hint" data-translate-error role="alert"></p>
      </div>`;
  }

  /**
   * Draw both panels into `container`. `onStarted` is called after a
   * translation is accepted, so the page can start polling for it.
   */
  function render(container, state, { apiFetch, onStarted }) {
    container.innerHTML = usageHtml(state.usage) + translateHtml(state);
    const files = (state.files || []).filter((f) => f.stage === 'done');
    container.querySelectorAll('[data-translate]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const i = Number(btn.dataset.translate);
        const direction = container.querySelector(`[data-direction="${i}"]`).value;
        const errorEl = container.querySelector('[data-translate-error]');
        btn.disabled = true;
        errorEl.textContent = '';
        try {
          const res = await apiFetch(`/api/runs/${encodeURIComponent(state.id)}/translate`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ label: files[i].label, direction }),
          });
          if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `Could not start the translation (${res.status}).`);
          onStarted();
        } catch (err) {
          errorEl.textContent = err.message;
          btn.disabled = false;
        }
      });
    });
  }

  const isTranslating = (state) => (state.translations || []).some((j) => j.status === 'running');

  window.ResultsExtras = { render, isTranslating };
}());
