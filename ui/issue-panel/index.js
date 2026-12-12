import { invoke, view, router } from '@forge/bridge';

const OPENFDA_DISCLAIMER =
  'Do not rely on openFDA to make decisions regarding medical care. While we make every effort to ensure that data is accurate, you should assume all results are unvalidated. We may limit or otherwise restrict your access to the API in line with our Terms of Service.';

const SHELF_GAP_SVG = `<svg viewBox="0 0 40 40" aria-hidden="true"><rect x="9" y="7" width="22" height="26" fill="none" stroke="#d9820b" stroke-width="2.6" stroke-dasharray="5 3.5"/><line x1="4" y1="36" x2="36" y2="36" stroke="currentColor" stroke-width="3"/></svg>`;

const el = document.getElementById('panel');
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c]));

let siteUrl = '';
let issueKey = '';
let flashMessage = null;

function setSiteUrl(url) {
  if (!url) return;
  siteUrl = String(url).replace(/\/+$/, '');
}

function resolveUrl(href) {
  if (!href) return '';
  const raw = String(href).trim();
  if (/^https?:\/\//i.test(raw)) return raw;
  if (raw.startsWith('/')) return siteUrl ? `${siteUrl}${raw}` : raw;
  return raw;
}

function jiraIssueUrl(key) {
  return resolveUrl(`/browse/${encodeURIComponent(key)}`);
}

function fdaSourceUrl(source, packageNdc) {
  if (source && /^https?:\/\//i.test(source)) return source;
  if (packageNdc) {
    return `https://api.fda.gov/drug/shortages.json?search=package_ndc:%22${encodeURIComponent(packageNdc)}%22`;
  }
  return 'https://dps.fda.gov/drugshortages';
}

document.addEventListener('click', (e) => {
  const link = e.target.closest('a[href]');
  if (!link) return;
  const href = link.getAttribute('href');
  if (!href || href.startsWith('#')) return;
  e.preventDefault();
  e.stopPropagation();
  const target = resolveUrl(href);
  if (target) router.open(target);
});

function statusSticker(status) {
  const s = status || 'Unknown';
  let cls = 'sticker-plain';
  if (s === 'Current') cls = 'sticker-current';
  else if (s === 'To Be Discontinued') cls = 'sticker-discontinued';
  else if (s === 'Resolved') cls = 'sticker-resolved';
  return `<span class="sticker ${cls}">${esc(s)}</span>`;
}

function formatDateTime(val) {
  if (!val) return '—';
  const raw = String(val).trim();
  // Convert MySQL UTC 'YYYY-MM-DD HH:MM:SS' to ISO UTC before rendering in viewer's local timezone.
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(raw)
    ? `${raw.replace(' ', 'T')}Z`
    : raw;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return raw;
  return d.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZoneName: 'short',
  });
}

function isSecondHop(item) {
  if (Number(item?.hop) === 2) return true;
  const via = String(item?.found_via ?? item?.foundVia ?? '').toLowerCase();
  return via.includes('graph') || via.includes('2nd') || via.includes('second') || via.includes('linked');
}


function isPlaceholderJiraKey(key) {
  const k = String(key ?? '').trim();
  return !k || k.startsWith('SAMPLE-') || k.startsWith('HIST-');
}

function renderImpactItems(items, isGraph) {
  if (!items.length) return '';
  return `<ul class="list">${items
    .map((i) => {
      const href = resolveUrl(i.url || '');
      const titleHtml = href
        ? `<a href="${esc(href)}"><strong>${esc(i.title || i.ref_id || 'Untitled')}</strong></a>`
        : `<strong>${esc(i.title || i.ref_id || 'Untitled')}</strong>`;

      const meta = [];
      if (isGraph) meta.push('<span class="chip-graph">2nd-hop Graph</span>');
      if (i.space_key) meta.push(`<span class="chip-meta">${esc(i.space_key)}</span>`);
      if (i.kind) meta.push(`<span class="chip-meta">${esc(i.kind)}</span>`);
      if (i.owner_name) meta.push(`<span>Owner: <strong>${esc(i.owner_name)}</strong></span>`);
      if (i.team_name) meta.push(`<span class="chip-meta">Team: ${esc(i.team_name)}</span>`);
      if (i.found_via) meta.push(`<span class="mono" style="font-size:10.5px;">via ${esc(i.found_via)}</span>`);

      return `
        <li class="item ${isGraph ? 'is-graph' : ''}">
          <div class="item-top">${titleHtml}</div>
          <div class="item-meta">${meta.join('')}</div>
        </li>`;
    })
    .join('')}</ul>`;
}

