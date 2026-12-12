import api, { route } from '@forge/api';
import { kvs } from '@forge/kvs';
import type { UpdateQueryResponse } from '@forge/sql';
import { sql, query, execute } from './storage/schema';
import { getSettings } from './settings';
import { OPENFDA_DISCLAIMER } from './types';
import { fdaSourceUrl, ingredientSignature } from './match';
import { mapWithConcurrency } from './rxnav';

export const FDA_HUMAN_SHORTAGES_URL = 'https://dps.fda.gov/drugshortages';
const MAX_AUTO_RESPONSES_PER_SYNC = 15;

export interface ShortageRow {
  shortage_key: string;
  generic_name: string;
  presentation: string;
  status: string;
  package_ndc: string;
  availability: string;
  company_name: string;
  update_date: string;
}

export interface ImpactOwnerRow {
  kind: string;
  ref_id: string;
  title: string;
  url: string;
  owner_account_id: string | null;
  owner_name: string | null;
  team_name: string | null;
}

type AdfMark = { type: 'strong' } | { type: 'link'; attrs: { href: string } };
type AdfInline = { type: 'text'; text: string; marks?: AdfMark[] };
type AdfParagraph = { type: 'paragraph'; content: AdfInline[] };
type AdfListItem = { type: 'listItem'; content: AdfParagraph[] };
type AdfBulletList = { type: 'bulletList'; content: AdfListItem[] };
export type AdfDoc = {
  type: 'doc';
  version: 1;
  content: (AdfParagraph | AdfBulletList)[];
};

/** Map FDA shortage status to Jira priority. Resolved shortages never open a ticket. */
export function priorityForStatus(status?: string | null): 'High' | 'Medium' | null {
  const s = (status ?? '').trim().toLowerCase();
  if (s === 'resolved') return null;
  if (s === 'to be discontinued') return 'Medium';
  return 'High';
}

function adfText(text: string, marks?: AdfMark[]): AdfInline {
  return marks?.length ? { type: 'text', text, marks } : { type: 'text', text };
}

function adfLink(label: string, href: string): AdfInline {
  return adfText(label, [{ type: 'link', attrs: { href } }]);
}

function adfPara(...content: AdfInline[]): AdfParagraph {
  return { type: 'paragraph', content: content.length ? content : [adfText(' ')] };
}

/** Resolve relative /wiki/... or /browse/... URL against siteUrl when available. */
export function resolveSiteHref(rawUrl: string | null | undefined, siteUrl?: string): string | null {
  const u = (rawUrl ?? '').trim();
  if (!u) return null;
  if (/^https?:\/\//i.test(u)) return u;
  const base = (siteUrl ?? '').replace(/\/+$/, '');
  if (!base) return null;
  if (u.startsWith('/')) return `${base}${u}`;
  return `${base}/${u}`;
}

/** Plain-text to simple ADF helper (for tasks without custom ADF). */
export function buildAdf(text: string): AdfDoc {
  const lines = text
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => l.length > 0);
  const content = (lines.length ? lines : [' ']).map((line) => adfPara(adfText(line)));
  return { type: 'doc', version: 1, content };
}

function isBotOwner(ownerName?: string | null): boolean {
  const norm = (ownerName ?? '').trim().toLowerCase();
  return !norm || norm === 'shortfall';
}

/**
 * Unified full ADF description for every [Shortage] Jira response work item.
 * Includes clickable Confluence/Jira links, human-readable FDA link plus a
 * clearly labeled "openFDA record (raw data)" link, owner triage note when
 * unassigned, and the verbatim openFDA disclaimer.
 */
export function buildResponseAdf(
  s: ShortageRow,
  impacts: ImpactOwnerRow[],
  siteUrl?: string,
): AdfDoc {
  const presentationLabel = s.presentation || s.package_ndc || s.shortage_key;
  const rawApiUrl = fdaSourceUrl(s.package_ndc);
  const hasHumanOwner = impacts.some((i) => !isBotOwner(i.owner_name));

  const content: (AdfParagraph | AdfBulletList)[] = [
    adfPara(
      adfText('FDA drug shortage: ', [{ type: 'strong' }]),
      adfText(`${s.generic_name} (${presentationLabel})`),
    ),
    adfPara(
      adfText(
        `FDA status: ${s.status || 'Unknown'} | Package NDC: ${s.package_ndc || 'N/A'} | Manufacturer: ${s.company_name || 'N/A'} | Updated: ${s.update_date || 'N/A'}`,
      ),
    ),
  ];

  if (s.availability) {
    content.push(adfPara(adfText(`Availability: ${s.availability}`)));
  }

  content.push(
    adfPara(
      adfText('FDA sources: ', [{ type: 'strong' }]),
      adfLink('FDA Drug Shortages Database', FDA_HUMAN_SHORTAGES_URL),
      adfText(' · '),
      adfLink('openFDA record (raw data)', rawApiUrl),
    ),
  );

  content.push(adfPara(adfText(`Affected site items (${impacts.length}):`, [{ type: 'strong' }])));

  if (impacts.length > 0) {
    const items: AdfListItem[] = impacts.slice(0, 15).map((item) => {
      const inline: AdfInline[] = [adfText(`[${item.kind}] `)];
      const href = resolveSiteHref(item.url, siteUrl);
      if (href) {
        inline.push(adfLink(item.title, href));
      } else {
        inline.push(adfText(item.title));
      }
      if (!isBotOwner(item.owner_name)) {
        inline.push(adfText(` — owner: ${item.owner_name}`));
      }
      if (item.team_name) {
        inline.push(adfText(` [team: ${item.team_name}]`));
      }
      return { type: 'listItem', content: [adfPara(...inline)] };
    });
    if (impacts.length > 15) {
      items.push({
        type: 'listItem',
        content: [adfPara(adfText(`...and ${impacts.length - 15} more item(s) in Shortfall.`))],
      });
    }
    content.push({ type: 'bulletList', content: items });
  } else {
    content.push(adfPara(adfText('No affected pages or work items mapped yet.')));
  }

  if (!hasHumanOwner) {
    content.push(
      adfPara(
        adfText('Owner assignment note: ', [{ type: 'strong' }]),
        adfText('No human page owner was resolved automatically — left unassigned for pharmacy triage.'),
      ),
    );
  }

  content.push(
    adfPara(adfText('Disclaimer: ', [{ type: 'strong' }]), adfText(OPENFDA_DISCLAIMER)),
  );

  return { type: 'doc', version: 1, content };
}

/** Unified ADF description for [Owner Review] tasks with clickable page links. */
export function buildOwnerTaskAdf(
  s: ShortageRow,
  parentKey: string,
  ownerName: string | null,
  ownerItems: { title: string; url: string }[],
  siteUrl?: string,
): AdfDoc {
  const presentationLabel = s.presentation || s.package_ndc || s.shortage_key;
  const rawApiUrl = fdaSourceUrl(s.package_ndc);
  const parentHref = resolveSiteHref(`/browse/${parentKey}`, siteUrl);

  const content: (AdfParagraph | AdfBulletList)[] = [
    adfPara(
      adfText('Parent shortage response: ', [{ type: 'strong' }]),
      parentHref ? adfLink(parentKey, parentHref) : adfText(parentKey),
    ),
    adfPara(
      adfText(
        `FDA drug shortage: ${s.generic_name} (${presentationLabel}) | Status: ${s.status || 'Unknown'} | NDC: ${s.package_ndc || 'N/A'}`,
      ),
    ),
    adfPara(
      adfText('FDA sources: ', [{ type: 'strong' }]),
      adfLink('FDA Drug Shortages Database', FDA_HUMAN_SHORTAGES_URL),
      adfText(' · '),
      adfLink('openFDA record (raw data)', rawApiUrl),
    ),
    adfPara(
      adfText(
        ownerName
          ? `Affected item(s) associated with ${ownerName}:`
          : 'Affected item(s) needing review:',
        [{ type: 'strong' }],
      ),
    ),
  ];

  if (ownerItems.length > 0) {
    content.push({
      type: 'bulletList',
      content: ownerItems.slice(0, 10).map((item) => {
        const href = resolveSiteHref(item.url, siteUrl);
        return {
          type: 'listItem',
          content: [adfPara(href ? adfLink(item.title, href) : adfText(item.title))],
        };
      }),
    });
  }

  if (!ownerName) {
    content.push(
      adfPara(
        adfText('Owner assignment note: ', [{ type: 'strong' }]),
        adfText('No human owner resolved — left unassigned for pharmacy triage.'),
      ),
    );
  }

  content.push(
    adfPara(
      adfText('Please review affected pages/protocols and record any temporary changes in Shortfall.'),
    ),
    adfPara(adfText('Disclaimer: ', [{ type: 'strong' }]), adfText(OPENFDA_DISCLAIMER)),
  );

  return { type: 'doc', version: 1, content };
}

