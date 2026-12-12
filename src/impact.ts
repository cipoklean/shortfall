import api, { route } from '@forge/api';
import { query, execute } from './storage/schema';
import { getSettings } from './settings';
import { probeGraph } from './graph';
import { baseIngredientName, normalizeDrugName, stripSalts } from './match';

export interface ImpactResult {
  pages: number;
  jiraItems: number;
  reducedMode: boolean;
  missing: string[];
}

interface ShortageRow {
  shortage_key: string;
  generic_name: string;
  openfda_json: string;
}

interface DiscoveredItem {
  kind: 'page' | 'jira';
  refId: string;
  title: string;
  url: string;
  ownerAccountId?: string;
  ownerName?: string;
  spaceKey?: string;
  foundVia: string;
}

interface PendingImpactRow {
  shortageKey: string;
  kind: 'page' | 'jira';
  refId: string;
  title: string;
  url: string;
  ownerAccountId: string | null;
  ownerName: string | null;
  foundVia: string;
  spaceKey: string | null;
}

const MAX_TERMS_PER_QUERY = 6;
const MAX_TERM_LENGTH = 60;
const INSERT_CHUNK = 40;

/** Normalize Confluence webui links so relative paths always include the /wiki prefix. */
export function normalizeConfluenceUrl(webui?: string | null): string {
  if (!webui) return '';
  if (webui.startsWith('/') && !webui.startsWith('/wiki/')) {
    return `/wiki${webui}`;
  }
  return webui;
}

/**
 * Compute concise, deduplicated search terms for a shortage:
 * baseIngredientName(generic_name) + openfda.brand_name + stripped openfda.substance_name.
 * Keeps concise terms of length >= 3, capped at 6 terms per query.
 */