function render(data) {
  if (data?.siteUrl) setSiteUrl(data.siteUrl);

  if (!data?.found) {
    el.innerHTML = `
      <div class="empty">
        ${SHELF_GAP_SVG}
        <div>
          <strong>Not linked to a Shortfall shortage</strong>
          <div style="margin-top:2px;font-size:12px;">This work item is not tracked as a Shortfall FDA drug shortage response.</div>
        </div>
      </div>`;
    return;
  }

  const s = data.shortage ?? {};
  const genericName = s.generic_name ?? s.genericName ?? 'Shortage response';
  const presentation = s.presentation ?? '';
  const packageNdc = s.package_ndc ?? s.packageNdc ?? '';
  const status = s.status ?? 'Unknown';
  const company = s.company_name ?? s.company ?? '';
  const updateDate = s.update_date ?? s.updateDate ?? '';
  const availability = s.availability ?? '';
  const relatedInfo = s.related_info ?? s.relatedInfo ?? '';
  const srcUrl = fdaSourceUrl(data.source, packageNdc);

  const headTone =
    status === 'To Be Discontinued'
      ? 'is-discontinued'
      : status === 'Resolved'
        ? 'is-resolved'
        : '';

  // Impact Map
  const impact = Array.isArray(data.impact) ? data.impact : [];
  const direct = impact.filter((i) => !isSecondHop(i));
  const graph = impact.filter((i) => isSecondHop(i));

  let impactHtml = '';
  if (!impact.length) {
    impactHtml = `<p style="margin:0;color:var(--sf-text-subtlest);font-size:12px;">No affected Confluence protocols or work items recorded yet.</p>`;
  } else {
    impactHtml = `
      <div class="subhead">Direct Mentions <span class="chip-meta">${direct.length}</span></div>
      ${
        direct.length
          ? renderImpactItems(direct, false)
          : '<p style="margin:0;color:var(--sf-text-subtlest);font-size:11.5px;">No direct mentions.</p>'
      }
      <div class="subhead" style="margin-top:10px;">2nd-Hop Teamwork Graph <span class="chip-graph">${graph.length}</span></div>
      ${
        graph.length
          ? renderImpactItems(graph, true)
          : '<p style="margin:0;color:var(--sf-text-subtlest);font-size:11.5px;">No 2nd-hop linked protocols discovered yet.</p>'
      }`;
  }

  const resp = data.response ?? null;
  const responseId = resp?.id ?? data.responseId ?? null;

  // Linked owner review tasks
  const ownerTasks = Array.isArray(data.ownerTasks) ? data.ownerTasks : [];
  const ownerTasksHtml = ownerTasks.length
    ? `<ul class="list">${ownerTasks
        .map((task) => {
          const key = task.jira_issue_key ?? task.jiraIssueKey ?? '';
          const keyHtml = key && !isPlaceholderJiraKey(key)
            ? `<a class="chip-issue" href="${esc(jiraIssueUrl(key))}">${esc(key)}</a>`
            : '<span class="chip-meta">No Jira task</span>';
          return `<li class="item">
            <div class="item-top">${keyHtml}<span class="chip-meta">Owner review</span></div>
            <div class="item-meta">
              <span>Owner: <strong>${esc(task.owner_name ?? task.ownerName ?? 'Unassigned')}</strong></span>
              ${task.created_at ? `<span>Created <span class="mono">${esc(formatDateTime(task.created_at))}</span></span>` : ''}
            </div>
          </li>`;
        })
        .join('')}</ul>`
    : '<p style="margin:0;color:var(--sf-text-subtlest);font-size:12px;">No owner review tasks linked yet.</p>';

  // Approved clinical decision capture
  const decisionSummary = data.decisionSummary ?? data.decision_summary ?? '';
  const decisionApprovedBy = data.decisionApprovedBy ?? data.decision_approved_by ?? '';
  const decisionApprovedAt = data.decisionApprovedAt ?? data.decision_approved_at ?? '';
  const decisionSourceTitle = data.decisionSourceTitle ?? data.decision_source_title ?? '';
  const decisionSourceUrl = data.decisionSourceUrl ?? data.decision_source_url ?? '';
  const impactPages = impact.filter((i) => i.kind === 'page');
  const impactPageOptions = impactPages
    .map((i) => `<option value="${esc(i.id)}" data-title="${esc(i.title)}" data-url="${esc(resolveUrl(i.url))}">${esc(i.title)}</option>`)
    .join('');
  const decisionSourceMatchesImpactPage = Boolean(
    decisionSourceUrl && impactPages.some((i) => resolveUrl(i.url) === resolveUrl(decisionSourceUrl)),
  );
  const decisionPageOptions = impactPages
    .map((i) => {
      const selected = decisionSourceUrl && resolveUrl(i.url) === resolveUrl(decisionSourceUrl) ? 'selected' : '';
      return `<option value="${esc(i.id)}" data-title="${esc(i.title)}" data-url="${esc(resolveUrl(i.url))}" ${selected}>${esc(i.title)}</option>`;
    })
    .join('');
  const decisionCurrentHtml = decisionSummary
    ? `<div class="item" style="margin-bottom:8px;">
        <div style="font-size:12.5px;line-height:1.45;">${esc(decisionSummary)}</div>
        <div class="item-meta" style="margin-top:5px;">
          ${decisionApprovedBy ? `<span>Approved by <strong>${esc(decisionApprovedBy)}</strong></span>` : ''}
          ${decisionApprovedAt ? `<span><span class="mono">${esc(formatDateTime(decisionApprovedAt))}</span></span>` : ''}
          ${decisionSourceUrl ? `<a href="${esc(resolveUrl(decisionSourceUrl))}">${esc(decisionSourceTitle || 'Source page')} &rarr;</a>` : ''}
        </div>
      </div>`
    : '<p style="margin:0 0 8px;color:var(--sf-text-subtlest);font-size:12px;">No approved clinical decision recorded yet.</p>';
  const decisionFormHtml = responseId != null
    ? `<form id="decision-form" data-response-id="${esc(responseId)}" style="display:grid;gap:6px;margin-top:8px;">
        <textarea id="decision-input" class="input" rows="3" placeholder="Approved clinical decision summary…" aria-label="Approved clinical decision summary" required>${esc(decisionSummary)}</textarea>
        <select id="decision-source-page" class="input" aria-label="Source Confluence page">
          <option value="">No source page</option>
          ${decisionPageOptions}
        </select>
        <input type="url" id="decision-source-url" class="input" placeholder="Or paste a Confluence page URL" value="${esc(decisionSourceUrl && !decisionSourceMatchesImpactPage ? decisionSourceUrl : '')}">
        <button type="submit" class="btn btn-primary">Save approved decision</button>
      </form>`
    : '';

  // Temporary Changes & Reversal
  const tempChanges = Array.isArray(data.temporaryChanges) ? data.temporaryChanges : [];
  const tempHtml = tempChanges.length
    ? `<ul class="list">${tempChanges
        .map((tc) => {
          const isOpen = tc.state !== 'reversed';
          return `
            <li class="item">
              <div class="item-top">
                <span style="font-weight:500;">${esc(tc.description)}</span>
                <div style="display:flex;align-items:center;gap:6px;">
                  ${isOpen ? '<span class="sticker sticker-current">Open</span>' : '<span class="sticker sticker-resolved">Reversed</span>'}
                  ${
                    isOpen
                      ? `<button type="button" class="btn btn-teal" data-mark-reversed="${esc(tc.id)}">Mark reversed</button>`
                      : ''
                  }
                </div>
              </div>
              <div class="item-meta">
                <span>Logged <span class="mono">${esc(formatDateTime(tc.created_at))}</span></span>
                ${tc.reversed_at ? `<span>Reversed <span class="mono">${esc(formatDateTime(tc.reversed_at))}</span></span>` : ''}
                ${tc.target_page_title ? `<span>Page: <strong>${esc(tc.target_page_title)}</strong></span>` : ''}
                ${tc.target_owner_name ? `<span>Owner: <strong>${esc(tc.target_owner_name)}</strong></span>` : ''}
                ${
                  tc.reversal_issue_key && !isPlaceholderJiraKey(tc.reversal_issue_key)
                    ? `<a class="chip-issue" href="${esc(jiraIssueUrl(tc.reversal_issue_key))}">Reversal: ${esc(tc.reversal_issue_key)}</a>`
                    : ''
                }
              </div>
            </li>`;
        })
        .join('')}</ul>`
    : '<p style="margin:0;color:var(--sf-text-subtlest);font-size:12px;">No temporary changes logged yet.</p>';

  const tempFormHtml =
    responseId != null
      ? `<form id="temp-form" class="inline-form" data-response-id="${esc(responseId)}">
          <input type="text" id="temp-input" class="input" placeholder="Log temporary change for reversal tracking…" aria-label="Temporary change description" required>
          <select id="temp-impact-select" class="input" style="flex:0 1 220px;" aria-label="Affected Confluence page">
            <option value="">General / not page-specific</option>
            ${impactPageOptions}
          </select>
          <button type="submit" class="btn btn-primary">+ Log change</button>
        </form>`
      : '';

  // Seen Before (Past Responses)
  const past = Array.isArray(data.pastResponses) ? data.pastResponses : [];
  const pastHtml = past.length
    ? `<ul class="list">${past
        .map((p) => {
          const key = p.jira_issue_key ?? p.jiraIssueKey ?? '';
          const placeholder = p.isPlaceholderJiraKey || isPlaceholderJiraKey(key);
          const keyHtml = placeholder
            ? `<span class="chip-meta">Sample / historical record</span>`
            : `<a class="chip-issue" href="${esc(jiraIssueUrl(key))}">${esc(key)}</a>`;
          const srcTitle = p.decision_source_title ?? p.decisionSourceTitle ?? '';
          const srcUrl = p.decision_source_url ?? p.decisionSourceUrl ?? '';
          const approvedBy = p.decision_approved_by ?? p.decisionApprovedBy ?? '';
          const approvedAt = p.decision_approved_at ?? p.decisionApprovedAt ?? '';
          return `
          <li class="item">
            <div class="item-top">
              <div style="display:flex;align-items:center;gap:6px;">
                ${keyHtml}
                ${p.ingredient ? `<span class="mono" style="font-size:11px;color:var(--sf-text-subtle);">${esc(p.ingredient)}</span>` : ''}
              </div>
              <span class="chip-meta">${esc(p.state || 'closed')}</span>
            </div>
            <div class="item-meta">
              <span>Opened <span class="mono">${esc(formatDateTime(p.opened_at))}</span></span>
              ${p.resolved_at ? `<span>Resolved <span class="mono">${esc(formatDateTime(p.resolved_at))}</span></span>` : ''}
              ${approvedBy ? `<span>Approved by <strong>${esc(approvedBy)}</strong></span>` : ''}
              ${approvedAt ? `<span class="mono">${esc(formatDateTime(approvedAt))}</span>` : ''}
              ${srcUrl ? `<a href="${esc(resolveUrl(srcUrl))}">${esc(srcTitle || 'Source page')} &rarr;</a>` : ''}
            </div>
            <p style="margin:5px 0 0;font-size:12px;">${esc(p.decision_summary || 'No decision summary recorded.')}</p>
          </li>`;
        })
        .join('')}</ul>`
    : '<p style="margin:0;color:var(--sf-text-subtlest);font-size:12px;">No prior resolved responses recorded for this exact ingredient.</p>';

  const noticeHtml = flashMessage
    ? `<div class="notice-bar ${flashMessage.isError ? 'is-error' : ''}" role="status">${esc(flashMessage.text)}</div>`
    : '';

  el.innerHTML = `
    <header class="panel-head ${headTone}">
      <div class="head-top">
        <div class="brand-inline">
          ${SHELF_GAP_SVG}
          ${statusSticker(status)}
        </div>
        <a class="chip-meta" href="https://dps.fda.gov/drugshortages" title="Open FDA Drug Shortages Database">FDA Shortages DB</a>
        <a class="chip-meta" href="${esc(srcUrl)}" title="Open openFDA record (raw data)">NDC ${esc(packageNdc || 'source')} (raw data) &rarr;</a>
      </div>
      <h2 class="drug-title">${esc(genericName)}</h2>
      ${presentation ? `<p class="drug-pres">${esc(presentation)}</p>` : ''}
      <div class="meta-strip">
        ${company ? `<span>Company: <strong>${esc(company)}</strong></span>` : ''}
        ${updateDate ? `<span>FDA updated: <strong class="mono">${esc(updateDate)}</strong></span>` : ''}
        ${availability ? `<span>Availability: <strong>${esc(availability)}</strong></span>` : ''}
      </div>
      ${relatedInfo ? `<p style="margin:6px 0 0;font-size:12px;color:var(--sf-text-subtle);"><strong>Related info:</strong> ${esc(relatedInfo)}</p>` : ''}
    </header>

    ${noticeHtml}

    <section class="section">
      <div class="section-head"><span>Impact Map</span><span class="mono">${impact.length}</span></div>
      ${impactHtml}
    </section>

    <section class="section">
      <div class="section-head"><span>Linked Owner Review Tasks</span><span class="mono">${ownerTasks.length}</span></div>
      ${ownerTasksHtml}
    </section>

    <section class="section">
      <div class="section-head"><span>Approved Clinical Decision</span></div>
      ${decisionCurrentHtml}
      ${decisionFormHtml}
    </section>

    <section class="section">
      <div class="section-head"><span>Temporary Changes &amp; Reversal</span><span class="mono">${tempChanges.length}</span></div>
      ${tempHtml}
      ${tempFormHtml}
    </section>

    <section class="section">
      <div class="section-head"><span>Seen Before (Past Decisions)</span><span class="mono">${past.length}</span></div>
      ${pastHtml}
    </section>

    <p class="disclaimer">${esc(data.disclaimer || OPENFDA_DISCLAIMER)}</p>`;
}