/** Unified ADF description for [Reversal] tasks with clickable page links and honest sample attribution. */
export function buildReversalAdf(
  changeDescription: string,
  shortage: ShortageRow | null,
  impacts: ImpactOwnerRow[],
  originalIssueKey: string | null,
  siteUrl?: string,
): AdfDoc {
  const isRealJiraKey = Boolean(
    originalIssueKey &&
      !originalIssueKey.startsWith('SAMPLE-') &&
      !originalIssueKey.startsWith('HIST-'),
  );
  const content: (AdfParagraph | AdfBulletList)[] = [
    adfPara(
      adfText('Reversal required: ', [{ type: 'strong' }]),
      adfText('The related shortage is marked Resolved on the FDA drug shortages list.'),
    ),
    adfPara(
      adfText('Temporary change to reverse: ', [{ type: 'strong' }]),
      adfText(changeDescription),
    ),
  ];

  if (shortage) {
    content.push(
      adfPara(
        adfText(
          `Drug: ${shortage.generic_name} (${shortage.presentation || shortage.package_ndc || shortage.shortage_key}) | FDA status: ${shortage.status || 'Resolved'} | NDC: ${shortage.package_ndc || 'N/A'}`,
        ),
      ),
      adfPara(
        adfText('FDA sources: ', [{ type: 'strong' }]),
        adfLink('FDA Drug Shortages Database', FDA_HUMAN_SHORTAGES_URL),
        adfText(' · '),
        adfLink('openFDA record (raw data)', fdaSourceUrl(shortage.package_ndc)),
      ),
    );
  }

  if (isRealJiraKey && originalIssueKey) {
    const parentHref = resolveSiteHref(`/browse/${originalIssueKey}`, siteUrl);
    content.push(
      adfPara(
        adfText('Original shortage response: ', [{ type: 'strong' }]),
        parentHref ? adfLink(originalIssueKey, parentHref) : adfText(originalIssueKey),
      ),
    );
  } else {
    content.push(
      adfPara(
        adfText('Source: ', [{ type: 'strong' }]),
        adfText('Sample hospital demonstration data (no parent Jira shortage response ticket).'),
      ),
    );
  }

  const pageImpacts = impacts.filter((i) => i.kind === 'page');
  if (pageImpacts.length > 0) {
    content.push(adfPara(adfText('Affected protocol page(s) to restore:', [{ type: 'strong' }])));
    content.push({
      type: 'bulletList',
      content: pageImpacts.slice(0, 10).map((item) => {
        const href = resolveSiteHref(item.url, siteUrl);
        const inline: AdfInline[] = [href ? adfLink(item.title, href) : adfText(item.title)];
        if (!isBotOwner(item.owner_name)) {
          inline.push(adfText(` — owner: ${item.owner_name}`));
        }
        return { type: 'listItem', content: [adfPara(...inline)] };
      }),
    });
  }

  const hasHumanOwner = impacts.some((i) => !isBotOwner(i.owner_name) && i.owner_account_id);
  if (!hasHumanOwner) {
    content.push(
      adfPara(
        adfText('Owner assignment note: ', [{ type: 'strong' }]),
        adfText('No human page owner resolved — left unassigned for pharmacy triage.'),
      ),
    );
  }

  content.push(
    adfPara(adfText('Confirm reversal in Shortfall and verify the Confluence page notice has cleared.')),
    adfPara(adfText('Disclaimer: ', [{ type: 'strong' }]), adfText(OPENFDA_DISCLAIMER)),
  );

  return { type: 'doc', version: 1, content };
}

function extractInsertId(rows: unknown): number | undefined {
  if (!rows) return undefined;
  if (Array.isArray(rows)) {
    const first = rows[0] as { insertId?: number } | undefined;
    return first?.insertId;
  }
  return (rows as { insertId?: number }).insertId;
}

export interface CreateJiraWorkItemOpts {
  assigneeAccountId?: string | null;
  priority?: 'High' | 'Medium' | 'Low' | null;
  parentKey?: string;
  asUser?: boolean;
  descriptionAdf?: AdfDoc;
}

/**
 * Create a Jira Task. Explicitly passes `assignee: null` when no owner
 * accountId is supplied so Jira leaves the ticket Unassigned rather than
 * falling back to the project's default lead.
 */
export async function createJiraWorkItem(
  projectKey: string,
  summary: string,
  descriptionText: string,
  opts?: CreateJiraWorkItemOpts,
): Promise<{ id: string; key: string }> {
  const client = opts?.asUser ? api.asUser() : api.asApp();
  const safeSummary = summary.replace(/\s+/g, ' ').trim().slice(0, 240);
  const fullDescription =
    opts?.parentKey && !descriptionText.includes(opts.parentKey)
      ? `${descriptionText}\n\nRelated shortage response: ${opts.parentKey}`
      : descriptionText;

  const fields: Record<string, unknown> = {
    project: { key: projectKey },
    summary: safeSummary,
    description: opts?.descriptionAdf ?? buildAdf(fullDescription),
    issuetype: { name: 'Task' },
    // Explicit null prevents Jira from silently assigning to the project lead.
    assignee: opts?.assigneeAccountId ? { accountId: opts.assigneeAccountId } : null,
  };
  if (opts?.priority) {
    fields.priority = { name: opts.priority };
  }

  const postIssue = () =>
    client.requestJira(route`/rest/api/3/issue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields }),
    });

  let res = await postIssue();
  if (!res.ok && (res.status === 400 || res.status === 403)) {
    const errText = await res.text();
    let retried = false;
    if (opts?.assigneeAccountId && /assignee/i.test(errText)) {
      // Unassignable account -> explicitly leave unassigned (null), never project default.
      fields.assignee = null;
      retried = true;
    }
    if (opts?.priority && /priority/i.test(errText)) {
      delete fields.priority;
      retried = true;
    }
    if (retried) {
      res = await postIssue();
    } else {
      throw new Error(`Jira create failed: HTTP ${res.status} ${errText}`);
    }
  }

  if (!res.ok) {
    throw new Error(`Jira create failed: HTTP ${res.status} ${await res.text()}`);
  }
  return (await res.json()) as { id: string; key: string };
}

/** Create a real Jira issue link (Relates) connecting an owner/reversal task to its parent response. */
export async function linkJiraIssues(
  inwardIssueKey: string,
  outwardIssueKey: string,
  opts?: { asUser?: boolean },
): Promise<boolean> {
  const client = opts?.asUser ? api.asUser() : api.asApp();
  try {
    const res = await client.requestJira(route`/rest/api/3/issueLink`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: { name: 'Relates' },
        inwardIssue: { key: inwardIssueKey },
        outwardIssue: { key: outwardIssueKey },
      }),
    });
    if (res.ok) return true;
    console.log(
      `[shortfall] issueLink ${inwardIssueKey} -> ${outwardIssueKey} failed: HTTP ${res.status}`,
    );
    return false;
  } catch (e) {
    console.log(`[shortfall] issueLink error: ${String(e).slice(0, 160)}`);
    return false;
  }
}

async function findShortageIssueBySummary(
  projectKey: string,
  parentSummary: string,
  opts?: { asUser?: boolean },
): Promise<{ id: string; key: string } | null> {
  const client = opts?.asUser ? api.asUser() : api.asApp();
  const term = parentSummary
    .replace(/^\[Shortage\]\s*/, '')
    .replace(/["\\]/g, ' ')
    .split(/\s+[—-]\s+/)[0]
    .trim()
    .slice(0, 80);
  if (!term) return null;
  const expectedSummary = parentSummary.replace(/\s+/g, ' ').trim().slice(0, 240);
  const jql = `project = "${projectKey.replace(/"/g, '')}" AND summary ~ "${term}"`;
  try {
    const res = await client.requestJira(
      route`/rest/api/3/search/jql?jql=${jql}&fields=summary&maxResults=20`,
      { headers: { Accept: 'application/json' } },
    );
    if (!res.ok) return null;
    const body = (await res.json()) as {
      issues?: { id?: string; key?: string; fields?: { summary?: string } }[];
    };
    const hit = (body.issues ?? []).find((i) => i.fields?.summary === expectedSummary);
    return hit?.id && hit.key ? { id: hit.id, key: hit.key } : null;
  } catch {
    return null;
  }
}