export function searchTermsFor(shortage: ShortageRow): string[] {
  const byNorm = new Map<string, string>();
  const addTerm = (raw: string | undefined) => {
    if (!raw) return;
    const cleaned = raw.replace(/"/g, '').replace(/\s+/g, ' ').trim();
    const norm = normalizeDrugName(cleaned);
    if (norm.length < 3 || cleaned.length > MAX_TERM_LENGTH) return;
    if (!byNorm.has(norm)) {
      byNorm.set(norm, cleaned);
    }
  };

  if (shortage.generic_name) {
    addTerm(baseIngredientName(shortage.generic_name));
  }

  try {
    const openfda = JSON.parse(shortage.openfda_json ?? '{}') as {
      brand_name?: string[];
      substance_name?: string[];
    };
    for (const brand of openfda.brand_name ?? []) {
      addTerm(brand);
    }
    for (const sub of openfda.substance_name ?? []) {
      addTerm(stripSalts(normalizeDrugName(sub)));
    }
  } catch {
    /* keep generic_name base ingredient only */
  }

  if (byNorm.size === 0 && shortage.generic_name) {
    addTerm(stripSalts(normalizeDrugName(shortage.generic_name)));
  }

  return [...byNorm.values()].slice(0, MAX_TERMS_PER_QUERY);
}

interface DirectPageRecord {
  id: string;
  title: string;
  spaceKey: string;
  url: string;
  plainText: string;
  ownerAccountId?: string;
  ownerName?: string;
}

function stripStorageHtml(xml: string): string {
  return xml
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function textMatchesAnyTerm(plainText: string, terms: string[]): boolean {
  if (!plainText || !terms.length) return false;
  for (const term of terms) {
    const clean = term.trim();
    if (clean.length < 3) continue;
    const re = new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(clean)}(?:$|[^a-z0-9])`, 'i');
    if (re.test(plainText)) return true;
  }
  return false;
}

/**
 * Directly read pages (with storage bodies) in selected clinical spaces via
 * Confluence v2 Pages API. Eliminates CQL search indexing lag completely so
 * freshly created pages are mapped immediately on Load / Sync.
 */
async function loadClinicalSpacePagesDirectly(spaceKeys: string[]): Promise<{
  pages: DirectPageRecord[];
  livePageIdsBySpace: Map<string, Set<string>>;
  completeSpaces: Set<string>;
  error?: string;
}> {
  const pages: DirectPageRecord[] = [];
  const livePageIdsBySpace = new Map<string, Set<string>>();
  const completeSpaces = new Set<string>();
  const userCache = new Map<string, { name: string; accountId: string } | null>();

  const lookupHuman = async (accountId?: string): Promise<{ name: string; accountId: string } | null> => {
    if (!accountId) return null;
    if (userCache.has(accountId)) return userCache.get(accountId) ?? null;
    try {
      const res = await api
        .asApp()
        .requestConfluence(route`/wiki/rest/api/user?accountId=${accountId}`, {
          headers: { Accept: 'application/json' },
        });
      if (res.ok) {
        const u = (await res.json()) as {
          displayName?: string;
          publicName?: string;
          accountType?: string;
        };
        const name = (u.displayName ?? u.publicName ?? '').trim();
        if (!isAppAccount(u.accountType, name)) {
          const hit = { name, accountId };
          userCache.set(accountId, hit);
          return hit;
        }
      }
    } catch {
      // Ignore user lookup failure.
    }
    userCache.set(accountId, null);
    return null;
  };

  for (const rawKey of spaceKeys) {
    const spaceKey = rawKey.trim();
    if (!spaceKey) continue;
    const liveIds = new Set<string>();
    let scanComplete = false;
    try {
      const spRes = await api
        .asApp()
        .requestConfluence(route`/wiki/api/v2/spaces?keys=${spaceKey}`, {
          headers: { Accept: 'application/json' },
        });
      if (!spRes.ok) continue;
      const spBody = (await spRes.json()) as {
        results?: { id?: string; key?: string; homepageId?: string }[];
      };
      const space = spBody.results?.find((sp) => sp.key === spaceKey) ?? spBody.results?.[0];
      if (!space?.id) continue;

      let cursor: string | undefined;
      let pageBatches = 0;
      let scannedItems = 0;
      let failed = false;
      let hasNext = false;

      do {
        pageBatches++;
        const requestInit = { headers: { Accept: 'application/json' } };
        const pgRes = cursor
          ? await api
              .asApp()
              .requestConfluence(
                route`/wiki/api/v2/spaces/${space.id}/pages?limit=100&body-format=storage&cursor=${cursor}`,
                requestInit,
              )
          : await api
              .asApp()
              .requestConfluence(
                route`/wiki/api/v2/spaces/${space.id}/pages?limit=100&body-format=storage`,
                requestInit,
              );
        if (!pgRes.ok) {
          failed = true;
          break;
        }
        const pgBody = (await pgRes.json()) as {
          results?: {
            id?: string;
            title?: string;
            status?: string;
            ownerId?: string;
            authorId?: string;
            version?: { authorId?: string };
            _links?: { webui?: string };
            body?: { storage?: { value?: string } };
          }[];
          _links?: { next?: string };
        };

        const batch = pgBody.results ?? [];
        scannedItems += batch.length;
        for (const pg of batch) {
          if (!pg.id || (pg.status && pg.status !== 'current')) continue;
          const pageId = String(pg.id);
          liveIds.add(pageId);
          // Skip the space homepage itself (e.g. "Sample Hospital Home").
          if (space.homepageId && pageId === String(space.homepageId)) continue;

          const candidates = [pg.ownerId, pg.authorId, pg.version?.authorId].filter(Boolean) as string[];
          let human: { name: string; accountId: string } | null = null;
          for (const cid of [...new Set(candidates)]) {
            human = await lookupHuman(cid);
            if (human) break;
          }

          const storageXml = pg.body?.storage?.value ?? '';
          const plainText = `${pg.title ?? ''} ${stripStorageHtml(storageXml)}`.trim();
          pages.push({
            id: pageId,
            title: pg.title ?? `Page ${pageId}`,
            spaceKey,
            url: normalizeConfluenceUrl(pg._links?.webui ?? `/wiki/pages/viewpage.action?pageId=${pageId}`),
            plainText,
            ownerAccountId: human?.accountId,
            ownerName: human?.name,
          });
        }

        const next = pgBody._links?.next ?? '';
        hasNext = Boolean(next);
        cursor = undefined;
        if (hasNext) {
          const queryPart = next.includes('?') ? next.slice(next.indexOf('?') + 1) : next;
          cursor = new URLSearchParams(queryPart).get('cursor') ?? undefined;
          if (!cursor) {
            failed = true;
            break;
          }
        }
      } while (hasNext && pageBatches < 50 && scannedItems < 5000);

      scanComplete = !failed && !hasNext && pageBatches <= 50 && scannedItems <= 5000;
    } catch {
      // Fall back cleanly to CQL for this space if v2 scan fails.
    }
    livePageIdsBySpace.set(spaceKey, liveIds);
    if (scanComplete) completeSpaces.add(spaceKey);
  }

  return { pages, livePageIdsBySpace, completeSpaces };
}

function isAppAccount(accountType?: string, displayName?: string): boolean {
  if (accountType === 'app') return true;
  const n = (displayName ?? '').trim().toLowerCase();
  return !n || n === 'shortfall';
}

async function searchConfluence(
  terms: string[],
  spaceKeys: string[],
): Promise<{ items: DiscoveredItem[]; error?: string }> {
  if (!terms.length) return { items: [] };
  const safeSpaces = spaceKeys.map((s) => s.replace(/"/g, '').trim()).filter(Boolean);
  const spaceFilter = safeSpaces.length
    ? ` AND space IN (${safeSpaces.map((s) => `"${s}"`).join(',')})`
    : '';
  const textQuery = terms.map((t) => `text ~ "${t.replace(/"/g, '')}"`).join(' OR ');
  const cql = `type = page AND (${textQuery})${spaceFilter}`;
  try {
    const res = await api.asApp().requestConfluence(
      route`/wiki/rest/api/content/search?cql=${cql}&limit=50&expand=version.by,space`,
      { headers: { Accept: 'application/json' } },
    );
    if (!res.ok) return { items: [], error: `CQL ${res.status}` };
    const body = (await res.json()) as {
      results?: {
        id: string;
        title: string;
        _links?: { webui?: string };
        version?: { by?: { displayName?: string; accountId?: string; accountType?: string } };
        space?: { key?: string };
      }[];
    };
    return {
      items: (body.results ?? []).map((p) => {
        const by = p.version?.by;
        const humanOwner = !isAppAccount(by?.accountType, by?.displayName);
        return {
          kind: 'page',
          refId: p.id,
          title: p.title,
          url: normalizeConfluenceUrl(p._links?.webui),
          // Never store the app's own bot account as a page owner.
          ownerAccountId: humanOwner ? by?.accountId : undefined,
          ownerName: humanOwner ? by?.displayName : undefined,
          spaceKey: p.space?.key,
          foundVia: 'confluence-search',
        };
      }),
    };
  } catch (e) {
    return { items: [], error: `CQL error: ${String(e).slice(0, 120)}` };
  }
}

