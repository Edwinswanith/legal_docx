// "Gemini models and prices" panel on the admin page: which model each step
// uses, the price table the cost figures come from, and warnings when a
// price is about to change or the table hasn't been checked in a month.

(function () {
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const usd = (n) => `$${Number(n).toFixed(2)}`;
  const STEPS = { classify: 'Identifying documents', extract: 'Reading deeds', translate: 'Translating' };

  function tierText(t) {
    const limit = t.maxPromptTokens ? ` (prompts up to ${(t.maxPromptTokens / 1000).toLocaleString('en-IN')}k tokens)` : '';
    return `${usd(t.input)} in / ${usd(t.output)} out${limit}`;
  }

  function render(el, p) {
    const warnings = [
      ...p.upcomingChanges.map((c) => `<div class="alert alert-warn"><b>${esc(c.name)}</b> price changes after ${esc(c.until)} (${c.daysLeft} day${c.daysLeft === 1 ? '' : 's'}): ${usd(c.from.input)}/${usd(c.from.output)} → ${usd(c.to.input)}/${usd(c.to.output)} per 1M tokens. Cost estimates already use the new price from that date.</div>`),
      p.stale ? `<div class="alert alert-warn">Prices were last checked ${p.daysSinceChecked} days ago (${esc(p.checkedOn)}). Compare with Google's pricing page and update <code>src/usage/pricing.js</code>.</div>` : '',
    ].join('');
    const models = Object.entries(p.modelsInUse).map(([step, m]) => `<tr><td>${esc(STEPS[step] || step)}</td><td><code>${esc(m)}</code></td></tr>`).join('');
    const prices = p.models.map((m) => `<tr><td>${esc(m.name)}</td><td>${m.periods.map((per) =>
      `<div class="${per.current ? '' : 'muted'}">${per.tiers.map(tierText).join('; ')}${per.until ? ` — until ${esc(per.until)}` : ''}${per.current ? ' <span class="badge badge-info">now</span>' : ''}</div>`).join('')}</td></tr>`).join('');
    el.innerHTML = `
      <h2 class="section-title">Gemini models and prices</h2>
      ${warnings}
      <div class="panel">
        <p class="panel-sub">Deeds are read ${p.consensus.mode === 'adaptive' ? 'once, and a second time only when the first reading looks doubtful' : `${p.consensus.runs} times each`}. Costs use ₹${esc(p.usdToInr)} per $${p.maxRunInr ? `; a run stops at ₹${esc(p.maxRunInr)}` : '; no per-run budget cap is set (MAX_RUN_INR)'}.</p>
        <div class="table-wrap"><table class="data"><thead><tr><th>Step</th><th>Model</th></tr></thead><tbody>${models}</tbody></table></div>
        <div class="table-wrap" style="margin-top:16px;"><table class="data"><thead><tr><th>Model</th><th>Price per 1M tokens (USD)</th></tr></thead><tbody>${prices}</tbody></table></div>
        <p class="hint" style="margin-top:12px;">Prices checked ${esc(p.checkedOn)} against <a href="https://ai.google.dev/gemini-api/docs/pricing" target="_blank" rel="noopener">Google's pricing page</a>. Thinking tokens are billed at the output price.</p>
      </div>`;
  }

  async function load() {
    const el = document.getElementById('pricing');
    if (!el) return;
    try {
      const res = await fetch('/api/admin/pricing', { headers: { 'X-Requested-With': 'fetch' } });
      if (res.ok) render(el, await res.json());
    } catch {
      // the panel is informational; the rest of the page works without it
    }
  }

  load();
}());