/**
 * Create a parent Jira response work item for a shortage and (optionally)
 * at most one [Owner Review] task per distinct real owner per response episode,
 * linked to the parent via a real Jira issueLink. Idempotent across runs.
 */
export async function createResponseForShortage(
  shortageKey: string,
  opts?: { createOwnerTasks?: boolean; asUser?: boolean },
): Promise<{
  created: boolean;
  alreadyExists?: boolean;
  issueKey?: string;
  ownerTasks: string[];
  error?: string;
}> {
  const settings = await getSettings();
  if (!settings.responseProjectKey) {
    return {
      created: false,
      ownerTasks: [],
      error: 'No response Jira project configured in Shortfall settings.',
    };
  }

  const shortageRows = await query<ShortageRow>(
    `SELECT shortage_key, generic_name, presentation, status, package_ndc, availability, company_name, update_date
     FROM shortage WHERE shortage_key = ? LIMIT 1`,
    [shortageKey],
  );
  const s = shortageRows[0];
  if (!s) {
    return { created: false, ownerTasks: [], error: `Unknown shortage ${shortageKey}` };
  }

  const priority = priorityForStatus(s.status);
  if (!priority) {
    return {
      created: false,
      ownerTasks: [],
      error: `Shortage ${shortageKey} is Resolved — no response ticket created.`,
    };
  }

  const ingKey = ingredientSignature(s.generic_name ?? '');
  const slot = (ingKey || shortageKey).slice(0, 256);

  const [impacts, storedSiteUrl] = await Promise.all([
    query<ImpactOwnerRow>(
      `SELECT kind, ref_id, title, url, owner_account_id, owner_name, team_name
       FROM impact_item
       WHERE shortage_key = ?
         AND (kind != 'jira' OR (title NOT LIKE '[Shortage]%' AND title NOT LIKE '[Owner Review]%' AND title NOT LIKE '[Reversal]%'))
       ORDER BY COALESCE(hop, 1), kind, title`,
      [shortageKey],
    ),
    kvs.get('siteUrl') as Promise<string | undefined>,
  ]);

  const siteUrl = storedSiteUrl ? String(storedSiteUrl).replace(/\/+$/, '') : undefined;
  const presentationLabel = s.presentation || s.package_ndc || shortageKey;
  const parentSummary = `[Shortage] ${s.generic_name} — ${presentationLabel}`;
  const parentAdf = buildResponseAdf(s, impacts, siteUrl);

  // Reconcile stale pending reservations from interrupted attempts before reserving the slot.
  const stalePending = await query<{ id: number }>(
    `SELECT id
     FROM response
     WHERE active_slot = ?
       AND state = 'pending'
       AND jira_issue_key IS NULL
       AND opened_at < NOW() - INTERVAL 5 MINUTE`,
    [slot],
  );
  for (const stale of stalePending) {
    const recovered = await findShortageIssueBySummary(settings.responseProjectKey, parentSummary, {
      asUser: opts?.asUser,
    });
    if (recovered) {
      await execute(
        `UPDATE response
         SET jira_issue_key = ?, jira_issue_id = ?, state = 'open'
         WHERE id = ?`,
        [recovered.key, recovered.id, stale.id],
      );
      return {
        created: false,
        alreadyExists: true,
        issueKey: recovered.key,
        ownerTasks: [],
      };
    }
    await execute(`DELETE FROM response WHERE id = ? AND state = 'pending' AND jira_issue_key IS NULL`, [stale.id]);
  }

  // Backstop idempotency for rows created before active_slot existed.
  const existingByKey = await query<{ id: number; jira_issue_key: string }>(
    `SELECT id, jira_issue_key FROM response WHERE shortage_key = ? AND COALESCE(state, 'open') IN ('pending', 'open') LIMIT 1`,
    [shortageKey],
  );
  if (existingByKey.length) {
    return {
      created: false,
      alreadyExists: true,
      issueKey: existingByKey[0].jira_issue_key,
      ownerTasks: [],
    };
  }

  if (ingKey) {
    const openRows = await query<{ id: number; ingredient: string; jira_issue_key: string }>(
      `SELECT id, ingredient, jira_issue_key
       FROM response
       WHERE COALESCE(state, 'open') IN ('pending', 'open')
         AND jira_issue_key IS NOT NULL
         AND jira_issue_key NOT LIKE 'SAMPLE-%'
         AND jira_issue_key NOT LIKE 'HIST-%'`,
    );
    const sameIng = openRows.find(
      (r) => ingredientSignature(r.ingredient ?? '') === ingKey,
    );
    if (sameIng) {
      return {
        created: false,
        alreadyExists: true,
        issueKey: sameIng.jira_issue_key,
        ownerTasks: [],
      };
    }
  }

  let responseId = 0;
  try {
    const insertRes = await sql
      .prepare<UpdateQueryResponse>(
        `INSERT INTO response (shortage_key, ingredient, state, active_slot, opened_at)
         VALUES (?, ?, 'pending', ?, NOW())`,
      )
      .bindParams(shortageKey, s.generic_name.slice(0, 256), slot)
      .execute();
    responseId =
      extractInsertId(insertRes.rows) ??
      (
        await query<{ id: number }>(
          `SELECT id FROM response WHERE active_slot = ? AND state = 'pending' ORDER BY id DESC LIMIT 1`,
          [slot],
        )
      )[0]?.id ??
      0;
  } catch (err) {
    const msg = String(err instanceof Error ? err.message : err).toLowerCase();
    if (msg.includes('duplicate') || msg.includes('unique') || msg.includes('1062')) {
      const existing = await query<{ id: number; jira_issue_key: string | null }>(
        `SELECT id, jira_issue_key
         FROM response
         WHERE active_slot = ? AND COALESCE(state, 'open') IN ('pending', 'open')
         ORDER BY id DESC
         LIMIT 1`,
        [slot],
      );
      return {
        created: false,
        alreadyExists: true,
        issueKey: existing[0]?.jira_issue_key ?? undefined,
        ownerTasks: [],
      };
    }
    return { created: false, ownerTasks: [], error: String(err) };
  }

  let issue: { id: string; key: string };
  try {
    issue = await createJiraWorkItem(settings.responseProjectKey, parentSummary, parentSummary, {
      assigneeAccountId: null, // Parent response stays unassigned for pharmacy triage
      priority,
      asUser: opts?.asUser,
      descriptionAdf: parentAdf,
    });
  } catch (e) {
    // A network/5xx failure can occur after Jira has already accepted the
    // issue. Reconcile by exact summary before releasing the active slot so a
    // retry does not create a duplicate parent response.
    const recovered = await findShortageIssueBySummary(settings.responseProjectKey, parentSummary, {
      asUser: opts?.asUser,
    });
    if (recovered) {
      await execute(
        `UPDATE response
         SET jira_issue_key = ?, jira_issue_id = ?, state = 'open'
         WHERE id = ?`,
        [recovered.key, recovered.id, responseId],
      );
      return {
        created: false,
        alreadyExists: true,
        issueKey: recovered.key,
        ownerTasks: [],
      };
    }
    await execute(
      `DELETE FROM response WHERE id = ? AND state = 'pending' AND jira_issue_key IS NULL`,
      [responseId],
    );
    return { created: false, ownerTasks: [], error: String(e) };
  }

  await execute(
    `UPDATE response
     SET jira_issue_key = ?, jira_issue_id = ?, state = 'open'
     WHERE id = ?`,
    [issue.key, issue.id, responseId],
  );

  const ownerTasks: string[] = [];
  if (opts?.createOwnerTasks !== false) {
    const byOwner = new Map<
      string,
      { ownerName: string; ownerAccountId?: string; items: { title: string; url: string }[] }
    >();
    for (const item of impacts) {
      const name = (item.owner_name ?? '').trim();
      if (isBotOwner(name)) continue;
      const acct = (item.owner_account_id ?? '').trim() || undefined;
      const ownerKey = acct ? `acct:${acct}` : `name:${name.toLowerCase()}`;
      const entry = byOwner.get(ownerKey);
      if (entry) {
        if (!entry.items.some((x) => x.title === item.title)) {
          entry.items.push({ title: item.title, url: item.url });
        }
      } else {
        byOwner.set(ownerKey, {
          ownerName: name,
          ownerAccountId: acct,
          items: [{ title: item.title, url: item.url }],
        });
      }
    }

    const effectiveIngKey = ingKey || shortageKey;
    for (const [ownerKey, owner] of byOwner.entries()) {
      // Idempotent within this response episode only; a future episode for the
      // same ingredient intentionally receives fresh owner review tasks.
      const existingTask = await query<{ jira_issue_key: string }>(
        `SELECT jira_issue_key FROM owner_task WHERE response_id = ? AND owner_key = ? LIMIT 1`,
        [responseId, ownerKey],
      );
      if (existingTask.length) continue;

      const ownerSummary = `[Owner Review] ${s.generic_name} — ${owner.ownerName}`;
      const ownerAdf = buildOwnerTaskAdf(s, issue.key, owner.ownerName, owner.items, siteUrl);

      try {
        const sub = await createJiraWorkItem(
          settings.responseProjectKey,
          ownerSummary,
          ownerSummary,
          {
            assigneeAccountId: owner.ownerAccountId ?? null,
            priority,
            parentKey: issue.key,
            asUser: opts?.asUser,
            descriptionAdf: ownerAdf,
          },
        );
        await linkJiraIssues(sub.key, issue.key, { asUser: opts?.asUser });
        await execute(
          `INSERT IGNORE INTO owner_task
             (response_id, ingredient_key, owner_key, owner_account_id, owner_name, jira_issue_key, jira_issue_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, NOW())`,
          [
            responseId,
            effectiveIngKey.slice(0, 256),
            ownerKey.slice(0, 128),
            owner.ownerAccountId ?? null,
            owner.ownerName.slice(0, 256),
            sub.key,
            sub.id,
          ],
        );
        ownerTasks.push(sub.key);
      } catch (e) {
        console.log(`[shortfall] owner task failed for ${owner.ownerName}: ${String(e)}`);
      }
    }
  }

  return { created: true, issueKey: issue.key, ownerTasks };
}

