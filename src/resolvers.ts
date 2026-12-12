import Resolver from '@forge/resolver';
import api, { route } from '@forge/api';
import { kvs } from '@forge/kvs';
import {
  runMigrations,
  query,
  execute,
  resetSqlStatementCount,
  getSqlStatementCount,
} from './storage/schema';
import { getSettings, saveSettings, sanitizeSettingsForClient, AppSettings } from './settings';
import { enqueueSync } from './sync';
import { probeGraph, pageOwners, pageCreator, pageContributors, userTeams, linkedPages } from './graph';
import { FormularyItem, OPENFDA_DISCLAIMER } from './types';
import {
  normalizeDrugName,
  stripSalts,
  normalizeNdc,
  fdaSourceUrl,
  baseIngredientName,
  ingredientSignature,
} from './match';
import {
  createResponseForShortage,
  createOwnerTasksForResponse,
  syncOwnerTasksForOpenResponses,
  recordTemporaryChange,
  markTemporaryChangeReversed,
  openReversalTasksForResolvedResponses,
} from './respond';
import { RxNavClient } from './rxnav';
import { loadSampleHospital, removeSampleHospital, getSampleState } from './sample';
import { filterVisibleImpactItems, filterVisibleTemporaryChanges, canViewConfluencePage } from './permissions';

const resolver = new Resolver();

interface ReqContext {
  accountId?: string;
  cloudId?: string;
  installContext?: string;
  siteUrl?: string;
  issueKey?: string;
  extension?: {
    content?: { id?: string };
    issue?: { key?: string };
  };
}

/** Capture the calling user's identity, cloudId, and siteUrl in KVS. */
async function captureContext(ctx?: ReqContext): Promise<{ cloudId?: string; siteUrl?: string }> {
  const accountId = ctx?.accountId;
  if (accountId) await kvs.set('graphUserId', accountId);
  const cloudId =
    ctx?.cloudId ?? String(ctx?.installContext ?? '').match(/[0-9a-f-]{36}/i)?.[0];
  if (cloudId) await kvs.set('cloudId', cloudId);
  const siteUrl = ctx?.siteUrl ? String(ctx.siteUrl).replace(/\/+$/, '') : undefined;
  if (siteUrl) await kvs.set('siteUrl', siteUrl);
  return { cloudId, siteUrl };
}

/** Extract siteUrl from resolver context (falling back to stored KVS value). */
async function getSiteUrl(ctx?: ReqContext): Promise<string> {
  const { siteUrl } = await captureContext(ctx);
  if (siteUrl) return siteUrl;
  const stored = (await kvs.get('siteUrl')) as string | undefined;
  return stored ? stored.replace(/\/+$/, '') : '';
}

/** Verify the calling user has Jira ADMINISTER permission before changing settings. Fail closed. */
export async function assertAdmin(): Promise<void> {
  try {
    const res = await api
      .asUser()
      .requestJira(route`/rest/api/3/mypermissions?permissions=ADMINISTER`, {
        headers: { Accept: 'application/json' },
      });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = (await res.json()) as {
      permissions?: { ADMINISTER?: { havePermission?: boolean } };
    };
    if (body?.permissions?.ADMINISTER?.havePermission === true) return;
  } catch {
    // Fall through to the explicit deny below.
  }
  throw new Error('Admin permission is required to modify Shortfall settings.');
}

