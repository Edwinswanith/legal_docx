// Report viewer: the Legal Scrutiny Report on screen, in English or Tamil,
// with the points to check beside it, the review-status actions, and Word /
// PDF downloads of exactly what is shown. All text is escaped before use.
(() => {
  const { apiFetch } = window.Shell;
  const [, runId, matterId] = location.pathname.match(/^\/runs\/([^/]+)\/reports\/([^/]+)\/view$/) || [];
  const params = new URLSearchParams(location.search);
  let lang = params.get('lang') === 'ta' ? 'ta' : 'en';
  let current = null;

  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const STATUS = { draft: ['Draft', 'badge-warn'], in_review: ['In review', 'badge-info'], approved: ['Approved', 'badge-ok'], issued: ['Issued', 'badge-ok'] };
  const MOVE_LABELS = { in_review: 'Send for review', approved: 'Approve report', issued: 'Mark as issued', draft: 'Reopen as draft' };
  const MOVE_DONE = { in_review: 'Report sent for review.', approved: 'Report approved — the Word file and PDF now carry the approval.', issued: 'Report marked as issued.', draft: 'Report reopened as a draft.' };

  function notice(text, kind = 'info') {
    const el = $('notice');
    el.className = `alert alert-${kind}`;
    el.textContent = text;
    el.classList.toggle('hidden', !text);
  }

  // A findings block: the draft notice set apart, bullet and numbered lines kept.
  function findings(text, label) {
    const lines = String(text ?? '').split('\n');
    const body = lines.map((line) => {
      if (!line.trim()) return '<div class="rv-gap"></div>';
      const cls = /^SYSTEM-GENERATED DRAFT|^கணினி|^REVIEWED AND APPROVED|^Reviewed and approved/i.test(line) ? 'rv-draft'
        : /^\s*(•|-|\d+\.)\s/.test(line) ? 'rv-item' : '';
      return `<p class="${cls}">${esc(line)}</p>`;
    }).join('');
    return `<div class="rv-findings"><div class="rv-findings-label">${esc(label)}</div>${body}</div>`;
  }

  function renderPaper(data) {
    const r = data.report;
    const L = r.labels;
    const cover = [
      [L.referenceNo, r.referenceNo], [L.dateOfReport, r.dateOfReport], [L.clientPurchaser, r.clientPurchaser],
      [L.vendors, r.vendors], [L.propertySchedule, r.propertySchedule], [L.surveyNo, r.surveyNo],
      [L.preparedBy, '[ADVOCATE / LAW FIRM NAME]'], [L.enrollment, '[ENROLLMENT NUMBER]'],
    ].map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('');
    const sections = ['section1', 'section2', 'section3', 'section4', 'section5']
      .map((key, i) => `<section id="${key}"><h2>${i + 1}. ${esc(L.sections[key])}</h2>${findings(r.sections[key], L.findings)}</section>`).join('');
    const conclusion = r.conclusion.map((row, i) => `
      <tr><td class="rv-q">${i + 1}. ${esc(row.question)}</td><td class="rv-a">${esc(row.systemSuggested)}</td></tr>`).join('');
    $('paper').lang = data.lang === 'ta' ? 'ta' : 'en';
    const brand = data.branding;
    const letterhead = brand ? `
      <div class="rv-letterhead">
        ${brand.logoUrl ? `<img src="${esc(brand.logoUrl)}" alt="${esc(brand.companyName)} logo">` : ''}
        <span>${esc(brand.companyName)}</span>
      </div>` : '';
    $('paper').innerHTML = `${letterhead}
      <header class="rv-paper-head">
        <h1>${esc(L.title)}</h1>
        <p class="rv-sub">(${esc(r.subtitle)})</p>
        ${L.machineNote ? `<p class="rv-machine">${esc(L.machineNote)}</p>` : ''}
      </header>
      <dl class="rv-cover">${cover}</dl>
      ${sections}
      ${r.redFlags ? `<section id="attention"><h2>${esc(L.redFlags)}</h2>${findings(r.redFlags, L.redFlagsLabel)}</section>` : ''}
      <section id="conclusion"><h2>${esc(L.conclusion)}</h2><p>${esc(L.conclusionIntro)}</p>
        <table class="rv-conclusion"><tbody>${conclusion}</tbody></table></section>
      <section id="opinion"><h2>${esc(L.finalOpinion)}</h2>${findings(r.overallOpinion, L.overallOpinion)}</section>
      <footer class="rv-sign"><b>For [LAW FIRM / ADVOCATE NAME]</b><span class="muted">[Signature]</span><span>Advocate</span><span class="muted">[Place]</span><span class="muted">[Date]</span></footer>`;
  }

  function renderTamilMissing() {
    $('paper').innerHTML = `
      <div class="rv-empty">
        <h2 lang="ta">தமிழ் அறிக்கை</h2>
        <p>The Tamil version of this report hasn't been prepared yet. It is translated from the English report
        using the legal glossary, and every number is checked against the English. If the report changes later, prepare it again.</p>
        <p class="small muted">Takes about 15 seconds and about ₹1 in Gemini usage.</p>
        <button class="btn btn-primary" type="button" id="prepareTamil">Prepare Tamil version</button>
      </div>`;
    $('prepareTamil').addEventListener('click', prepareTamil);
  }

  function renderFlags(flags) {
    $('flagCount').textContent = String(flags.length);
    $('flags').innerHTML = flags.length
      ? flags.map((f) => `<li class="rv-flag rv-${f.severity === 'danger' ? 'danger' : 'warn'}">
          <span class="badge ${f.severity === 'danger' ? 'badge-danger' : 'badge-warn'}">${f.severity === 'danger' ? 'Problem' : 'Verify'}</span>
          <b>${esc(f.title)}</b><p>${esc(f.detail)}</p></li>`).join('')
      : '<li class="rv-flag-none muted small">No red flags from the automated checks. Still compare the key facts with the scans.</li>';
  }

  function renderChrome(data) {
    const [label, cls] = STATUS[data.review.status] || STATUS.draft;
    document.title = `${data.matterId} report — Title Scrutiny`;
    $('title').innerHTML = `${esc(data.matterId)} <span class="badge ${cls}">${label}</span>`;
    $('crumbMatter').textContent = data.matterId;
    $('backLink').href = `/?run=${encodeURIComponent(runId)}`;
    $('meta').textContent = `${data.documents.length} document(s): ${data.documents.join(', ')}`
      + (data.review.statusBy ? ` · ${label} by ${data.review.statusBy}` : '');
    const tamil = lang === 'ta';
    $('dlDocx').href = tamil ? data.links.tamilDocx : data.links.docx;
    $('dlPdf').href = tamil ? data.links.tamilPdf : data.links.pdf;
    [$('dlDocx'), $('dlPdf')].forEach((a) => a.classList.toggle('is-disabled', tamil && !data.tamilReady));
    $('workbenchLink').href = `/runs/${encodeURIComponent(runId)}/workbench`;
    $('evidenceLink').href = `/runs/${encodeURIComponent(runId)}/review`;
    document.querySelectorAll('[data-lang]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.lang === lang)));
    $('reviewActions').innerHTML = data.allowedMoves
      .map((m) => `<button class="btn btn-sm ${m === 'draft' ? '' : 'btn-primary'}" type="button" data-move="${m}">${MOVE_LABELS[m]}</button>`).join('');
    const others = data.matters.filter((m) => m !== data.matterId);
    $('matterSwitch').classList.toggle('hidden', !others.length);
    $('matterSwitch').innerHTML = others.length
      ? `<span class="rv-label">Other matters</span>${others.map((m) => `<a class="btn btn-sm btn-ghost" href="/runs/${encodeURIComponent(runId)}/reports/${encodeURIComponent(m)}/view${tamil ? '?lang=ta' : ''}">${esc(m)}</a>`).join('')}`
      : '';
  }

  async function load() {
    const res = await apiFetch(`/api/runs/${encodeURIComponent(runId)}/reports/${encodeURIComponent(matterId)}?lang=${lang}`);
    const body = await res.json().catch(() => ({}));
    if (res.status === 404 && lang === 'ta' && body.tamilReady === false) {
      // Fall back to the English data for the chrome, then offer to prepare Tamil.
      const en = await (await apiFetch(`/api/runs/${encodeURIComponent(runId)}/reports/${encodeURIComponent(matterId)}?lang=en`)).json();
      current = en;
      renderChrome({ ...en, tamilReady: false });
      renderFlags(en.flags);
      renderTamilMissing();
      return;
    }
    if (!res.ok) {
      $('paper').innerHTML = `<p class="muted">${esc(body.error || 'The report could not be loaded.')}</p>`;
      return;
    }
    current = body;
    renderChrome(body);
    renderFlags(body.flags);
    renderPaper(body);
  }

  async function prepareTamil(e) {
    const btn = e.currentTarget;
    btn.disabled = true;
    btn.textContent = 'Preparing Tamil version…';
    notice('');
    try {
      const res = await apiFetch(current.links.prepareTamil, { method: 'POST' });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || 'The Tamil report could not be prepared.');
      await load();
    } catch (err) {
      notice(err.message, 'error');
      btn.disabled = false;
      btn.textContent = 'Prepare Tamil version';
    }
  }

  document.querySelectorAll('[data-lang]').forEach((b) => b.addEventListener('click', () => {
    if (b.dataset.lang === lang) return;
    lang = b.dataset.lang;
    const url = new URL(location.href);
    if (lang === 'ta') url.searchParams.set('lang', 'ta'); else url.searchParams.delete('lang');
    history.replaceState(null, '', url);
    $('paper').innerHTML = '<p class="muted">Loading the report…</p>';
    window.scrollTo({ top: 0 });
    load();
  }));

  $('reviewActions').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-move]');
    if (!btn) return;
    btn.disabled = true;
    notice('');
    try {
      const res = await apiFetch(`/api/runs/${encodeURIComponent(runId)}/review-status`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status: btn.dataset.move }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || 'The status could not be changed.');
      notice(MOVE_DONE[btn.dataset.move], 'ok');
      await load();
    } catch (err) {
      notice(err.message, 'error');
      btn.disabled = false;
    }
  });

  // A Tamil download before the Tamil report exists does nothing but explain.
  ['dlDocx', 'dlPdf'].forEach((id) => $(id).addEventListener('click', (e) => {
    if (e.currentTarget.classList.contains('is-disabled')) {
      e.preventDefault();
      notice('Prepare the Tamil version first — use the button in the report area.', 'info');
    }
  }));

  if (!runId) { $('paper').innerHTML = '<p class="muted">Report not found.</p>'; return; }
  load().catch(() => { $('paper').innerHTML = '<p class="muted">The report could not be loaded. Refresh to try again.</p>'; });
})();