/**
 * Create missing [Owner Review] Jira tasks (with real Relates issue links)
 * for an existing open response once human page owners have been resolved
 * (e.g. after running Enrich owners & links). Idempotent per (response, owner).
 */
export async function createOwnerTasksForResponse(
  shortageKey: string,
  opts?: { asUser?: boolean },
): Promise<{ created: string[]; skippedExisting: number; parentIssueKey?: string; error?: string }> {
  const settings = await getSettings();
  if (!settings.responseProjectKey) {
    return { created: [], skippedExisting: 0, error: 'No response Jira project configured.' };
  }

  const shortageRows = await query<ShortageRow>(
    `SELECT shortage_key, generic_name, presentation, status, package_ndc, availability, company_name, update_date
     FROM shortage WHERE shortage_key = ? LIMIT 1`,
    [shortageKey],
  );
  const s = shortageRows[0];
  if (!s) return { created: [], skippedExisting: 0, error: `Unknown shortage ${shortageKey}` };

  const ingKey = ingredientSignature(s.generic_name ?? '');
  const openRespRows = await query<{ id: number; ingredient: string; jira_issue_key: string }>(
    `SELECT id, ingredient, jira_issue_key
     FROM response
     WHERE COALESCE(state, 'open') = 'open'
       AND jira_issue_key IS NOT NULL
       AND jira_issue_key NOT LIKE 'SAMPLE-%'
       AND jira_issue_key NOT LIKE 'HIST-%'`,
  );
  const resp =
    openRespRows.find((r) => ingredientSignature(r.ingredient ?? '') === ingKey) ??
    (
      await query<{ id: number; ingredient: string; jira_issue_key: string }>(
        `SELECT id, ingredient, jira_issue_key FROM response WHERE shortage_key = ? AND COALESCE(state, 'open') = 'open' LIMIT 1`,
        [shortageKey],
      )
    )[0];
  if (!resp) {
    return { created: [], skippedExisting: 0, error: 'No open Jira response exists for this ingredient yet.' };
  }

  const [impacts, storedSiteUrl] = await Promise.all([
    query<ImpactOwnerRow>(
      `SELECT kind, ref_id, title, url, owner_account_id, owner_name, team_name
       FROM impact_item
       WHERE shortage_key = ?
         AND (kind != 'jira' OR (title NOT LIKE '[Shortage]%' AND title NOT LIKE '[Owner Review]%' AND title NOT LIKE '[Reversal]%'))
       ORDER BY COALESCE(hop, 1), kind, title`,
      [shortageKey],
    ),
    kvs.get('siteUrl') as Promise<string | undefined>,
  ]);
  const siteUrl = storedSiteUrl ? String(storedSiteUrl).replace(/\/+$/, '') : undefined;
  const priority = priorityForStatus(s.status) ?? 'High';

  const byOwner = new Map<
    string,
    { ownerName: string; ownerAccountId?: string; items: { title: string; url: string }[] }
  >();
  for (const item of impacts) {
    const name = (item.owner_name ?? '').trim();
    if (isBotOwner(name)) continue;
    const acct = (item.owner_account_id ?? '').trim() || undefined;
    const ownerKey = acct ? `acct:${acct}` : `name:${name.toLowerCase()}`;
    const entry = byOwner.get(ownerKey);
    if (entry) {
      if (!entry.items.some((x) => x.title === item.title)) {
        entry.items.push({ title: item.title, url: item.url });
      }
    } else {
      byOwner.set(ownerKey, {
        ownerName: name,
        ownerAccountId: acct,
        items: [{ title: item.title, url: item.url }],
      });
    }
  }

  const created: string[] = [];
  let skippedExisting = 0;
  const effectiveIngKey = ingKey || shortageKey;

  for (const [ownerKey, owner] of byOwner.entries()) {
    const existing = await query<{ jira_issue_key: string }>(
      `SELECT jira_issue_key FROM owner_task WHERE response_id = ? AND owner_key = ? LIMIT 1`,
      [resp.id, ownerKey],
    );
    if (existing.length) {
      skippedExisting++;
      continue;
    }

    const ownerSummary = `[Owner Review] ${s.generic_name} — ${owner.ownerName}`;
    const ownerAdf = buildOwnerTaskAdf(s, resp.jira_issue_key, owner.ownerName, owner.items, siteUrl);
    const sub = await createJiraWorkItem(settings.responseProjectKey, ownerSummary, ownerSummary, {
      assigneeAccountId: owner.ownerAccountId ?? null,
      priority,
      parentKey: resp.jira_issue_key,
      asUser: opts?.asUser,
      descriptionAdf: ownerAdf,
    });
    await linkJiraIssues(sub.key, resp.jira_issue_key, { asUser: opts?.asUser });
    await execute(
      `INSERT IGNORE INTO owner_task
         (response_id, ingredient_key, owner_key, owner_account_id, owner_name, jira_issue_key, jira_issue_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NOW())`,
      [
        resp.id,
        effectiveIngKey.slice(0, 256),
        ownerKey.slice(0, 128),
        owner.ownerAccountId ?? null,
        owner.ownerName.slice(0, 256),
        sub.key,
        sub.id,
      ],
    );
    created.push(sub.key);
  }

  return { created, skippedExisting, parentIssueKey: resp.jira_issue_key };
}