function isShortfallGeneratedSummary(summary?: string | null): boolean {
  const s = (summary ?? '').trim();
  return (
    s.startsWith('[Shortage]') ||
    s.startsWith('[Owner Review]') ||
    s.startsWith('[Reversal]')
  );
}

async function searchJira(
  terms: string[],
  excludeProjectKey?: string,
  excludeKeys: Set<string> = new Set(),
): Promise<{ items: DiscoveredItem[]; error?: string }> {
  if (!terms.length) return { items: [] };
  const textQuery = terms.map((t) => `text ~ "${t.replace(/"/g, '')}"`).join(' OR ');
  const safeProject = excludeProjectKey?.replace(/"/g, '').trim();
  const projectFilter = safeProject ? ` AND project != "${safeProject}"` : '';
  const jql = `(${textQuery}) AND statusCategory != Done${projectFilter} ORDER BY updated DESC`;
  try {
    const res = await api.asApp().requestJira(
      route`/rest/api/3/search/jql?jql=${jql}&maxResults=50&fields=summary,assignee,status,created,project`,
      { headers: { Accept: 'application/json' } },
    );
    if (!res.ok) return { items: [], error: `JQL ${res.status}` };
    const body = (await res.json()) as {
      issues?: {
        id: string;
        key: string;
        fields: {
          summary?: string;
          assignee?: { accountId?: string; displayName?: string };
          status?: { name?: string };
          project?: { key?: string };
        };
      }[];
    };
    return {
      items: (body.issues ?? [])
        .filter((i) => !excludeKeys.has(i.key) && !isShortfallGeneratedSummary(i.fields.summary))
        .map((i) => ({
          kind: 'jira',
          refId: i.key,
          title: i.fields.summary ?? i.key,
          url: `/browse/${i.key}`,
          ownerAccountId: i.fields.assignee?.accountId,
          ownerName: i.fields.assignee?.displayName,
          spaceKey: i.fields.project?.key ?? i.key.split('-')[0],
          foundVia: 'jira-search',
        })),
    };
  } catch (e) {
    return { items: [], error: `JQL error: ${String(e).slice(0, 120)}` };
  }
}

async function fetchMatchedShortages(): Promise<ShortageRow[]> {
  return query<ShortageRow>(
    `SELECT DISTINCT s.shortage_key, s.generic_name, s.openfda_json
     FROM shortage s
     JOIN \`match\` m ON m.shortage_key = s.shortage_key AND m.superseded = 0`,
  );
}

async function insertImpactBatch(rows: PendingImpactRow[]): Promise<void> {
  for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
    const chunk = rows.slice(i, i + INSERT_CHUNK);
    const placeholders = chunk
      .map(() => '(?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, 1, NOW())')
      .join(', ');
    const params: unknown[] = [];
    for (const r of chunk) {
      params.push(
        r.shortageKey,
        r.kind,
        r.refId,
        r.title.slice(0, 1024),
        r.url.slice(0, 1024),
        r.ownerAccountId,
        r.ownerName,
        r.foundVia,
        r.spaceKey,
      );
    }
    await execute(
      `INSERT INTO impact_item (shortage_key, kind, ref_id, title, url, owner_account_id, owner_name, team_name, found_via, space_key, hop, created_at)
       VALUES ${placeholders}`,
      params,
    );
  }
}