async function loadPanel() {
  const data = await invoke('getIssuePanelData', { issueKey });
  render(data);
}

el.addEventListener('click', async (e) => {
  const revBtn = e.target.closest('[data-mark-reversed]');
  if (!revBtn) return;
  const changeId = Number(revBtn.dataset.markReversed);
  revBtn.disabled = true;
  revBtn.textContent = 'Marking…';
  try {
    await invoke('markChangeReversed', { changeId });
    flashMessage = { text: 'Temporary change marked as reversed.', isError: false };
    await loadPanel();
  } catch (err) {
    flashMessage = { text: `Could not mark reversed: ${err?.message ?? err}`, isError: true };
    await loadPanel().catch(() => {});
  }
});

el.addEventListener('submit', async (e) => {
  const form = e.target.closest('#decision-form');
  if (!form) return;
  e.preventDefault();
  const input = document.getElementById('decision-input');
  const decisionSummary = input?.value.trim();
  if (!decisionSummary) return;
  const responseId = Number(form.dataset.responseId);
  const select = document.getElementById('decision-source-page');
  const selected = select?.selectedOptions?.[0];
  const manualUrl = document.getElementById('decision-source-url')?.value.trim() ?? '';
  const sourcePageUrl = manualUrl || selected?.dataset?.url || undefined;
  const sourcePageTitle = manualUrl
    ? manualUrl
    : selected?.dataset?.title || undefined;
  const btn = form.querySelector('button[type="submit"]');
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Saving…';
  }
  try {
    await invoke('saveResponseDecision', {
      responseId,
      decisionSummary,
      sourcePageTitle,
      sourcePageUrl,
    });
    flashMessage = { text: 'Approved clinical decision saved.', isError: false };
    await loadPanel();
  } catch (err) {
    flashMessage = { text: `Could not save decision: ${err?.message ?? err}`, isError: true };
    await loadPanel().catch(() => {
      if (btn) {
        btn.disabled = false;
        btn.textContent = 'Save approved decision';
      }
    });
  }
});