/**
 * Create missing [Owner Review] Jira tasks (with real Relates issue links)
 * across ALL open Jira shortage responses whose impacted pages now have
 * resolved human owners. Idempotent: at most 1 task per (response, owner).
 */
export async function syncOwnerTasksForOpenResponses(
  opts?: { asUser?: boolean },
): Promise<{ created: string[]; skippedExisting: number }> {
  const settings = await getSettings();
  if (!settings.responseProjectKey) {
    return { created: [], skippedExisting: 0 };
  }

  const openResponses = await query<{
    id: number;
    shortage_key: string;
    ingredient: string;
    jira_issue_key: string;
  }>(
    `SELECT id, shortage_key, ingredient, jira_issue_key
     FROM response
     WHERE COALESCE(state, 'open') = 'open'
       AND jira_issue_key IS NOT NULL
       AND jira_issue_key NOT LIKE 'SAMPLE-%'
       AND jira_issue_key NOT LIKE 'HIST-%'`,
  );
  if (!openResponses.length) return { created: [], skippedExisting: 0 };

  const [allImpacts, existingTasks, storedSiteUrl] = await Promise.all([
    query<ImpactOwnerRow & { shortage_key: string; generic_name: string }>(
      `SELECT i.shortage_key, s.generic_name, i.kind, i.ref_id, i.title, i.url,
              i.owner_account_id, i.owner_name, i.team_name
       FROM impact_item i
       JOIN shortage s ON s.shortage_key = i.shortage_key
       WHERE i.owner_name IS NOT NULL
         AND i.owner_name != ''
         AND LOWER(i.owner_name) != 'shortfall'
         AND (i.kind != 'jira' OR (i.title NOT LIKE '[Shortage]%' AND i.title NOT LIKE '[Owner Review]%' AND i.title NOT LIKE '[Reversal]%'))`,
    ),
    query<{ response_id: number; owner_key: string }>(
      `SELECT response_id, owner_key FROM owner_task`,
    ),
    kvs.get('siteUrl') as Promise<string | undefined>,
  ]);

  const siteUrl = storedSiteUrl ? String(storedSiteUrl).replace(/\/+$/, '') : undefined;
  const existingPairs = new Set(
    existingTasks.map((t) => `${t.response_id}|${t.owner_key}`),
  );

  // Group impacted items with human owners by exact ingredientSignature.
  const impactsBySig = new Map<string, (ImpactOwnerRow & { shortage_key: string })[]>();
  for (const row of allImpacts) {
    const sig = ingredientSignature(row.generic_name);
    if (!sig) continue;
    const list = impactsBySig.get(sig) ?? [];
    list.push(row);
    impactsBySig.set(sig, list);
  }

  const created: string[] = [];
  let skippedExisting = 0;

  for (const resp of openResponses) {
    const sig = ingredientSignature(resp.ingredient);
    const impacts = impactsBySig.get(sig) ?? [];
    if (!impacts.length) continue;

    const shortageRows = await query<ShortageRow>(
      `SELECT shortage_key, generic_name, presentation, status, package_ndc, availability, company_name, update_date
       FROM shortage WHERE shortage_key = ? LIMIT 1`,
      [resp.shortage_key],
    );
    const s = shortageRows[0];
    if (!s) continue;
    const priority = priorityForStatus(s.status) ?? 'High';

    const byOwner = new Map<
      string,
      { ownerName: string; ownerAccountId?: string; items: { title: string; url: string }[] }
    >();
    for (const item of impacts) {
      const name = (item.owner_name ?? '').trim();
      if (isBotOwner(name)) continue;
      const acct = (item.owner_account_id ?? '').trim() || undefined;
      const ownerKey = acct ? `acct:${acct}` : `name:${name.toLowerCase()}`;
      const entry = byOwner.get(ownerKey);
      if (entry) {
        if (!entry.items.some((x) => x.title === item.title)) {
          entry.items.push({ title: item.title, url: item.url });
        }
      } else {
        byOwner.set(ownerKey, {
          ownerName: name,
          ownerAccountId: acct,
          items: [{ title: item.title, url: item.url }],
        });
      }
    }

    const effectiveIngKey = sig || resp.shortage_key;
    for (const [ownerKey, owner] of byOwner.entries()) {
      const pairKey = `${resp.id}|${ownerKey}`;
      if (existingPairs.has(pairKey)) {
        skippedExisting++;
        continue;
      }
      existingPairs.add(pairKey);

      const ownerSummary = `[Owner Review] ${s.generic_name} — ${owner.ownerName}`;
      const ownerAdf = buildOwnerTaskAdf(s, resp.jira_issue_key, owner.ownerName, owner.items, siteUrl);
      try {
        const sub = await createJiraWorkItem(settings.responseProjectKey, ownerSummary, ownerSummary, {
          assigneeAccountId: owner.ownerAccountId ?? null,
          priority,
          parentKey: resp.jira_issue_key,
          asUser: opts?.asUser,
          descriptionAdf: ownerAdf,
        });
        await linkJiraIssues(sub.key, resp.jira_issue_key, { asUser: opts?.asUser });
        await execute(
          `INSERT IGNORE INTO owner_task
             (response_id, ingredient_key, owner_key, owner_account_id, owner_name, jira_issue_key, jira_issue_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, NOW())`,
          [
            resp.id,
            effectiveIngKey.slice(0, 256),
            ownerKey.slice(0, 128),
            owner.ownerAccountId ?? null,
            owner.ownerName.slice(0, 256),
            sub.key,
            sub.id,
          ],
        );
        created.push(sub.key);
      } catch (e) {
        console.log(`[shortfall] syncOwnerTasks failed for ${owner.ownerName}: ${String(e)}`);
      }
    }
  }

  return { created, skippedExisting };
}

/**
 * Create at most one automatic Jira response (plus deduplicated per-owner
 * review tasks) per newly matched non-resolved ingredient so a multi-NDC
 * shortage never floods Jira with duplicate tickets.
 */
