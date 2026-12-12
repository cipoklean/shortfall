import api, { assumeTrustedRoute, route } from '@forge/api';

const BATCH_SIZE = 50;

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function itemRef(item: { ref_id?: string; refId?: string }): string {
  return String(item.ref_id ?? item.refId ?? '');
}

async function visibleConfluencePageIds(ids: string[]): Promise<Set<string>> {
  const visible = new Set<string>();
  for (const batch of chunks([...new Set(ids.filter(Boolean))], BATCH_SIZE)) {
    try {
      const safeIds = batch.map((id) => String(id).trim()).filter((id) => /^\d+$/.test(id));
      if (!safeIds.length) continue;
      const res = await api.asUser().requestConfluence(
        assumeTrustedRoute(`/wiki/api/v2/pages?id=${safeIds.join(',')}&limit=50`),
        { headers: { Accept: 'application/json' } },
      );
      if (!res.ok) continue; // fail closed for this batch
      const body = (await res.json()) as { results?: { id?: string | number }[] };
      for (const page of body.results ?? []) {
        if (page.id !== undefined) visible.add(String(page.id));
      }
    } catch {
      // fail closed for this batch
    }
  }
  return visible;
}

async function visibleJiraKeys(keys: string[]): Promise<Set<string>> {
  const visible = new Set<string>();
  for (const batch of chunks([...new Set(keys.filter(Boolean))], BATCH_SIZE)) {
    try {
      const keyList = batch.map((k) => `"${k.replace(/"/g, '')}"`).join(',');
      const jql = `key IN (${keyList})`;
      const res = await api.asUser().requestJira(
        route`/rest/api/3/search/jql?jql=${jql}&fields=key&maxResults=50`,
        { headers: { Accept: 'application/json' } },
      );
      if (!res.ok) continue; // fail closed for this batch
      const body = (await res.json()) as { issues?: { key?: string }[] };
      for (const issue of body.issues ?? []) {
        if (issue.key) visible.add(issue.key);
      }
    } catch {
      // fail closed for this batch
    }
  }
  return visible;
}

/**
 * Filter impact rows to content the calling viewer may actually see. Restricted
 * or indeterminate Confluence pages/Jira issues are removed rather than leaking
 * titles, summaries, owners, or URLs.
 */
export async function filterVisibleImpactItems<
  T extends { kind: string; ref_id?: string; refId?: string },
>(items: T[]): Promise<T[]> {
  const pageIds = items.filter((i) => i.kind === 'page').map(itemRef);
  const jiraKeys = items.filter((i) => i.kind === 'jira').map(itemRef);
  const [visiblePages, visibleJira] = await Promise.all([
    visibleConfluencePageIds(pageIds),
    visibleJiraKeys(jiraKeys),
  ]);
  return items.filter((item) => {
    if (item.kind === 'page') return visiblePages.has(itemRef(item));
    if (item.kind === 'jira') return visibleJira.has(itemRef(item));
    return true;
  });
}

/** True only when the viewer can affirmatively read this Confluence page. */
export async function canViewConfluencePage(pageId: string): Promise<boolean> {
  const id = String(pageId ?? '').trim();
  if (!id) return false;
  try {
    const res = await api.asUser().requestConfluence(route`/wiki/api/v2/pages/${id}`, {
      headers: { Accept: 'application/json' },
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** Filter temporary changes whose bound target Confluence page the viewer cannot read. */
export async function filterVisibleTemporaryChanges<
  T extends { target_page_id?: string | null; targetPageId?: string | null },
>(changes: T[]): Promise<T[]> {
  const carriers = changes.map((change) => {
    const target = String(change.target_page_id ?? change.targetPageId ?? '').trim();
    return {
      kind: target ? 'page' : 'temporary-change',
      ref_id: target,
      change,
    };
  });
  const visible = await filterVisibleImpactItems(carriers);
  return visible.map((row) => row.change);
}