/**
 * Map the impact of each matched shortage: Confluence pages and open Jira
 * work naming the drug. Searches are deduplicated by unique normalized
 * ingredient / search-term group so hundreds of matched NDC presentations
 * collapse to a handful of CQL/JQL calls.
 */
export async function runImpactMapping(
  shortageKeys: Set<string>,
  progress: { impactDone: number; impactTotal: number },
): Promise<ImpactResult> {
  const settings = await getSettings();
  const graph = await probeGraph();
  const missing: string[] = [...graph.missingScopes];
  if (!graph.available && graph.note) missing.push(graph.note);
  if (settings.clinicalSpaceKeys.length === 0) {
    missing.push('No clinical Confluence spaces selected in settings');
  }

  progress.impactTotal = shortageKeys.size;
  let pages = 0;
  let jiraItems = 0;

  if (shortageKeys.size === 0) {
    return {
      pages: 0,
      jiraItems: 0,
      reducedMode: missing.length > 0,
      missing: [...new Set(missing)].slice(0, 20),
    };
  }

  // Load active impact rows, response keys, and matched shortages in 3 parallel queries.
  const [active, responseKeyRows, shortages] = await Promise.all([
    query<{
      id: number;
      shortage_key: string;
      kind: string;
      ref_id: string;
      title: string | null;
      space_key: string | null;
      owner_name: string | null;
      hop: number;
    }>(`SELECT id, shortage_key, kind, ref_id, title, space_key, owner_name, COALESCE(hop, 1) AS hop FROM impact_item`),
    query<{ jira_issue_key: string }>(
      `SELECT jira_issue_key FROM response WHERE jira_issue_key IS NOT NULL`,
    ),
    fetchMatchedShortages(),
  ]);

  const responseKeys = new Set(responseKeyRows.map((r) => r.jira_issue_key));
  const clinicalSet = new Set(settings.clinicalSpaceKeys);

  // Only run cleanup DELETEs when stale/self-referential rows actually exist (0 SQL on clean runs).
  const hasSelfJira = active.some(
    (r) =>
      r.kind === 'jira' &&
      (isShortfallGeneratedSummary(r.title) ||
        responseKeys.has(r.ref_id) ||
        (settings.responseProjectKey ? r.ref_id.startsWith(`${settings.responseProjectKey}-`) : false)),
  );
  if (hasSelfJira) {
    await execute(
      `DELETE FROM impact_item
       WHERE kind = 'jira'
         AND (
           title LIKE '[Shortage]%'
           OR title LIKE '[Owner Review]%'
           OR title LIKE '[Reversal]%'
           OR ref_id IN (SELECT jira_issue_key FROM response WHERE jira_issue_key IS NOT NULL)
           ${settings.responseProjectKey ? 'OR ref_id LIKE ?' : ''}
         )`,
      settings.responseProjectKey ? [`${settings.responseProjectKey}-%`] : [],
    );
  }
  const hasOutOfScopeSpace =
    clinicalSet.size > 0 &&
    active.some((r) => r.kind === 'page' && r.space_key && !clinicalSet.has(r.space_key));
  if (hasOutOfScopeSpace) {
    const ph = settings.clinicalSpaceKeys.map(() => '?').join(',');
    await execute(
      `DELETE FROM impact_item
       WHERE kind = 'page'
         AND space_key IS NOT NULL
         AND space_key != ''
         AND space_key NOT IN (${ph})`,
      settings.clinicalSpaceKeys,
    );
  }

  // Clear any legacy app-bot owner string ('shortfall') so app accounts are treated as no owner.
  const hasBotOwner = active.some((r) => (r.owner_name ?? '').trim().toLowerCase() === 'shortfall');
  if (hasBotOwner) {
    await execute(
      `UPDATE impact_item SET owner_name = NULL, owner_account_id = NULL WHERE LOWER(owner_name) = 'shortfall'`,
    );
  }

  // Direct Confluence v2 page-body scan for configured clinical spaces (zero CQL indexing lag).
  const directScan =
    settings.clinicalSpaceKeys.length > 0
      ? await loadClinicalSpacePagesDirectly(settings.clinicalSpaceKeys)
      : {
        pages: [],
        livePageIdsBySpace: new Map<string, Set<string>>(),
        completeSpaces: new Set<string>(),
      };

  // Prune any impact_item rows referencing deleted Confluence page IDs in scanned spaces.
  const staleDeletedPageIds = new Set<string>();
  for (const r of active) {
    if (r.kind !== 'page' || !r.space_key) continue;
    const liveIds = directScan.livePageIdsBySpace.get(r.space_key);
    if (directScan.completeSpaces.has(r.space_key) && liveIds && !liveIds.has(r.ref_id)) {
      staleDeletedPageIds.add(r.ref_id);
    }
  }
  if (staleDeletedPageIds.size > 0) {
    const ids = [...staleDeletedPageIds];
    const ph = ids.map(() => '?').join(',');
    await execute(`DELETE FROM impact_item WHERE kind = 'page' AND ref_id IN (${ph})`, ids);
  }

  const seen = new Set(
    active
      .filter((r) => !(r.kind === 'page' && staleDeletedPageIds.has(r.ref_id)))
      .map((r) => `${r.shortage_key}|${r.kind}|${r.ref_id}`),
  );
  const existingOwnerByRef = new Map<string, string>();
  for (const r of active) {
    if (r.kind === 'page' && staleDeletedPageIds.has(r.ref_id)) continue;
    if (r.owner_name && r.owner_name.trim().toLowerCase() !== 'shortfall') {
      existingOwnerByRef.set(`${r.kind}|${r.ref_id}`, r.owner_name);
    }
  }

  // Deduplicate searches by normalized search-term signature.
  const groups = new Map<string, { terms: string[]; shortageKeys: string[] }>();
  for (const shortage of shortages) {
    const terms = searchTermsFor(shortage);
    if (!terms.length) {
      progress.impactDone++;
      continue;
    }
    const sig = terms.map((t) => normalizeDrugName(t)).sort().join('|');
    const existing = groups.get(sig);
    if (existing) {
      existing.shortageKeys.push(shortage.shortage_key);
    } else {
      groups.set(sig, { terms, shortageKeys: [shortage.shortage_key] });
    }
  }

  const pendingInserts: PendingImpactRow[] = [];
  const ownerUpdates = new Map<string, { kind: string; refId: string; ownerAccountId: string | null; ownerName: string }>();
  const currentDirectPairs = new Set<string>();
  const currentHop1SpacePairs = new Set<string>();
  const directScanComplete =
    settings.clinicalSpaceKeys.length > 0 &&
    settings.clinicalSpaceKeys.every((key) => directScan.completeSpaces.has(key));

  for (const group of groups.values()) {
    const directHits: DiscoveredItem[] = directScan.pages
      .filter((p) => textMatchesAnyTerm(p.plainText, group.terms))
      .map((p) => ({
        kind: 'page',
        refId: p.id,
        title: p.title,
        url: p.url,
        ownerAccountId: p.ownerAccountId,
        ownerName: p.ownerName,
        spaceKey: p.spaceKey,
        foundVia: 'confluence-page-scan',
      }));

    // Never run a site-wide Confluence search. Complete v2 scans need no CQL;
    // incomplete scans are supplemented by CQL scoped to the configured spaces.
    const confluencePromise: Promise<{ items: DiscoveredItem[]; error?: string }> =
      settings.clinicalSpaceKeys.length === 0
        ? Promise.resolve({ items: [] })
        : directScanComplete
          ? Promise.resolve({ items: directHits })
          : searchConfluence(group.terms, settings.clinicalSpaceKeys).then((cql) => ({
              items: [...directHits, ...cql.items],
              error: cql.error,
            }));
    const [conf, jira] = await Promise.all([
      confluencePromise,
      searchJira(group.terms, settings.responseProjectKey, responseKeys),
    ]);
    if (conf.error) missing.push(`confluence: ${conf.error}`);
    if (jira.error) missing.push(`jira: ${jira.error}`);

    const discovered = [...conf.items, ...jira.items];
    for (const item of discovered) {
      const refKey = `${item.kind}|${item.refId}`;
      if (item.ownerName && !existingOwnerByRef.has(refKey) && !ownerUpdates.has(refKey)) {
        ownerUpdates.set(refKey, {
          kind: item.kind,
          refId: item.refId,
          ownerAccountId: item.ownerAccountId ?? null,
          ownerName: item.ownerName,
        });
      }
    }
    for (const key of group.shortageKeys) {
      for (const hit of directHits) {
        if (hit.spaceKey && directScan.completeSpaces.has(hit.spaceKey)) {
          currentDirectPairs.add(`${key}|${hit.refId}`);
          currentHop1SpacePairs.add(`${key}|${hit.spaceKey}`);
        }
      }
      for (const item of discovered) {
        const dedupeKey = `${key}|${item.kind}|${item.refId}`;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
        pendingInserts.push({
          shortageKey: key,
          kind: item.kind,
          refId: item.refId,
          title: item.title,
          url: item.url,
          ownerAccountId: item.ownerAccountId ?? null,
          ownerName: item.ownerName ?? null,
          foundVia: item.foundVia,
          spaceKey: item.spaceKey ?? null,
        });
        if (item.kind === 'page') pages++;
        else jiraItems++;
      }
    }
    progress.impactDone += group.shortageKeys.length;
  }

  if (pendingInserts.length) {
    await insertImpactBatch(pendingInserts);
  }
  for (const upd of ownerUpdates.values()) {
    await execute(
      `UPDATE impact_item
       SET owner_account_id = ?, owner_name = ?
       WHERE kind = ? AND ref_id = ? AND (owner_name IS NULL OR owner_name = '' OR LOWER(owner_name) = 'shortfall')`,
      [upd.ownerAccountId, upd.ownerName, upd.kind, upd.refId],
    );
  }

  // Only prune mentions from spaces whose v2 scan completed cleanly. This
  // protects rows in spaces hit by API errors or pagination caps.
  const staleImpactIds: number[] = [];
  for (const row of active) {
    if (row.kind !== 'page' || !row.space_key || !directScan.completeSpaces.has(row.space_key)) {
      continue;
    }
    if (Number(row.hop ?? 1) === 1) {
      if (!currentDirectPairs.has(`${row.shortage_key}|${row.ref_id}`)) {
        staleImpactIds.push(row.id);
      }
    } else if (Number(row.hop) === 2) {
      if (!currentHop1SpacePairs.has(`${row.shortage_key}|${row.space_key}`)) {
        staleImpactIds.push(row.id);
      }
    }
  }
  for (let i = 0; i < staleImpactIds.length; i += 100) {
    const chunk = staleImpactIds.slice(i, i + 100);
    const ph = chunk.map(() => '?').join(',');
    await execute(`DELETE FROM impact_item WHERE id IN (${ph})`, chunk);
  }

  return {
    pages,
    jiraItems,
    reducedMode: missing.length > 0,
    missing: [...new Set(missing)].slice(0, 20),
  };
}