export async function createResponsesForNewMatches(
  newMatchedKeys: string[],
): Promise<{ created: number; ownerTasks?: number; skipped?: string; errors?: string[] }> {
  const settings = await getSettings();
  if (!settings.responseProjectKey) {
    return { created: 0, skipped: 'no response project configured' };
  }

  const openResponses = await query<{ ingredient: string }>(
    `SELECT ingredient
     FROM response
     WHERE COALESCE(state, 'open') = 'open'
       AND jira_issue_key IS NOT NULL
       AND jira_issue_key NOT LIKE 'SAMPLE-%'
       AND jira_issue_key NOT LIKE 'HIST-%'`,
  );
  const coveredIngredients = new Set(
    openResponses
      .map((r) => ingredientSignature(r.ingredient ?? ''))
      .filter(Boolean),
  );

  const errors: string[] = [];
  let created = 0;
  let ownerTasks = 0;
  const uniqueKeys = [...new Set(newMatchedKeys)];

  for (const key of uniqueKeys) {
    if (created >= MAX_AUTO_RESPONSES_PER_SYNC) break;
    const rows = await query<{ status: string; generic_name: string }>(
      `SELECT status, generic_name FROM shortage WHERE shortage_key = ? LIMIT 1`,
      [key],
    );
    const row = rows[0];
    if (!row || !priorityForStatus(row.status)) continue;

    const ingKey = ingredientSignature(row.generic_name ?? '');
    if (ingKey && coveredIngredients.has(ingKey)) continue;

    const res = await createResponseForShortage(key);
    if (res.created) {
      created++;
      ownerTasks += res.ownerTasks.length;
      if (ingKey) coveredIngredients.add(ingKey);
    } else if (res.error) {
      errors.push(`${key}: ${res.error}`);
    }
  }

  return {
    created,
    ownerTasks,
    errors: errors.length ? errors : undefined,
  };
}

/**
 * Close open responses whose match dropped out / was superseded (and no other
 * active match remains for the same ingredient), so stale false matches never
 * linger on the dashboard.
 */
export async function closeSupersededResponses(
  activeMatchedKeys: Set<string>,
): Promise<{ closed: number }> {
  const openResponses = await query<{
    id: number;
    shortage_key: string;
    ingredient: string;
    jira_issue_key: string;
  }>(
    `SELECT id, shortage_key, ingredient, jira_issue_key
     FROM response
     WHERE COALESCE(state, 'open') = 'open'
       AND jira_issue_key IS NOT NULL
       AND jira_issue_key NOT LIKE 'SAMPLE-%'
       AND jira_issue_key NOT LIKE 'HIST-%'`,
  );
  if (!openResponses.length) return { closed: 0 };

  const activeMatchedRows = await query<{ generic_name: string }>(
    `SELECT DISTINCT s.generic_name
     FROM shortage s
     JOIN \`match\` m ON m.shortage_key = s.shortage_key AND m.superseded = 0`,
  );
  const activeIngredients = new Set(
    activeMatchedRows
      .map((r) => ingredientSignature(r.generic_name ?? ''))
      .filter(Boolean),
  );

  let closed = 0;
  for (const resp of openResponses) {
    if (activeMatchedKeys.has(resp.shortage_key)) continue;
    const ingKey = ingredientSignature(resp.ingredient ?? '');
    if (ingKey && activeIngredients.has(ingKey)) continue;
    await execute(
      `UPDATE response SET state = 'superseded', resolved_at = NOW(), active_slot = NULL WHERE id = ?`,
      [resp.id],
    );
    closed++;
  }
  return { closed };
}

export interface TemporaryChangeTarget {
  pageId?: string;
  pageTitle?: string;
  pageUrl?: string;
  ownerAccountId?: string;
  ownerName?: string;
}

/** Record a temporary mitigation change linked to a shortage response. */
export async function recordTemporaryChange(
  responseId: number,
  description: string,
  impactItemId?: number | null,
  target?: TemporaryChangeTarget,
): Promise<{ id: number }> {
  let impactRow:
    | {
        id: number;
        ref_id: string;
        title: string;
        url: string;
        owner_account_id: string | null;
        owner_name: string | null;
      }
    | undefined;
  if (impactItemId != null) {
    const rows = await query<{
      id: number;
      ref_id: string;
      title: string;
      url: string;
      owner_account_id: string | null;
      owner_name: string | null;
    }>(
      `SELECT id, ref_id, title, url, owner_account_id, owner_name
       FROM impact_item
       WHERE id = ? AND kind = 'page'
       LIMIT 1`,
      [impactItemId],
    );
    impactRow = rows[0];
  } else if (target?.pageId) {
    const rows = await query<{
      id: number;
      ref_id: string;
      title: string;
      url: string;
      owner_account_id: string | null;
      owner_name: string | null;
    }>(
      `SELECT id, ref_id, title, url, owner_account_id, owner_name
       FROM impact_item
       WHERE kind = 'page' AND ref_id = ?
       ORDER BY id ASC
       LIMIT 1`,
      [String(target.pageId)],
    );
    impactRow = rows[0];
  }

  const targetPageId = impactRow?.ref_id ?? target?.pageId ?? null;
  const targetPageTitle = impactRow?.title ?? target?.pageTitle ?? null;
  const targetPageUrl = impactRow?.url ?? target?.pageUrl ?? null;
  const targetOwnerAccountId = impactRow?.owner_account_id ?? target?.ownerAccountId ?? null;
  const targetOwnerName = impactRow?.owner_name ?? target?.ownerName ?? null;

  const res = await sql
    .prepare<UpdateQueryResponse>(
      `INSERT INTO temporary_change (
         response_id, description, impact_item_id, state, created_at,
         target_page_id, target_page_title, target_page_url,
         target_owner_account_id, target_owner_name
       ) VALUES (?, ?, ?, 'open', NOW(), ?, ?, ?, ?, ?)`,
    )
    .bindParams(
      responseId,
      description.slice(0, 1024),
      impactItemId ?? impactRow?.id ?? null,
      targetPageId ? String(targetPageId).slice(0, 64) : null,
      targetPageTitle ? String(targetPageTitle).slice(0, 512) : null,
      targetPageUrl ? String(targetPageUrl).slice(0, 1024) : null,
      targetOwnerAccountId ? String(targetOwnerAccountId).slice(0, 64) : null,
      targetOwnerName ? String(targetOwnerName).slice(0, 256) : null,
    )
    .execute();

  await execute(`UPDATE response SET reversal_needed = 1 WHERE id = ?`, [responseId]);

  const insertId = extractInsertId(res.rows);
  if (insertId) return { id: insertId };

  const lookup = await query<{ id: number }>(
    `SELECT id FROM temporary_change WHERE response_id = ? ORDER BY id DESC LIMIT 1`,
    [responseId],
  );
  return { id: lookup[0]?.id ?? 0 };
}

/** Mark a temporary change as reversed after clinical confirmation. */
export async function markTemporaryChangeReversed(changeId: number): Promise<void> {
  await execute(
    `UPDATE temporary_change SET state = 'reversed', reversed_at = NOW() WHERE id = ?`,
    [changeId],
  );
}