/** Require affirmative Jira edit/create (or admin) permission before workflow writes. */
async function assertWorkflowEditPermission(): Promise<void> {
  const settings = await getSettings();
  const projectKey = settings.responseProjectKey?.replace(/"/g, '').trim();
  try {
    const res = await api.asUser().requestJira(
      projectKey
        ? route`/rest/api/3/mypermissions?permissions=EDIT_ISSUES,CREATE_ISSUES,ADMINISTER&projectKey=${projectKey}`
        : route`/rest/api/3/mypermissions?permissions=EDIT_ISSUES,CREATE_ISSUES,ADMINISTER`,
      { headers: { Accept: 'application/json' } },
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = (await res.json()) as {
      permissions?: {
        EDIT_ISSUES?: { havePermission?: boolean };
        CREATE_ISSUES?: { havePermission?: boolean };
        ADMINISTER?: { havePermission?: boolean };
      };
    };
    const perms = body?.permissions ?? {};
    if (
      perms.EDIT_ISSUES?.havePermission === true ||
      perms.CREATE_ISSUES?.havePermission === true ||
      perms.ADMINISTER?.havePermission === true
    ) {
      return;
    }
  } catch {
    // Fall through to the explicit deny below.
  }
  throw new Error('Jira edit or create permission is required to modify shortage response workflow data.');
}

function parseDateMs(raw: string | Date | null | undefined): number | null {
  if (!raw) return null;
  if (raw instanceof Date) {
    const t = raw.getTime();
    return Number.isFinite(t) ? t : null;
  }
  const s = String(raw).trim();
  if (!s) return null;
  const mdy = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (mdy) {
    const t = Date.UTC(Number(mdy[3]), Number(mdy[1]) - 1, Number(mdy[2]));
    return Number.isFinite(t) ? t : null;
  }
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(s)
    ? `${s.replace(' ', 'T')}Z`
    : s;
  const t = Date.parse(normalized);
  return Number.isFinite(t) ? t : null;
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function isPlaceholderJiraKey(key?: string | null): boolean {
  const k = (key ?? '').trim();
  return !k || k.startsWith('SAMPLE-') || k.startsWith('HIST-');
}

/** Shared KPI computation using 2-3 aggregate SQL queries instead of one per KPI. */
export async function computeDashboardMetrics(opts?: { filterForViewer?: boolean }) {
  const settings = await getSettings();
  const clinicalSpaces = settings.clinicalSpaceKeys.filter(Boolean);
  const respProj = settings.responseProjectKey?.trim() || '';

  // Exclude Shortfall's own generated Jira response/reversal tickets from impact KPIs.
  const impactWhereParts = [
    `(kind != 'jira' OR (title NOT LIKE '[Shortage]%' AND title NOT LIKE '[Owner Review]%' AND title NOT LIKE '[Reversal]%'))`,
  ];
  const impactParams: unknown[] = [];
  if (respProj) {
    impactWhereParts.push(`(kind != 'jira' OR ref_id NOT LIKE ?)`);
    impactParams.push(`${respProj}-%`);
  }
  if (clinicalSpaces.length > 0) {
    const ph = clinicalSpaces.map(() => '?').join(',');
    impactWhereParts.push(
      `(kind != 'page' OR space_key IS NULL OR space_key = '' OR space_key IN (${ph}))`,
    );
    impactParams.push(...clinicalSpaces);
  }
  const impactWhere = impactWhereParts.join(' AND ');

  // 1. Single aggregate query for ALL scalar KPIs.
  //    2nd-hop strictly excludes items already directly impacted (hop = 1) so
  //    total === direct + linked2ndHop with zero overlap discrepancy.
  const scalarSql = `SELECT
    (SELECT COUNT(DISTINCT s.shortage_key) FROM shortage s JOIN \`match\` m ON m.shortage_key = s.shortage_key AND m.superseded = 0 WHERE s.status = 'Current') AS activeMatched,
    (SELECT COUNT(DISTINCT s.shortage_key) FROM shortage s JOIN \`match\` m ON m.shortage_key = s.shortage_key AND m.superseded = 0 WHERE s.status = 'To Be Discontinued') AS discontinuedMatched,
    (SELECT COUNT(DISTINCT s.shortage_key) FROM shortage s JOIN \`match\` m ON m.shortage_key = s.shortage_key AND m.superseded = 0 WHERE s.status = 'Resolved') AS resolvedMatched,
    (SELECT COUNT(*) FROM formulary_item WHERE active = 1) AS formularyCount,
    (SELECT COUNT(DISTINCT r.jira_issue_key) FROM response r LEFT JOIN shortage s ON s.shortage_key = r.shortage_key WHERE COALESCE(r.state, 'open') = 'open' AND r.jira_issue_key IS NOT NULL AND r.jira_issue_key NOT LIKE 'SAMPLE-%' AND r.jira_issue_key NOT LIKE 'HIST-%' AND COALESCE(s.status, 'Current') != 'Resolved') AS openResponses,
    (SELECT COUNT(*) FROM temporary_change WHERE state IN ('open', 'reversal_open')) AS openTemporaryChanges,
    (SELECT COUNT(*) FROM temporary_change tc JOIN response r ON r.id = tc.response_id JOIN shortage s ON s.shortage_key = r.shortage_key WHERE s.status = 'Resolved' AND tc.state = 'open') AS reversalsDue,
    (SELECT COUNT(*) FROM temporary_change WHERE state = 'reversal_open') AS reversalsInProgress`;
  const scalarParams: unknown[] = [];

  // 2. Single impact-row scan. Viewer-visible rows are filtered in memory and
  // then power both impact KPIs and exposure grouping (no per-item SQL).
  const impactRowsSql = `
    SELECT kind, ref_id, space_key, COALESCE(hop, 1) AS hop
    FROM impact_item
    WHERE ${impactWhere}`;
  const impactRowsParams: unknown[] = [...impactParams];

  const [scalarRows, exposureRows] = await Promise.all([
    query<{
      activeMatched: number;
      discontinuedMatched: number;
      resolvedMatched: number;
      formularyCount: number;
      directImpactItems: number;
      linkedImpactItems: number;
      openResponses: number;
      openTemporaryChanges: number;
      reversalsDue: number;
      reversalsInProgress: number;
    }>(scalarSql, scalarParams),
    query<{ kind: string; ref_id: string; space_key: string | null; hop: number }>(
      impactRowsSql,
      impactRowsParams,
    ),
  ]);

  const s = scalarRows[0];
  const openResponses = Number(s?.openResponses ?? 0);
  const reversalsInProgress = Number(s?.reversalsInProgress ?? 0);

  // Measure median response latency from Shortfall's first sighting / match to
  // response creation (NOT from FDA's years-old initial posting date).
  let medianResponseHours: number | null = null;
  let reversalsInProgressKeys: string[] = [];
  if (openResponses > 0 || reversalsInProgress > 0) {
    const [timingRows, revKeyRows] = await Promise.all([
      openResponses > 0
        ? query<{ opened_at: string | Date | null; detected_at: string | Date | null }>(
            `SELECT r.opened_at,
                    COALESCE(MIN(m.created_at), s.first_seen) AS detected_at
             FROM response r
             JOIN shortage s ON s.shortage_key = r.shortage_key
             LEFT JOIN \`match\` m ON m.shortage_key = r.shortage_key
             WHERE r.opened_at IS NOT NULL
               AND COALESCE(r.state, 'open') = 'open'
               AND r.jira_issue_key NOT LIKE 'SAMPLE-%'
               AND r.jira_issue_key NOT LIKE 'HIST-%'
             GROUP BY r.id, r.opened_at, s.first_seen`,
          )
        : Promise.resolve([]),
      reversalsInProgress > 0
        ? query<{ reversal_issue_key: string }>(
            `SELECT reversal_issue_key
             FROM temporary_change
             WHERE state = 'reversal_open' AND reversal_issue_key IS NOT NULL`,
          )
        : Promise.resolve([]),
    ]);
    reversalsInProgressKeys = revKeyRows.map((r) => r.reversal_issue_key);
    const hours: number[] = [];
    for (const row of timingRows) {
      const opened = parseDateMs(row.opened_at);
      const detected = parseDateMs(row.detected_at);
      if (opened !== null && detected !== null) {
        const diff = (opened - detected) / 3_600_000;
        if (Number.isFinite(diff) && diff >= 0) hours.push(diff);
      }
    }
    hours.sort((a, b) => a - b);
    if (hours.length > 0) {
      const mid = Math.floor(hours.length / 2);
      const med = hours.length % 2 === 1 ? hours[mid] : (hours[mid - 1] + hours[mid]) / 2;
      medianResponseHours = Math.round(med * 10) / 10;
    }
  }

  const activeMatched = Number(s?.activeMatched ?? 0);
  const discontinuedMatched = Number(s?.discontinuedMatched ?? 0);
  const resolvedMatched = Number(s?.resolvedMatched ?? 0);
  const visibleImpactRows = opts?.filterForViewer === false
    ? exposureRows
    : await filterVisibleImpactItems(exposureRows);
  const directRefs = new Set<string>();
  const secondHopRefs = new Set<string>();
  const exposureCounts = new Map<string, { count: number; kind: 'space' | 'jira'; refs: Set<string> }>();
  for (const row of visibleImpactRows) {
    const ref = `${row.kind}:${row.ref_id}`;
    if (Number(row.hop ?? 1) === 2) secondHopRefs.add(ref);
    else directRefs.add(ref);

    if (row.kind === 'page' && row.space_key) {
      const entry = exposureCounts.get(row.space_key) ?? { count: 0, kind: 'space' as const, refs: new Set<string>() };
      entry.refs.add(row.ref_id);
      exposureCounts.set(row.space_key, entry);
    } else if (row.kind === 'jira') {
      const key = `Jira: ${row.ref_id.split('-')[0]}`;
      const entry = exposureCounts.get(key) ?? { count: 0, kind: 'jira' as const, refs: new Set<string>() };
      entry.refs.add(row.ref_id);
      exposureCounts.set(key, entry);
    }
  }
  for (const ref of directRefs) secondHopRefs.delete(ref);
  const directImpactItems = directRefs.size;
  const linkedImpactItems = secondHopRefs.size;
  const exposureBySpace = [...exposureCounts.entries()]
    .map(([spaceKey, entry]) => ({ spaceKey, count: entry.refs.size, kind: entry.kind }))
    .filter((row) => row.count > 0)
    .sort((a, b) => b.count - a.count);

  return {
    settings: sanitizeSettingsForClient(settings),
    activeMatched,
    discontinuedMatched,
    resolvedMatched,
    totalMatched: activeMatched + discontinuedMatched + resolvedMatched,
    formularyCount: Number(s?.formularyCount ?? 0),
    impactItems: directImpactItems + linkedImpactItems,
    directImpactItems,
    linkedImpactItems,
    openResponses,
    openTemporaryChanges: Number(s?.openTemporaryChanges ?? 0),
    reversalsDue: Number(s?.reversalsDue ?? 0),
    reversalsInProgress,
    reversalsInProgressKeys,
    exposureBySpace,
    medianResponseHours,
  };
}

/** Dashboard: last sync result, headline counts, exposure by space, syncLog & latest run in one round-trip. */
resolver.define('getDashboardData', async ({ context }: { context?: ReqContext }) => {
  resetSqlStatementCount();
  const siteUrl = await getSiteUrl(context);
  await runMigrations();

  const [lastSync, graph, metrics, syncLog] = await Promise.all([
    kvs.get('lastSync'),
    probeGraph(),
    computeDashboardMetrics(),
    query<{
      id: number;
      kind: string;
      state: string;
      progress: string | null;
      started_at: string;
      finished_at: string | null;
      result: string | null;
    }>(
      `SELECT id, kind, state, progress, started_at, finished_at, result
       FROM sync_run
       ORDER BY started_at DESC, id DESC
       LIMIT 10`,
    ),
  ]);

  const latest = syncLog[0];
  const latestSyncProgress = latest
    ? {
        state: latest.state,
        progress: safeJsonParse(latest.progress, null),
        startedAt: latest.started_at,
        result: latest.result,
      }
    : { state: 'none' };

  return {
    lastSync: lastSync ?? null,
    activeMatched: metrics.activeMatched,
    discontinuedMatched: metrics.discontinuedMatched,
    resolvedMatched: metrics.resolvedMatched,
    totalMatched: metrics.totalMatched,
    formularyCount: metrics.formularyCount,
    impactItems: metrics.impactItems,
    directImpactItems: metrics.directImpactItems,
    linkedImpactItems: metrics.linkedImpactItems,
    openResponses: metrics.openResponses,
    openTemporaryChanges: metrics.openTemporaryChanges,
    reversalsDue: metrics.reversalsDue,
    reversalsInProgress: metrics.reversalsInProgress,
    reversalsInProgressKeys: metrics.reversalsInProgressKeys,
    exposureBySpace: metrics.exposureBySpace,
    medianResponseHours: metrics.medianResponseHours,
    settings: sanitizeSettingsForClient(metrics.settings),
    setupComplete: metrics.settings.setupComplete,
    autoCreateResponses: metrics.settings.autoCreateResponses,
    syncLog,
    latestSyncProgress,
    sqlStatements: getSqlStatementCount(),
    reducedMode: [
      ...graph.missingScopes,
      ...(graph.note && !graph.available ? [graph.note] : []),
    ],
    siteUrl,
  };
});

/** Live Confluence spaces and Jira projects for the setup wizard. */
resolver.define('getSetupOptions', async ({ context }: { context?: ReqContext }) => {
  await captureContext(context);
  await runMigrations();

  const [settings, formularyRows, spaces, projects] = await Promise.all([
    getSettings(),
    query<{ n: number }>(`SELECT COUNT(*) AS n FROM formulary_item WHERE active = 1`),
    (async (): Promise<{ key: string; name: string; id: string }[]> => {
      try {
        const res = await api
          .asApp()
          .requestConfluence(route`/wiki/api/v2/spaces?limit=50`, {
            headers: { Accept: 'application/json' },
          });
        if (!res.ok) return [];
        const body = (await res.json()) as {
          results?: { id?: string; key?: string; name?: string }[];
        };
        return (body.results ?? [])
          .filter((s) => Boolean(s.key))
          .map((s) => ({
            id: String(s.id ?? ''),
            key: String(s.key ?? ''),
            name: String(s.name ?? s.key ?? ''),
          }));
      } catch {
        return [];
      }
    })(),
    (async (): Promise<{ key: string; name: string }[]> => {
      try {
        const res = await api
          .asApp()
          .requestJira(route`/rest/api/3/project/search?maxResults=50`, {
            headers: { Accept: 'application/json' },
          });
        if (!res.ok) return [];
        const body = (await res.json()) as {
          values?: { key?: string; name?: string }[];
        };
        return (body.values ?? [])
          .filter((p) => Boolean(p.key))
          .map((p) => ({
            key: String(p.key ?? ''),
            name: String(p.name ?? p.key ?? ''),
          }));
      } catch {
        return [];
      }
    })(),
  ]);

  return {
    spaces,
    projects,
    settings: sanitizeSettingsForClient(settings),
    formularyCount: Number(formularyRows[0]?.n ?? 0),
  };
});

/** Setup wizard state. */
resolver.define('getSetupState', async () => {
  await runMigrations();
  const settings = await getSettings();
  const formulary = await query<{ n: number }>(
    `SELECT COUNT(*) AS n FROM formulary_item WHERE active = 1`,
  );
  return { settings: sanitizeSettingsForClient(settings), formularyCount: Number(formulary[0]?.n ?? 0) };
});

resolver.define('saveSettings', async ({ payload }: { payload: Partial<AppSettings> & { clearOpenfdaApiKey?: boolean } }) => {
  await assertAdmin();
  return { settings: sanitizeSettingsForClient(await saveSettings(payload)) };
});

/** Import formulary rows (paste/CSV parsed client-side into FormularyItem[]). */
resolver.define('importFormulary', async ({ payload }: { payload: { items: FormularyItem[] } }) => {
  await assertAdmin();
  await runMigrations();

  const rxnav = new RxNavClient({
    cacheGet: (k) => kvs.get(k),
    cacheSet: (k, v) => kvs.set(k, v),
  });

  let count = 0;
  for (const item of payload.items ?? []) {
    const ingredientNames = (item.ingredientNames ?? [])
      .map((n) => stripSalts(normalizeDrugName(n)))
      .filter(Boolean);
    const packageNdcs = (item.packageNdcs ?? [])
      .map((n) => normalizeNdc(n))
      .filter((n): n is string => Boolean(n));
    const dosageForms = (item.dosageForms ?? [])
      .map((d) => normalizeDrugName(d))
      .filter(Boolean);

    const rxcuiSet = new Set<string>(
      (item.ingredientRxcuis ?? []).map((c) => String(c).trim()).filter(Boolean),
    );
    if (rxcuiSet.size === 0 && ingredientNames.length > 0) {
      for (const ing of ingredientNames.slice(0, 3)) {
        try {
          const rxcui = await rxnav.nameToRxcui(ing);
          if (rxcui) {
            const ingredients = await rxnav.ingredientsForRxcui(rxcui);
            if (ingredients.length > 0) {
              for (const ref of ingredients) rxcuiSet.add(ref.rxcui);
            } else {
              rxcuiSet.add(rxcui);
            }
          }
        } catch {
          // Best-effort RxNav enrichment; never fail formulary import.
        }
      }
    }

    await execute(
      `INSERT INTO formulary_item (id, display_name, ingredient_names, ingredient_rxcuis, package_ndcs, dosage_forms, active)
       VALUES (?, ?, ?, ?, ?, ?, 1)
       ON DUPLICATE KEY UPDATE
         display_name = VALUES(display_name),
         ingredient_names = VALUES(ingredient_names),
         ingredient_rxcuis = VALUES(ingredient_rxcuis),
         package_ndcs = VALUES(package_ndcs),
         dosage_forms = VALUES(dosage_forms),
         active = 1`,
      [
        item.id,
        item.displayName,
        JSON.stringify(ingredientNames),
        JSON.stringify([...rxcuiSet]),
        JSON.stringify(packageNdcs),
        JSON.stringify(dosageForms),
      ],
    );
    count++;
  }
  return { imported: count };
});

/** "Sync now" button. */
resolver.define('startSync', async ({ context }: { context?: ReqContext }) => {
  await assertWorkflowEditPermission();
  await captureContext(context);
  await runMigrations();
  return enqueueSync('manual');
});

/** Matched shortages for the dashboard (joined to formulary, ingredient-level response, and impact counts). */
resolver.define('getMatchedShortages', async () => {
  await runMigrations();
  const [rows, openRespRows] = await Promise.all([
    query<{
      shortage_key: string;
      generic_name: string;
      status: string;
      package_ndc: string;
      presentation: string;
      dosage_form: string;
      company_name: string;
      update_date: string;
      initial_posting_date: string;
      reason: string;
      display_name: string;
      impact_count: number | null;
      jira_issue_key: string | null;
      response_state: string | null;
    }>(
      `SELECT s.shortage_key,
              MAX(s.generic_name) AS generic_name,
              MAX(s.status) AS status,
              MAX(s.package_ndc) AS package_ndc,
              MAX(s.presentation) AS presentation,
              MAX(s.dosage_form) AS dosage_form,
              MAX(s.company_name) AS company_name,
              MAX(s.update_date) AS update_date,
              MAX(s.initial_posting_date) AS initial_posting_date,
              MIN(m.reason) AS reason,
              MIN(f.display_name) AS display_name,
              COALESCE(MAX(ic.impact_count), 0) AS impact_count,
              MAX(r.jira_issue_key) AS jira_issue_key,
              MAX(r.state) AS response_state
       FROM \`match\` m
       JOIN shortage s ON s.shortage_key = m.shortage_key
       JOIN formulary_item f ON f.id = m.formulary_item_id
       LEFT JOIN (
         SELECT shortage_key, COUNT(DISTINCT CONCAT(kind, ':', ref_id)) AS impact_count
         FROM impact_item
         WHERE kind != 'jira'
            OR (title NOT LIKE '[Shortage]%' AND title NOT LIKE '[Owner Review]%' AND title NOT LIKE '[Reversal]%')
         GROUP BY shortage_key
       ) ic ON ic.shortage_key = s.shortage_key
       LEFT JOIN (
         SELECT shortage_key, MAX(jira_issue_key) AS jira_issue_key, MAX(state) AS state
         FROM response
         WHERE COALESCE(state, 'open') = 'open'
           AND jira_issue_key NOT LIKE 'SAMPLE-%'
           AND jira_issue_key NOT LIKE 'HIST-%'
         GROUP BY shortage_key
       ) r ON r.shortage_key = s.shortage_key
       WHERE m.superseded = 0
       GROUP BY s.shortage_key
       ORDER BY CASE MAX(s.status) WHEN 'Current' THEN 0 WHEN 'To Be Discontinued' THEN 1 ELSE 2 END,
                MAX(s.update_date) DESC
       LIMIT 2000`,
    ),
    query<{ ingredient: string; jira_issue_key: string; state: string }>(
      `SELECT ingredient, jira_issue_key, state
       FROM response
       WHERE COALESCE(state, 'open') = 'open'
         AND jira_issue_key IS NOT NULL
         AND jira_issue_key NOT LIKE 'SAMPLE-%'
         AND jira_issue_key NOT LIKE 'HIST-%'`,
    ),
  ]);

  // Responses are 1 per exact ingredient signature — attach to every presentation row of that ingredient.
  const openRespBySig = new Map<string, { key: string; state: string }>();
  for (const r of openRespRows) {
    const sig = ingredientSignature(r.ingredient);
    if (sig && !openRespBySig.has(sig)) {
      openRespBySig.set(sig, { key: r.jira_issue_key, state: r.state || 'open' });
    }
  }

  return rows.map((r) => {
    const sig = ingredientSignature(r.generic_name ?? '');
    const ingResp = r.status !== 'Resolved' && sig ? openRespBySig.get(sig) : undefined;
    return {
      shortageId: r.shortage_key,
      genericName: r.generic_name,
      ingredientGroup: baseIngredientName(r.generic_name ?? ''),
      presentation: r.presentation,
      packageNdc: r.package_ndc,
      dosageForm: r.dosage_form,
      company: r.company_name,
      status: r.status,
      updateDate: r.update_date,
      initialPostingDate: r.initial_posting_date,
      matchedTo: r.display_name,
      reason: r.reason,
      source: fdaSourceUrl(r.package_ndc),
      impactCount: Number(r.impact_count ?? 0),
      responseWorkItem: r.jira_issue_key ?? ingResp?.key ?? null,
      responseState: r.response_state ?? ingResp?.state ?? null,
    };
  });
});

/** Full shortage detail drawer: FDA facts, status history, matches, impact, response, temp changes, precedents. */
resolver.define(
  'getShortageDetail',
  async ({ payload }: { payload: { shortageKey?: string; shortageId?: string } }) => {
    await runMigrations();
    const key = payload?.shortageKey ?? payload?.shortageId;
    if (!key) return { found: false, disclaimer: OPENFDA_DISCLAIMER };

    const [shortageRows, matches, impact, responseRows] = await Promise.all([
      query<{
        shortage_key: string;
        generic_name: string;
        status: string;
        presentation: string;
        package_ndc: string;
        dosage_form: string;
        therapeutic_category: string;
        company_name: string;
        availability: string;
        update_type: string;
        update_date: string;
        initial_posting_date: string;
        contact_info: string | null;
        related_info: string;
        discontinued_date: string;
        status_history: string | null;
      }>(
        `SELECT shortage_key, generic_name, status, presentation, package_ndc, dosage_form,
                therapeutic_category, company_name, availability, update_type, update_date,
                initial_posting_date, contact_info, related_info, discontinued_date, status_history
         FROM shortage
         WHERE shortage_key = ?
         LIMIT 1`,
        [key],
      ),
      query<{
        id: number;
        formulary_item_id: string;
        reason: string;
        detail: string;
        created_at: string;
        display_name: string | null;
      }>(
        `SELECT m.id, m.formulary_item_id, m.reason, m.detail, m.created_at, f.display_name
         FROM \`match\` m
         LEFT JOIN formulary_item f ON f.id = m.formulary_item_id
         WHERE m.shortage_key = ? AND m.superseded = 0
         ORDER BY m.id ASC`,
        [key],
      ),
      query<{
        id: number;
        kind: string;
        ref_id: string;
        title: string;
        url: string;
        owner_account_id: string | null;
        owner_name: string | null;
        team_name: string | null;
        found_via: string;
        hop: number;
        space_key: string | null;
        detail: string | null;
      }>(
        `SELECT id, kind, ref_id, title, url, owner_account_id, owner_name, team_name,
                found_via, COALESCE(hop, 1) AS hop, space_key, detail
         FROM impact_item
         WHERE shortage_key = ?
         ORDER BY COALESCE(hop, 1), kind, title`,
        [key],
      ),
      query<{
        id: number;
        shortage_key: string;
        ingredient: string;
        jira_issue_key: string;
        jira_issue_id: string;
        state: string;
        opened_at: string;
        resolved_at: string | null;
        reversal_needed: number;
        decision_summary: string | null;
        decision_approved_by: string | null;
        decision_approved_at: string | null;
        decision_source_title: string | null;
        decision_source_url: string | null;
      }>(
        `SELECT id, shortage_key, ingredient, jira_issue_key, jira_issue_id, state,
                opened_at, resolved_at, reversal_needed, decision_summary,
                decision_approved_by, decision_approved_at, decision_source_title, decision_source_url
         FROM response
         WHERE shortage_key = ?
         ORDER BY id DESC
         LIMIT 1`,
        [key],
      ),
    ]);

    const shortage = shortageRows[0] ?? null;
    const targetSig = ingredientSignature(shortage?.generic_name ?? '');

    // Responses are per exact ingredient signature: if this exact NDC row
    // doesn't hold the response record, resolve the ingredient's open response.
    let response: (typeof responseRows)[number] | null = responseRows[0] ?? null;
    if (!response && targetSig && shortage?.status !== 'Resolved') {
      const openAll = await query<{
        id: number;
        shortage_key: string;
        ingredient: string;
        jira_issue_key: string;
        jira_issue_id: string;
        state: string;
        opened_at: string;
        resolved_at: string | null;
        reversal_needed: number;
        decision_summary: string | null;
        decision_approved_by: string | null;
        decision_approved_at: string | null;
        decision_source_title: string | null;
        decision_source_url: string | null;
      }>(
        `SELECT id, shortage_key, ingredient, jira_issue_key, jira_issue_id, state,
                opened_at, resolved_at, reversal_needed, decision_summary,
                decision_approved_by, decision_approved_at, decision_source_title, decision_source_url
         FROM response
         WHERE COALESCE(state, 'open') = 'open'
           AND jira_issue_key IS NOT NULL
           AND jira_issue_key NOT LIKE 'SAMPLE-%'
           AND jira_issue_key NOT LIKE 'HIST-%'
         ORDER BY id ASC`,
      );
      response = openAll.find((r) => ingredientSignature(r.ingredient) === targetSig) ?? null;
    }

    const statusHistory = safeJsonParse<{ status: string; from?: string; to?: string }[]>(
      shortage?.status_history,
      [],
    );

    const temporaryChanges = response
      ? await query<{
          id: number;
          response_id: number;
          description: string;
          impact_item_id: number | null;
          reversal_issue_key: string | null;
          state: string;
          created_at: string;
          reversed_at: string | null;
          target_page_id: string | null;
          target_page_title: string | null;
          target_page_url: string | null;
          target_owner_account_id: string | null;
          target_owner_name: string | null;
        }>(
          `SELECT id, response_id, description, impact_item_id, reversal_issue_key, state, created_at, reversed_at,
                  target_page_id, target_page_title, target_page_url, target_owner_account_id, target_owner_name
           FROM temporary_change
           WHERE response_id = ?
           ORDER BY id ASC`,
          [response.id],
        )
      : [];

    const baseIng = baseIngredientName(shortage?.generic_name ?? response?.ingredient ?? '');
    const rawPast = baseIng
      ? await query<{
          id: number;
          shortage_key: string;
          ingredient: string;
          jira_issue_key: string;
          state: string;
          opened_at: string;
          resolved_at: string | null;
          decision_summary: string | null;
          decision_approved_by: string | null;
          decision_approved_at: string | null;
          decision_source_title: string | null;
          decision_source_url: string | null;
        }>(
          `SELECT id, shortage_key, ingredient, jira_issue_key, state, opened_at, resolved_at, decision_summary,
                  decision_approved_by, decision_approved_at, decision_source_title, decision_source_url
           FROM response
           WHERE LOWER(ingredient) LIKE ? AND shortage_key != ?
           ORDER BY opened_at DESC
           LIMIT 30`,
          [`%${baseIng.toLowerCase()}%`, key],
        )
      : [];
    // Filter Seen Before to the EXACT ingredient signature (so plain bupivacaine never pulls bupi+epi).
    const pastResponses = rawPast
      .filter(
        (r) =>
          r.id !== response?.id &&
          r.state === 'resolved' &&
          ingredientSignature(r.ingredient) === targetSig,
      )
      .map((r) => ({
        ...r,
        isPlaceholderJiraKey: isPlaceholderJiraKey(r.jira_issue_key),
      }));
    const [visibleImpact, visibleTemporaryChanges] = await Promise.all([
      filterVisibleImpactItems(impact),
      filterVisibleTemporaryChanges(temporaryChanges),
    ]);

    return {
      shortage,
      statusHistory,
      matches,
      impact: visibleImpact,
      response,
      temporaryChanges: visibleTemporaryChanges,
      pastResponses,
      source: fdaSourceUrl(shortage?.package_ndc),
      disclaimer: OPENFDA_DISCLAIMER,
    };
  },
);

/** Create a Jira response work item (and per-owner tasks) for a shortage at user request. */
resolver.define(
  'createResponse',
  async ({ payload }: { payload: { shortageKey?: string; shortageId?: string } }) => {
    await assertWorkflowEditPermission();
    await runMigrations();
    const key = payload?.shortageKey ?? payload?.shortageId;
    if (!key) throw new Error('shortageKey is required');
    return createResponseForShortage(key, { createOwnerTasks: true, asUser: true });
  },
);

/** Create missing [Owner Review] Jira tasks (with real Relates links) for an existing open response. */
resolver.define(
  'createOwnerTasks',
  async ({ payload }: { payload: { shortageKey?: string; shortageId?: string } }) => {
    await assertWorkflowEditPermission();
    await runMigrations();
    const key = payload?.shortageKey ?? payload?.shortageId;
    if (!key) throw new Error('shortageKey is required');
    return createOwnerTasksForResponse(key, { asUser: true });
  },
);

/** Record a temporary protocol/order-set change against an active response. */
resolver.define(
  'addTemporaryChange',
  async ({
    payload,
  }: {
    payload: { responseId: number; description: string; impactItemId?: number | null };
  }) => {
    await assertWorkflowEditPermission();
    await runMigrations();
    if (!payload?.responseId || !payload?.description) {
      throw new Error('responseId and description are required');
    }
    return recordTemporaryChange(
      Number(payload.responseId),
      String(payload.description),
      payload.impactItemId != null ? Number(payload.impactItemId) : null,
    );
  },
);

/** Mark a temporary change as reversed. */
resolver.define(
  'markChangeReversed',
  async ({ payload }: { payload: { changeId: number } }) => {
    await assertWorkflowEditPermission();
    await runMigrations();
    if (!payload?.changeId) throw new Error('changeId is required');
    await markTemporaryChangeReversed(Number(payload.changeId));
    return { ok: true };
  },
);

/** Capture or update the approved clinical decision for a shortage response. */
resolver.define(
  'saveResponseDecision',
  async ({
    payload,
    context,
  }: {
    payload: {
      responseId: number;
      decisionSummary: string;
      sourcePageTitle?: string;
      sourcePageUrl?: string;
    };
    context?: ReqContext;
  }) => {
    await assertWorkflowEditPermission();
    await runMigrations();
    const responseId = Number(payload?.responseId);
    const decisionSummary = String(payload?.decisionSummary ?? '').trim();
    if (!responseId || !decisionSummary) {
      throw new Error('responseId and decisionSummary are required');
    }

    let approvedBy = '';
    try {
      const meRes = await api.asUser().requestJira(route`/rest/api/3/myself`, {
        headers: { Accept: 'application/json' },
      });
      if (meRes.ok) {
        const me = (await meRes.json()) as { displayName?: string; accountId?: string };
        approvedBy = (me.displayName ?? me.accountId ?? '').trim();
      }
    } catch {
      // Fall back to the invocation context below when available.
    }
    if (!approvedBy) approvedBy = context?.accountId ?? 'Atlassian user';

    await execute(
      `UPDATE response
       SET decision_summary = ?, decision_approved_by = ?, decision_approved_at = NOW(),
           decision_source_title = ?, decision_source_url = ?
       WHERE id = ?`,
      [
        decisionSummary,
        approvedBy.slice(0, 256),
        String(payload?.sourcePageTitle ?? '').slice(0, 512) || null,
        String(payload?.sourcePageUrl ?? '').slice(0, 1024) || null,
        responseId,
      ],
    );
    return { ok: true, approvedBy, approvedAt: new Date().toISOString() };
  },
);

/** Open reversal tasks for any resolved responses with unreversed temporary changes. */
resolver.define('runReversalCheck', async () => {
  await assertWorkflowEditPermission();
  await runMigrations();
  return openReversalTasksForResolvedResponses();
});

/** Recent sync_run rows for the dashboard log view. */
resolver.define('getSyncLog', async () => {
  await runMigrations();
  return query<{
    id: number;
    kind: string;
    state: string;
    started_at: string;
    finished_at: string;
    result: string;
  }>(`SELECT id, kind, state, started_at, finished_at, result FROM sync_run ORDER BY started_at DESC, id DESC LIMIT 10`);
});

resolver.define('loadSampleHospital', async ({ context }: { context?: ReqContext }) => {
  await assertAdmin();
  await captureContext(context);
  await runMigrations();
  return loadSampleHospital();
});

resolver.define('removeSampleHospital', async () => {
  await assertAdmin();
  await runMigrations();
  return removeSampleHospital();
});

resolver.define('getSampleState', async () => {
  return getSampleState();
});

resolver.define('getSyncProgress', async () => {
  await runMigrations();
  const rows = await query<{ state: string; progress: string; started_at: string; result: string }>(
    `SELECT state, progress, started_at, result FROM sync_run ORDER BY started_at DESC, id DESC LIMIT 1`,
  );
  const r = rows[0];
  if (!r) return { state: 'none' };
  return {
    state: r.state,
    progress: safeJsonParse(r.progress, null),
    startedAt: r.started_at,
    result: r.result,
  };
});

/** Is this Confluence page affected by an active shortage or a still-unreversed workaround? */
export async function getPageNoticeData(
  pageId: string | undefined,
  opts?: { skipPermissionCheck?: boolean },
) {
  await runMigrations();
  if (!pageId) return { affected: false as const };
  if (!opts?.skipPermissionCheck && !(await canViewConfluencePage(String(pageId)))) {
    return { affected: false as const };
  }

  const pageItems = await query<{
    shortage_key: string;
    title: string;
    generic_name: string;
    presentation: string | null;
    package_ndc: string | null;
    status: string;
    hop: number | null;
  }>(
    `SELECT i.shortage_key, i.title, s.generic_name, s.presentation, s.package_ndc, s.status,
            COALESCE(i.hop, 1) AS hop
     FROM impact_item i
     JOIN shortage s ON s.shortage_key = i.shortage_key
     WHERE i.kind = 'page' AND i.ref_id = ?
     ORDER BY COALESCE(i.hop, 1), s.update_date DESC`,
    [String(pageId)],
  );
  const activeShortageRows = pageItems.filter((i) =>
    ['Current', 'To Be Discontinued'].includes(i.status),
  );
  const pageShortageKeys = new Set(pageItems.map((i) => i.shortage_key));
  const pageIngredientSigs = new Set(
    pageItems.map((i) => ingredientSignature(i.generic_name ?? '')).filter(Boolean),
  );

  const pendingRows = await query<{
    id: number;
    response_id: number;
    description: string;
    state: string;
    reversal_issue_key: string | null;
    created_at: string | null;
    reversed_at: string | null;
    target_page_id: string | null;
    target_page_title: string | null;
    target_page_url: string | null;
    target_owner_account_id: string | null;
    target_owner_name: string | null;
    shortage_key: string;
    ingredient: string | null;
    jira_issue_key: string | null;
    generic_name: string | null;
    presentation: string | null;
    package_ndc: string | null;
    fda_status: string | null;
  }>(
    `SELECT tc.id, tc.response_id, tc.description, tc.state, tc.reversal_issue_key,
            tc.created_at, tc.reversed_at, tc.target_page_id, tc.target_page_title, tc.target_page_url,
            tc.target_owner_account_id, tc.target_owner_name,
            r.shortage_key, r.ingredient, r.jira_issue_key,
            s.generic_name, s.presentation, s.package_ndc, s.status AS fda_status
     FROM temporary_change tc
     JOIN response r ON r.id = tc.response_id
     LEFT JOIN shortage s ON s.shortage_key = r.shortage_key
     WHERE tc.state IN ('open', 'reversal_open')
       AND (tc.target_page_id = ? OR tc.target_page_id IS NULL)`,
    [String(pageId)],
  );

  const pendingChanges = pendingRows.filter((row) => {
    if (row.target_page_id === String(pageId)) return true;
    if (row.target_page_id) return false;
    if (pageShortageKeys.has(row.shortage_key)) return true;
    const sig = ingredientSignature(row.generic_name ?? row.ingredient ?? '');
    return Boolean(sig && pageIngredientSigs.has(sig));
  });

  if (activeShortageRows.length === 0 && pendingChanges.length === 0) {
    return { affected: false as const };
  }

  const responseIds = new Set<number>(pendingChanges.map((c) => c.response_id));
  const responseRows = await query<{
    id: number;
    shortage_key: string;
    ingredient: string;
    jira_issue_key: string | null;
    state: string;
  }>(
    `SELECT id, shortage_key, ingredient, jira_issue_key, state
     FROM response
     WHERE jira_issue_key IS NOT NULL
     ORDER BY CASE WHEN COALESCE(state, 'open') IN ('pending', 'open') THEN 0 ELSE 1 END, id DESC`,
  );
  const activeSigs = new Set(
    activeShortageRows.map((i) => ingredientSignature(i.generic_name ?? '')).filter(Boolean),
  );
  const activeShortageKeySet = new Set(activeShortageRows.map((i) => i.shortage_key));
  for (const resp of responseRows) {
    const sig = ingredientSignature(resp.ingredient ?? '');
    const responseState = (resp.state ?? 'open').toLowerCase();
    const isCurrentWorkflow = responseState === 'pending' || responseState === 'open';
    if (
      responseIds.has(resp.id) ||
      (activeShortageRows.length > 0 &&
        isCurrentWorkflow &&
        (activeShortageKeySet.has(resp.shortage_key) || (sig && activeSigs.has(sig))))
    ) {
      responseIds.add(resp.id);
    }
  }

  const responseIdList = [...responseIds];
  let allRelatedChanges: typeof pendingChanges = [];
  if (responseIdList.length > 0) {
    const ph = responseIdList.map(() => '?').join(',');
    allRelatedChanges = await query<typeof pendingChanges[number]>(
      `SELECT tc.id, tc.response_id, tc.description, tc.state, tc.reversal_issue_key,
              tc.created_at, tc.reversed_at, tc.target_page_id, tc.target_page_title, tc.target_page_url,
              tc.target_owner_account_id, tc.target_owner_name,
              r.shortage_key, r.ingredient, r.jira_issue_key,
              s.generic_name, s.presentation, s.package_ndc, s.status AS fda_status
       FROM temporary_change tc
       JOIN response r ON r.id = tc.response_id
       LEFT JOIN shortage s ON s.shortage_key = r.shortage_key
       WHERE tc.response_id IN (${ph})
       ORDER BY tc.id ASC`,
      responseIdList,
    );
  }

  const visibleRelatedChanges = await filterVisibleTemporaryChanges(allRelatedChanges);

  const realResponses = responseRows
    .filter((r) => responseIds.has(r.id))
    .filter((r) => r.jira_issue_key && !r.jira_issue_key.startsWith('SAMPLE-') && !r.jira_issue_key.startsWith('HIST-'))
    .map((r) => ({
      id: r.id,
      jiraIssueKey: r.jira_issue_key,
      state: r.state,
      shortageId: r.shortage_key,
    }));
  const responseWorkItem = realResponses[0]?.jiraIssueKey ?? null;
  const storedSiteUrl = (await kvs.get('siteUrl')) as string | undefined;
  const siteUrl = storedSiteUrl ? String(storedSiteUrl).replace(/\/+$/, '') : '';

  const mapShortage = (i: {
    generic_name?: string | null;
    presentation?: string | null;
    package_ndc?: string | null;
    shortage_key: string;
    status?: string | null;
    hop?: number | null;
  }) => ({
    name: i.generic_name ?? '',
    presentation: i.presentation ?? '',
    packageNdc: i.package_ndc ?? '',
    shortageId: i.shortage_key,
    status: i.status ?? 'Unknown',
    hop: Number(i.hop ?? 1),
    source: fdaSourceUrl(i.package_ndc),
  });

  const hasActiveShortage = activeShortageRows.length > 0;
  const resolvedFromPending = new Map<string, ReturnType<typeof mapShortage>>();
  for (const change of pendingChanges) {
    if (!resolvedFromPending.has(change.shortage_key)) {
      resolvedFromPending.set(
        change.shortage_key,
        mapShortage({
          generic_name: change.generic_name ?? change.ingredient,
          presentation: change.presentation,
          package_ndc: change.package_ndc,
          shortage_key: change.shortage_key,
          status: change.fda_status ?? 'Resolved',
        }),
      );
    }
  }

  const shortages = hasActiveShortage
    ? activeShortageRows.map(mapShortage)
    : [...resolvedFromPending.values()];

  return {
    affected: true as const,
    hasActiveShortage,
    reversalPending: hasActiveShortage
      ? pendingChanges.some((c) => c.fda_status === 'Resolved')
      : true,
    shortages,
    responseWorkItem,
    responses: realResponses,
    temporaryChanges: hasActiveShortage ? visibleRelatedChanges : pendingChanges,
    openTemporaryChanges: pendingChanges,
    disclaimer: OPENFDA_DISCLAIMER,
    siteUrl,
  };
}

/** Byline popup: is this page in the impact map of an active shortage? */
resolver.define(
  'getPageNotice',
  async ({ payload, context }: { payload?: { pageId?: string }; context?: ReqContext }) => {
    return getPageNoticeData(payload?.pageId ?? context?.extension?.content?.id);
  },
);

/** Issue panel on a response work item: full picture for one shortage. */
resolver.define(
  'getIssuePanelData',
  async ({
    payload,
    context,
  }: {
    payload?: { issueKey?: string; context?: { issueKey?: string } };
    context?: ReqContext;
  }) => {
    await runMigrations();
    const siteUrl = await getSiteUrl(context);
    const issueKey =
      payload?.issueKey ??
      payload?.context?.issueKey ??
      context?.extension?.issue?.key ??
      context?.issueKey;
    if (!issueKey) return { found: false };

    const respRows = await query<{
      id: number;
      shortage_key: string;
      ingredient: string;
      jira_issue_key: string;
      state: string;
      opened_at: string;
      resolved_at: string | null;
      decision_summary: string | null;
      decision_approved_by: string | null;
      decision_approved_at: string | null;
      decision_source_title: string | null;
      decision_source_url: string | null;
    }>(
      `SELECT id, shortage_key, ingredient, jira_issue_key, state, opened_at, resolved_at, decision_summary,
              decision_approved_by, decision_approved_at, decision_source_title, decision_source_url
       FROM response
       WHERE jira_issue_key = ?
       LIMIT 1`,
      [String(issueKey)],
    );
    const resp = respRows[0];
    if (!resp) return { found: false, issueKey };

    const key = resp.shortage_key;
    const [shortageRows, impact, temporaryChanges, ownerTasks] = await Promise.all([
      query<{
        shortage_key: string;
        generic_name: string;
        presentation: string;
        status: string;
        package_ndc: string;
        dosage_form: string;
        update_date: string;
        initial_posting_date: string;
        contact_info: string | null;
        company_name: string;
        availability: string;
        related_info: string;
      }>(
        `SELECT shortage_key, generic_name, presentation, status, package_ndc, dosage_form,
                update_date, initial_posting_date, contact_info, company_name, availability, related_info
         FROM shortage
         WHERE shortage_key = ?
         LIMIT 1`,
        [key],
      ),
      query<{
        id: number;
        kind: string;
        ref_id: string;
        title: string;
        url: string;
        owner_account_id: string | null;
        owner_name: string | null;
        team_name: string | null;
        found_via: string;
        hop: number;
        space_key: string | null;
      }>(
        `SELECT id, kind, ref_id, title, url, owner_account_id, owner_name, team_name,
                found_via, COALESCE(hop, 1) AS hop, space_key
         FROM impact_item
         WHERE shortage_key = ?
         ORDER BY COALESCE(hop, 1), kind, title`,
        [key],
      ),
      query<{
        id: number;
        description: string;
        impact_item_id: number | null;
        reversal_issue_key: string | null;
        state: string;
        created_at: string;
        reversed_at: string | null;
        target_page_id: string | null;
        target_page_title: string | null;
        target_page_url: string | null;
        target_owner_account_id: string | null;
        target_owner_name: string | null;
      }>(
        `SELECT id, description, impact_item_id, reversal_issue_key, state, created_at, reversed_at,
                target_page_id, target_page_title, target_page_url, target_owner_account_id, target_owner_name
         FROM temporary_change
         WHERE response_id = ?
         ORDER BY id ASC`,
        [resp.id],
      ),
      query<{
        id: number;
        response_id: number;
        owner_key: string;
        owner_account_id: string | null;
        owner_name: string | null;
        jira_issue_key: string | null;
        created_at: string | null;
      }>(
        `SELECT id, response_id, owner_key, owner_account_id, owner_name, jira_issue_key, created_at
         FROM owner_task
         WHERE response_id = ?
         ORDER BY id ASC`,
        [resp.id],
      ),
    ]);

    const shortage = shortageRows[0] ?? null;
    const baseIng = baseIngredientName(shortage?.generic_name ?? resp.ingredient ?? '');
    const targetSig = ingredientSignature(shortage?.generic_name ?? resp.ingredient ?? '');
    const rawPastResponses = baseIng
      ? await query<{
          id: number;
          shortage_key: string;
          ingredient: string;
          jira_issue_key: string;
          state: string;
          opened_at: string;
          resolved_at: string | null;
          decision_summary: string | null;
          decision_approved_by: string | null;
          decision_approved_at: string | null;
          decision_source_title: string | null;
          decision_source_url: string | null;
        }>(
          `SELECT id, shortage_key, ingredient, jira_issue_key, state, opened_at, resolved_at, decision_summary,
                  decision_approved_by, decision_approved_at, decision_source_title, decision_source_url
           FROM response
           WHERE LOWER(ingredient) LIKE ? AND shortage_key != ?
           ORDER BY opened_at DESC
           LIMIT 20`,
          [`%${baseIng.toLowerCase()}%`, key],
        )
      : [];
    const pastResponses = rawPastResponses
      .filter(
        (r) =>
          r.id !== resp.id &&
          r.state === 'resolved' &&
          ingredientSignature(r.ingredient ?? '') === targetSig,
      )
      .map((r) => ({
        ...r,
        isPlaceholderJiraKey: isPlaceholderJiraKey(r.jira_issue_key),
      }));
    const [visibleImpact, visibleTemporaryChanges] = await Promise.all([
      filterVisibleImpactItems(impact),
      filterVisibleTemporaryChanges(temporaryChanges),
    ]);

    return {
      found: true,
      responseId: resp.id,
      jiraIssueKey: issueKey,
      responseState: resp.state,
      decisionSummary: resp.decision_summary ?? null,
      decisionApprovedBy: resp.decision_approved_by ?? null,
      decisionApprovedAt: resp.decision_approved_at ?? null,
      decisionSourceTitle: resp.decision_source_title ?? null,
      decisionSourceUrl: resp.decision_source_url ?? null,
      shortage,
      source: fdaSourceUrl(shortage?.package_ndc),
      impact: visibleImpact,
      temporaryChanges: visibleTemporaryChanges,
      ownerTasks,
      pastResponses,
      disclaimer: OPENFDA_DISCLAIMER,
      siteUrl,
    };
  },
);

/**
 * Resolve a Confluence accountId to a human Atlassian user, returning null if
 * the account is an app/bot (e.g. Shortfall's own app account).
 */
async function resolveHumanConfluenceUser(
  accountId: string,
  cache: Map<string, { name: string; accountId: string } | null>,
): Promise<{ name: string; accountId: string } | null> {
  if (!accountId) return null;
  if (cache.has(accountId)) return cache.get(accountId) ?? null;
  try {
    const userRes = await api
      .asUser()
      .requestConfluence(route`/wiki/rest/api/user?accountId=${accountId}`, {
        headers: { Accept: 'application/json' },
      });
    if (userRes.ok) {
      const userData = (await userRes.json()) as {
        displayName?: string;
        publicName?: string;
        accountType?: string;
      };
      const name = (userData.displayName ?? userData.publicName ?? '').trim();
      if (userData.accountType !== 'app' && name && name.toLowerCase() !== 'shortfall') {
        const hit = { name, accountId };
        cache.set(accountId, hit);
        return hit;
      }
    }
  } catch {
    // Ignore lookup failure.
  }
  cache.set(accountId, null);
  return null;
}

/**
 * Foreground Teamwork Graph enrichment: fill human owners, teams, and 2nd-hop
 * linked Confluence pages on impact items using the calling user's context.
 * Batches 2nd-hop inserts and skips unchanged owner/team UPDATEs to keep SQL minimal.
 */
resolver.define('enrichImpact', async ({ context }: { context?: ReqContext }) => {
  await assertWorkflowEditPermission();
  resetSqlStatementCount();
  const captured = await captureContext(context);
  await runMigrations();
  const cloudId = captured.cloudId ?? ((await kvs.get('cloudId')) as string | undefined);

  // Single SELECT loads all impact_item rows for both direct-page grouping and deduping.
  const allImpactRows = await query<{
    shortage_key: string;
    kind: string;
    ref_id: string;
    space_key: string | null;
    hop: number | null;
    owner_name: string | null;
    owner_account_id: string | null;
    team_name: string | null;
  }>(
    `SELECT shortage_key, kind, ref_id, space_key, COALESCE(hop, 1) AS hop,
            owner_name, owner_account_id, team_name
     FROM impact_item`,
  );

  const existingSet = new Set(
    allImpactRows.map((r) => `${r.shortage_key}|${r.kind}|${r.ref_id}`),
  );

  const pageGroups = new Map<
    string,
    {
      shortageKeys: Set<string>;
      spaceKey: string | null;
      existingOwnerName: string;
      existingOwnerAcct: string;
      existingTeamName: string;
    }
  >();
  for (const row of allImpactRows) {
    if (row.kind !== 'page' || Number(row.hop ?? 1) !== 1) continue;
    let group = pageGroups.get(row.ref_id);
    if (!group) {
      const existingOwner = (row.owner_name ?? '').trim();
      group = {
        shortageKeys: new Set<string>(),
        spaceKey: row.space_key,
        existingOwnerName: existingOwner.toLowerCase() === 'shortfall' ? '' : existingOwner,
        existingOwnerAcct: (row.owner_account_id ?? '').trim(),
        existingTeamName: (row.team_name ?? '').trim(),
      };
      pageGroups.set(row.ref_id, group);
    }
    group.shortageKeys.add(row.shortage_key);
    if (!group.spaceKey && row.space_key) group.spaceKey = row.space_key;
  }

  let enrichedOwners = 0;
  const directPageIds = new Set(pageGroups.keys());
  const existingSecondHopIds = new Set(
    allImpactRows
      .filter((r) => r.kind === 'page' && Number(r.hop ?? 1) === 2 && !directPageIds.has(r.ref_id))
      .map((r) => r.ref_id),
  );
  const newlyDiscoveredSecondHopIds = new Set<string>();
  const missing: string[] = [];
  const logMissing = (label: string, rawErr?: string) => {
    if (!rawErr) return;
    console.log(`[shortfall] enrichImpact ${label}: ${rawErr}`);
    if (!missing.includes(label)) missing.push(label);
  };
  const userCache = new Map<string, { name: string; accountId: string } | null>();
  const pendingLinkedRows: {
    shortageKey: string;
    refId: string;
    title: string;
    url: string;
    spaceKey: string;
    detail: string;
  }[] = [];

  for (const [refId, group] of pageGroups.entries()) {
    const pageAri = cloudId
      ? `ari:cloud:confluence:${cloudId}:page/${refId}`
      : `ari:cloud:confluence::page/${refId}`;

    // 1. Human owner: TWG pageOwners -> pageCreator -> pageContributors -> Confluence REST v2
    //    (ownerId -> authorId -> version.authorId -> page version history). Never accept app accounts.
    const ownersRes = await pageOwners(pageAri);
    logMissing('Teamwork Graph page owners', ownersRes.error);
    let ownerNodes = ownersRes.nodes.filter(
      (n) => (n.name ?? n.displayName ?? '').trim().toLowerCase() !== 'shortfall',
    );
    if (!ownerNodes.length) {
      const creatorRes = await pageCreator(pageAri);
      logMissing('Teamwork Graph page creator', creatorRes.error);
      ownerNodes = creatorRes.nodes.filter(
        (n) => (n.name ?? n.displayName ?? '').trim().toLowerCase() !== 'shortfall',
      );
    }
    if (!ownerNodes.length) {
      const contribRes = await pageContributors(pageAri);
      logMissing('Teamwork Graph page contributors', contribRes.error);
      ownerNodes = contribRes.nodes.filter(
        (n) => (n.name ?? n.displayName ?? '').trim().toLowerCase() !== 'shortfall',
      );
    }

    let ownerName = ownerNodes
      .map((n) => n.name ?? n.displayName ?? '')
      .filter(Boolean)
      .join(', ');
    let ownerUserAri = ownerNodes[0]?.id;
    let ownerAccountId = ownerUserAri ? ownerUserAri.split('/').pop() ?? '' : '';

    // Confluence REST v2 fallback: checks ownerId, authorId, latest editor (version.authorId),
    // and recent version history to find a real human contributor on app-created pages.
    if (!ownerName) {
      try {
        const pageRes = await api
          .asUser()
          .requestConfluence(route`/wiki/api/v2/pages/${refId}`, {
            headers: { Accept: 'application/json' },
          });
        if (pageRes.ok) {
          const pageData = (await pageRes.json()) as {
            ownerId?: string;
            authorId?: string;
            version?: { authorId?: string };
          };
          const candidates = [
            pageData.ownerId,
            pageData.authorId,
            pageData.version?.authorId,
          ].filter((id): id is string => Boolean(id));

          for (const candidateId of [...new Set(candidates)]) {
            const human = await resolveHumanConfluenceUser(candidateId, userCache);
            if (human) {
              ownerName = human.name;
              ownerAccountId = human.accountId;
              ownerUserAri = `ari:cloud:identity::user/${human.accountId}`;
              break;
            }
          }

          if (!ownerName) {
            const verRes = await api
              .asUser()
              .requestConfluence(route`/wiki/api/v2/pages/${refId}/versions?limit=10`, {
                headers: { Accept: 'application/json' },
              });
            if (verRes.ok) {
              const verBody = (await verRes.json()) as {
                results?: { authorId?: string }[];
              };
              for (const v of verBody.results ?? []) {
                if (!v.authorId) continue;
                const human = await resolveHumanConfluenceUser(v.authorId, userCache);
                if (human) {
                  ownerName = human.name;
                  ownerAccountId = human.accountId;
                  ownerUserAri = `ari:cloud:identity::user/${human.accountId}`;
                  break;
                }
              }
            }
          }
        }
      } catch {
        // Best-effort REST fallback.
      }
    }

    // 2. Teams for the resolved human owner via Teamwork Graph.
    let teamName = '';
    if (ownerUserAri) {
      const teamsRes = await userTeams(ownerUserAri);
      logMissing('Teamwork Graph team lookup', teamsRes.error);
      teamName = teamsRes.nodes
        .map((n) => n.displayName ?? n.name ?? '')
        .filter(Boolean)
        .join(', ');
    }

    // Single combined UPDATE per page ONLY when owner or team actually changed.
    const ownerChanged =
      Boolean(ownerName || ownerAccountId) &&
      (ownerName !== group.existingOwnerName || ownerAccountId !== group.existingOwnerAcct);
    const teamChanged = Boolean(teamName) && teamName !== group.existingTeamName;
    if (ownerChanged || teamChanged) {
      await execute(
        `UPDATE impact_item
         SET owner_name = COALESCE(NULLIF(?, ''), owner_name),
             owner_account_id = COALESCE(NULLIF(?, ''), owner_account_id),
             team_name = COALESCE(NULLIF(?, ''), team_name)
         WHERE kind = 'page' AND ref_id = ?`,
        [ownerName, ownerAccountId, teamName, refId],
      );
    }
    if (ownerName || ownerAccountId) {
      enrichedOwners++;
    }

    // 3. 2nd-hop Teamwork Graph linked Confluence pages (collected for batch INSERT).
    //    Skip pages already directly impacted (hop = 1) and space homepages so
    //    total === direct + 2nd-hop with zero overlap.
    const linkedRes = await linkedPages(pageAri);
    logMissing('Teamwork Graph linked pages', linkedRes.error);
    for (const node of linkedRes.nodes) {
      const rawId = node.id ?? '';
      const linkedPageId = rawId.includes('/') ? rawId.split('/').pop() ?? '' : rawId;
      if (!linkedPageId || linkedPageId === refId || directPageIds.has(linkedPageId)) continue;

      const rec = node as Record<string, unknown>;
      const title =
        node.title ??
        node.name ??
        node.displayName ??
        `Linked Confluence page ${linkedPageId}`;
      if (title.trim().toLowerCase().endsWith(' home')) continue;
      const rawUrl =
        (typeof rec.url === 'string' && rec.url) ||
        (typeof rec.webUrl === 'string' && rec.webUrl) ||
        `/wiki/pages/viewpage.action?pageId=${linkedPageId}`;
      const spaceKey =
        (typeof rec.spaceKey === 'string' && rec.spaceKey) || group.spaceKey || '';

      for (const shortageKey of group.shortageKeys) {
        const dedupeKey = `${shortageKey}|page|${linkedPageId}`;
        if (existingSet.has(dedupeKey)) continue;
        existingSet.add(dedupeKey);
        pendingLinkedRows.push({
          shortageKey,
          refId: linkedPageId,
          title,
          url: rawUrl,
          spaceKey,
          detail: `Linked via Teamwork Graph from page ${refId}`,
        });
        if (!existingSecondHopIds.has(linkedPageId)) {
          newlyDiscoveredSecondHopIds.add(linkedPageId);
          existingSecondHopIds.add(linkedPageId);
        }
      }
    }
  }

  // Batch INSERT all discovered 2nd-hop rows in chunks of 40 (replaces 30+ individual INSERTs).
  const CHUNK = 40;
  for (let i = 0; i < pendingLinkedRows.length; i += CHUNK) {
    const chunk = pendingLinkedRows.slice(i, i + CHUNK);
    const placeholders = chunk
      .map(() => `(?, 'page', ?, ?, ?, 'teamwork-graph-link', 2, ?, ?, NOW())`)
      .join(', ');
    const params: unknown[] = [];
    for (const r of chunk) {
      params.push(r.shortageKey, r.refId, r.title, r.url, r.spaceKey, r.detail);
    }
    await execute(
      `INSERT INTO impact_item
         (shortage_key, kind, ref_id, title, url, found_via, hop, space_key, detail, created_at)
       VALUES ${placeholders}`,
      params,
    );
  }

  // Automatically create missing linked [Owner Review] Jira tasks for open
  // responses now that human owners are resolved (idempotent, 1 per owner per response episode).
  const ownerTaskSync = await syncOwnerTasksForOpenResponses({ asUser: true });

  return {
    enrichedOwners,
    discoveredLinkedPages: newlyDiscoveredSecondHopIds.size,
    totalSecondHopPages: existingSecondHopIds.size,
    createdOwnerTasks: ownerTaskSync.created,
    skippedExistingOwnerTasks: ownerTaskSync.skippedExisting,
    sqlStatements: getSqlStatementCount(),
    missing: [...new Set(missing)].slice(0, 10),
  };
});

export const uiResolver = resolver.getDefinitions();