el.addEventListener('submit', async (e) => {
  const form = e.target.closest('#temp-form');
  if (!form) return;
  e.preventDefault();
  const input = document.getElementById('temp-input');
  const description = input?.value.trim();
  if (!description) return;
  const responseId = Number(form.dataset.responseId);
  const impactItemIdRaw = document.getElementById('temp-impact-select')?.value ?? '';
  const impactItemId = impactItemIdRaw ? Number(impactItemIdRaw) : null;
  const btn = form.querySelector('button[type="submit"]');
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Logging…';
  }
  try {
    await invoke('addTemporaryChange', { responseId, description, impactItemId });
    flashMessage = { text: 'Temporary change logged for reversal tracking.', isError: false };
    await loadPanel();
  } catch (err) {
    flashMessage = { text: `Could not log change: ${err?.message ?? err}`, isError: true };
    await loadPanel().catch(() => {
      if (btn) {
        btn.disabled = false;
        btn.textContent = '+ Log change';
      }
    });
  }
});

(async function init() {
  try {
    await view.theme.enable();
  } catch {
    // Fallback to CSS defaults
  }

  try {
    const ctx = await view.getContext();
    issueKey = ctx?.extension?.issue?.key ?? ctx?.issueKey ?? '';
    setSiteUrl(ctx?.siteUrl ?? '');
    await loadPanel();
  } catch (e) {
    el.innerHTML = `<div class="notice-bar is-error">Shortage panel failed to load: ${esc(e?.message ?? e)}</div>`;
  }
})();