export async function processReversalsForResponse(
  response: { id: number; shortage_key: string; jira_issue_key: string | null; ingredient?: string | null },
  projectKey: string,
  errors: string[],
  opts?: { asUser?: boolean },
): Promise<number> {
  let opened = 0;
  const [changes, shortageRows, impacts, storedSiteUrl] = await Promise.all([
    query<{
      id: number;
      description: string;
      impact_item_id: number | null;
      target_page_id: string | null;
      target_page_title: string | null;
      target_page_url: string | null;
      target_owner_account_id: string | null;
      target_owner_name: string | null;
    }>(
      `SELECT id, description, impact_item_id, target_page_id, target_page_title, target_page_url,
              target_owner_account_id, target_owner_name
       FROM temporary_change
       WHERE response_id = ? AND state = 'open'`,
      [response.id],
    ),
    query<ShortageRow>(
      `SELECT shortage_key, generic_name, presentation, status, package_ndc, availability, company_name, update_date
       FROM shortage WHERE shortage_key = ? LIMIT 1`,
      [response.shortage_key],
    ),
    query<ImpactOwnerRow>(
      `SELECT kind, ref_id, title, url, owner_account_id, owner_name, team_name
       FROM impact_item
       WHERE shortage_key = ?
         AND (kind != 'jira' OR (title NOT LIKE '[Shortage]%' AND title NOT LIKE '[Owner Review]%' AND title NOT LIKE '[Reversal]%'))
       ORDER BY COALESCE(hop, 1), kind, title`,
      [response.shortage_key],
    ),
    kvs.get('siteUrl') as Promise<string | undefined>,
  ]);

  const shortage = shortageRows[0] ?? null;
  const targetSig = ingredientSignature(shortage?.generic_name ?? response.ingredient ?? '');
  if (targetSig) {
    const activeSiblingRows = await query<{ generic_name: string }>(
      `SELECT DISTINCT s.generic_name
       FROM shortage s
       JOIN \`match\` m ON m.shortage_key = s.shortage_key AND m.superseded = 0
       WHERE s.status IN ('Current', 'To Be Discontinued')`,
    );
    const activeSibling = activeSiblingRows.some(
      (row) => ingredientSignature(row.generic_name ?? '') === targetSig,
    );
    if (activeSibling) {
      const note = `${response.shortage_key}: active sibling presentation with the same ingredient remains in shortage; response left open and ingredient-wide reversals deferred`;
      console.log(`[shortfall] ${note}`);
      errors.push(note);
      return 0;
    }
  }

  const siteUrl = storedSiteUrl ? String(storedSiteUrl).replace(/\/+$/, '') : undefined;
  const firstHuman = impacts.find((i) => !isBotOwner(i.owner_name) && i.owner_account_id);
  const isRealParent = Boolean(
    response.jira_issue_key &&
      !response.jira_issue_key.startsWith('SAMPLE-') &&
      !response.jira_issue_key.startsWith('HIST-'),
  );
  let failedCount = 0;

  for (const change of changes) {
    try {
      const targetImpact: ImpactOwnerRow | null = change.target_page_id
        ? {
            kind: 'page',
            ref_id: change.target_page_id,
            title: change.target_page_title ?? `Confluence page ${change.target_page_id}`,
            url: change.target_page_url ?? `/wiki/pages/viewpage.action?pageId=${change.target_page_id}`,
            owner_account_id: change.target_owner_account_id,
            owner_name: change.target_owner_name,
            team_name: null,
          }
        : null;
      const prioritizedImpacts = targetImpact
        ? [targetImpact, ...impacts.filter((i) => !(i.kind === 'page' && i.ref_id === targetImpact.ref_id))]
        : impacts;
      const targetOwnerIsHuman = Boolean(
        change.target_owner_account_id &&
          (change.target_owner_name ?? '').trim().toLowerCase() !== 'shortfall',
      );
      const reversalAdf = buildReversalAdf(
        change.description,
        shortage,
        prioritizedImpacts,
        response.jira_issue_key,
        siteUrl,
      );
      const issue = await createJiraWorkItem(
        projectKey,
        `[Reversal] ${change.description}`,
        change.description,
        {
          assigneeAccountId: targetOwnerIsHuman
            ? change.target_owner_account_id
            : firstHuman?.owner_account_id ?? null,
          priority: 'Medium',
          parentKey: isRealParent ? response.jira_issue_key ?? undefined : undefined,
          asUser: opts?.asUser,
          descriptionAdf: reversalAdf,
        },
      );
      if (isRealParent && response.jira_issue_key) {
        await linkJiraIssues(issue.key, response.jira_issue_key, { asUser: opts?.asUser });
      }
      await execute(
        `UPDATE temporary_change SET reversal_issue_key = ?, state = 'reversal_open' WHERE id = ?`,
        [issue.key, change.id],
      );
      opened++;
    } catch (e) {
      failedCount++;
      errors.push(`${response.shortage_key}/${change.id}: ${String(e)}`);
    }
  }

  const remainingOpen = failedCount === 0
    ? await query<{ n: number }>(
        `SELECT COUNT(*) AS n FROM temporary_change WHERE response_id = ? AND state = 'open'`,
        [response.id],
      )
    : [];
  if (failedCount === 0 && Number(remainingOpen[0]?.n ?? 0) === 0) {
    await execute(
      `UPDATE response
       SET state = 'resolved', resolved_at = NOW(), reversal_needed = 0, active_slot = NULL
       WHERE id = ?`,
      [response.id],
    );
  }
  return opened;
}

/**
 * When FDA marks a shortage resolved during sync, open one reversal task per
 * open temporary change and mark the response resolved.
 */
export async function openReversalTasks(
  resolvedKeys: string[],
): Promise<{ opened: number; errors?: string[] }> {
  const settings = await getSettings();
  if (!settings.responseProjectKey || !settings.autoCreateResponses) {
    return { opened: 0 };
  }

  const errors: string[] = [];
  let opened = 0;

  for (const key of resolvedKeys) {
    const responses = await query<{ id: number; shortage_key: string; jira_issue_key: string | null }>(
      `SELECT id, shortage_key, jira_issue_key FROM response WHERE shortage_key = ?`,
      [key],
    );
    for (const resp of responses) {
      opened += await processReversalsForResponse(resp, settings.responseProjectKey, errors);
    }
  }

  return { opened, errors: errors.length ? errors : undefined };
}

/**
 * Check all responses whose shortage is currently Resolved on the FDA list
 * and still have open temporary changes, opening [Reversal] Jira tasks for them.
 */
export async function openReversalTasksForResolvedResponses(): Promise<{
  opened: number;
  errors?: string[];
}> {
  const settings = await getSettings();
  if (!settings.responseProjectKey) {
    return { opened: 0, errors: ['No response Jira project configured in Shortfall settings.'] };
  }

  const responses = await query<{ id: number; shortage_key: string; jira_issue_key: string | null }>(
    `SELECT DISTINCT r.id, r.shortage_key, r.jira_issue_key
     FROM response r
     JOIN shortage s ON s.shortage_key = r.shortage_key
     JOIN temporary_change tc ON tc.response_id = r.id
     WHERE s.status = 'Resolved' AND tc.state = 'open'`,
  );

  const errors: string[] = [];
  let opened = 0;

  for (const resp of responses) {
    opened += await processReversalsForResponse(resp, settings.responseProjectKey, errors);
  }

  return { opened, errors: errors.length ? errors : undefined };
}

interface JiraSearchIssue {
  key: string;
  fields: {
    summary?: string;
    created?: string;
    status?: { name?: string };
    priority?: { name?: string };
    assignee?: { displayName?: string } | null;
    reporter?: { displayName?: string; accountType?: string; accountId?: string } | null;
  };
}

function isShortfallAppReporter(reporter?: JiraSearchIssue['fields']['reporter']): boolean {
  if (!reporter) return false;
  const name = (reporter.displayName ?? '').trim().toLowerCase();
  return reporter.accountType === 'app' || name.includes('shortfall');
}

function classifyShortfallSummary(summary?: string): 'shortage' | 'ownerReview' | 'reversal' | null {
  const s = (summary ?? '').trim();
  if (s.startsWith('[Shortage]')) return 'shortage';
  if (s.startsWith('[Owner Review]')) return 'ownerReview';
  if (s.startsWith('[Reversal]')) return 'reversal';
  return null;
}

/**
 * Safe cleanup for Shortfall-created issues in the configured response project
 * (e.g. PROC). Dry-run by default: only deletes when `confirm: true` is passed.
 * Never touches non-Shortfall issues (Purchase Requests, Corporate Credit Card, etc.).
 */
export async function cleanupShortfallProcIssues(opts: {
  confirm?: boolean;
  projectKey?: string;
  maxDeletes?: number;
} = {}): Promise<{
  dryRun: boolean;
  projectKey: string;
  totalProjectIssues: number;
  preservedOtherProcIssues: number;
  matchedCount: number;
  breakdown: { shortage: number; ownerReview: number; reversal: number };
  matchedIssues: {
    key: string;
    kind: 'shortage' | 'ownerReview' | 'reversal';
    summary: string;
    reporter: string;
    assignee: string;
    priority: string;
    created: string;
  }[];
  sqlRowsMatched: { response: number; ownerTask: number; selfImpact: number };
  deletedJiraIssues: number;
  jiraDeleteErrors: number;
  remainingToDelete: number;
  clearedSqlRows: { response: number; ownerTask: number; selfImpact: number };
}> {
  const settings = await getSettings();
  const projectKey = (opts.projectKey ?? settings.responseProjectKey ?? 'PROC').trim();
  const confirm = opts.confirm === true;
  const maxDeletes = opts.maxDeletes ?? 80;

  // Page through ALL issues in the project via Jira v3 enhanced JQL search.
  const allIssues: JiraSearchIssue[] = [];
  let nextPageToken: string | undefined;
  const jql = `project = "${projectKey}" ORDER BY created ASC`;
  for (let page = 0; page < 20; page++) {
    const res = await api.asApp().requestJira(
      nextPageToken
        ? route`/rest/api/3/search/jql?jql=${jql}&maxResults=100&fields=summary,reporter,created,status,assignee,priority&nextPageToken=${nextPageToken}`
        : route`/rest/api/3/search/jql?jql=${jql}&maxResults=100&fields=summary,reporter,created,status,assignee,priority`,
      { headers: { Accept: 'application/json' } },
    );
    if (!res.ok) {
      throw new Error(`Jira search failed: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    }
    const body = (await res.json()) as {
      issues?: JiraSearchIssue[];
      nextPageToken?: string;
      isLast?: boolean;
    };
    allIssues.push(...(body.issues ?? []));
    if (body.isLast || !body.nextPageToken || !(body.issues ?? []).length) break;
    nextPageToken = body.nextPageToken;
  }

  const matchedIssues: {
    key: string;
    kind: 'shortage' | 'ownerReview' | 'reversal';
    summary: string;
    reporter: string;
    assignee: string;
    priority: string;
    created: string;
  }[] = [];
  const breakdown = { shortage: 0, ownerReview: 0, reversal: 0 };

  for (const issue of allIssues) {
    const kind = classifyShortfallSummary(issue.fields?.summary);
    if (!kind) continue;
    if (!isShortfallAppReporter(issue.fields?.reporter)) continue;
    breakdown[kind]++;
    matchedIssues.push({
      key: issue.key,
      kind,
      summary: issue.fields?.summary ?? '',
      reporter: issue.fields?.reporter?.displayName ?? 'unknown',
      assignee: issue.fields?.assignee?.displayName ?? 'Unassigned',
      priority: issue.fields?.priority?.name ?? 'None',
      created: issue.fields?.created ?? '',
    });
  }

  const preservedOtherProcIssues = allIssues.length - matchedIssues.length;

  const [respRows, ownerTaskRows, selfImpactRows] = await Promise.all([
    query<{ id: number; jira_issue_key: string }>(
      `SELECT id, jira_issue_key
       FROM response
       WHERE jira_issue_key IS NOT NULL
         AND jira_issue_key LIKE ?`,
      [`${projectKey}-%`],
    ),
    query<{ id: number; jira_issue_key: string }>(
      `SELECT id, jira_issue_key FROM owner_task WHERE jira_issue_key LIKE ?`,
      [`${projectKey}-%`],
    ),
    query<{ n: number }>(
      `SELECT COUNT(*) AS n
       FROM impact_item
       WHERE kind = 'jira'
         AND (
           title LIKE '[Shortage]%'
           OR title LIKE '[Owner Review]%'
           OR title LIKE '[Reversal]%'
           OR ref_id LIKE ?
         )`,
      [`${projectKey}-%`],
    ),
  ]);

  const sqlRowsMatched = {
    response: respRows.length,
    ownerTask: ownerTaskRows.length,
    selfImpact: Number(selfImpactRows[0]?.n ?? 0),
  };

  if (!confirm) {
    return {
      dryRun: true,
      projectKey,
      totalProjectIssues: allIssues.length,
      preservedOtherProcIssues,
      matchedCount: matchedIssues.length,
      breakdown,
      matchedIssues,
      sqlRowsMatched,
      deletedJiraIssues: 0,
      jiraDeleteErrors: 0,
      remainingToDelete: matchedIssues.length,
      clearedSqlRows: { response: 0, ownerTask: 0, selfImpact: 0 },
    };
  }

  const batch = matchedIssues.slice(0, maxDeletes);
  let deletedJiraIssues = 0;
  let jiraDeleteErrors = 0;
  const deletedKeys: string[] = [];

  await mapWithConcurrency(batch, 6, async (item) => {
    try {
      const res = await api.asApp().requestJira(route`/rest/api/3/issue/${item.key}`, {
        method: 'DELETE',
        headers: { Accept: 'application/json' },
      });
      if (res.ok || res.status === 404) {
        deletedJiraIssues++;
        deletedKeys.push(item.key);
      } else {
        jiraDeleteErrors++;
      }
    } catch {
      jiraDeleteErrors++;
    }
  });

  let clearedResp = 0;
  let clearedOwner = 0;
  if (deletedKeys.length > 0) {
    const ph = deletedKeys.map(() => '?').join(',');
    const matchingResp = await query<{ id: number }>(
      `SELECT id FROM response WHERE jira_issue_key IN (${ph})`,
      deletedKeys,
    );
    clearedResp = matchingResp.length;
    if (clearedResp > 0) {
      await execute(`DELETE FROM response WHERE jira_issue_key IN (${ph})`, deletedKeys);
    }
    const matchingOwner = await query<{ id: number }>(
      `SELECT id FROM owner_task WHERE jira_issue_key IN (${ph})`,
      deletedKeys,
    );
    clearedOwner = matchingOwner.length;
    if (clearedOwner > 0) {
      await execute(`DELETE FROM owner_task WHERE jira_issue_key IN (${ph})`, deletedKeys);
    }
  }

  // Also clear any orphaned response/owner_task rows pointing at already-deleted PROC keys.
  const liveKeySet = new Set(allIssues.map((i) => i.key));
  const orphanRespIds = respRows
    .filter((r) => !liveKeySet.has(r.jira_issue_key))
    .map((r) => r.id);
  if (orphanRespIds.length > 0) {
    const ph = orphanRespIds.map(() => '?').join(',');
    await execute(`DELETE FROM response WHERE id IN (${ph})`, orphanRespIds);
    clearedResp += orphanRespIds.length;
  }
  const orphanOwnerIds = ownerTaskRows
    .filter((r) => !liveKeySet.has(r.jira_issue_key))
    .map((r) => r.id);
  if (orphanOwnerIds.length > 0) {
    const ph = orphanOwnerIds.map(() => '?').join(',');
    await execute(`DELETE FROM owner_task WHERE id IN (${ph})`, orphanOwnerIds);
    clearedOwner += orphanOwnerIds.length;
  }

  await execute(
    `DELETE FROM impact_item
     WHERE kind = 'jira'
       AND (
         title LIKE '[Shortage]%'
         OR title LIKE '[Owner Review]%'
         OR title LIKE '[Reversal]%'
         OR ref_id LIKE ?
       )`,
    [`${projectKey}-%`],
  );

  return {
    dryRun: false,
    projectKey,
    totalProjectIssues: allIssues.length,
    preservedOtherProcIssues,
    matchedCount: matchedIssues.length,
    breakdown,
    matchedIssues: batch,
    sqlRowsMatched,
    deletedJiraIssues,
    jiraDeleteErrors,
    remainingToDelete: Math.max(0, matchedIssues.length - batch.length),
    clearedSqlRows: {
      response: clearedResp,
      ownerTask: clearedOwner,
      selfImpact: sqlRowsMatched.selfImpact,
    },
  };
}
