import api, { route, Route } from '@forge/api';
import { kvs } from '@forge/kvs';
import type { UpdateQueryResponse } from '@forge/sql';
import { sql, query, execute } from './storage/schema';
import { RxNavClient, mapWithConcurrency } from './rxnav';
import { normalizeDrugName, stripSalts, normalizeNdc, matchShortages } from './match';
import { FormularyItem, FdaShortageRecord, IngredientIndex } from './types';
import { getSettings, saveSettings } from './settings';
import { runImpactMapping } from './impact';

/**
 * Sample hospital: creates realistic fictional content through the same
 * product APIs a real customer flow uses, and removes exactly what it
 * created. No patient data anywhere — content is about medications only.
 */

interface SampleDrug {
  id: string;
  displayName: string;
  ingredients: string[];
  packageNdcs: string[];
  dosageForms: string[];
}

/**
 * Drugs chosen to exercise the matcher against the real FDA list: several
 * presentations of currently-shorted injectables, a resolved one, and
 * common drugs expected not to match.
 */
export const SAMPLE_DRUGS: SampleDrug[] = [
  { id: 'sample-cefazolin-2g', displayName: 'cefazolin in dextrose 2 g/100 mL premix', ingredients: ['cefazolin'], packageNdcs: ['0338-3508-41'], dosageForms: ['injection'] },
  { id: 'sample-cefazolin-3g', displayName: 'cefazolin in dextrose 3 g/150 mL premix', ingredients: ['cefazolin'], packageNdcs: ['0338-0096-06'], dosageForms: ['injection'] },
  { id: 'sample-ropivacaine', displayName: 'ropivacaine HCl injection', ingredients: ['ropivacaine'], packageNdcs: ['70069-062-25'], dosageForms: ['injection'] },
  { id: 'sample-bupi-epi', displayName: 'bupivacaine HCl/epinephrine injection', ingredients: ['bupivacaine', 'epinephrine'], packageNdcs: ['63323-462-17'], dosageForms: ['injection'] },
  { id: 'sample-rocuronium', displayName: 'rocuronium bromide injection', ingredients: ['rocuronium'], packageNdcs: ['25021-687-05'], dosageForms: ['injection'] },
  { id: 'sample-lidocaine', displayName: 'lidocaine HCl injection', ingredients: ['lidocaine'], packageNdcs: [], dosageForms: ['injection'] },
  { id: 'sample-heparin', displayName: 'heparin sodium 1,000 units/mL injection', ingredients: ['heparin'], packageNdcs: [], dosageForms: ['injection'] },
  { id: 'sample-bumetanide', displayName: 'bumetanide injection', ingredients: ['bumetanide'], packageNdcs: ['72205-102-07'], dosageForms: ['injection'] },
  { id: 'sample-furosemide-tab', displayName: 'furosemide 40 mg tablet', ingredients: ['furosemide'], packageNdcs: [], dosageForms: ['tablet'] },
  { id: 'sample-acetaminophen', displayName: 'acetaminophen 500 mg tablet', ingredients: ['acetaminophen'], packageNdcs: [], dosageForms: ['tablet'] },
  { id: 'sample-ondansetron', displayName: 'ondansetron 4 mg/2 mL injection', ingredients: ['ondansetron'], packageNdcs: [], dosageForms: ['injection'] },
  { id: 'sample-tranexamic-acid', displayName: 'tranexamic acid 1,000 mg/10 mL injection', ingredients: ['tranexamic acid'], packageNdcs: [], dosageForms: ['injection'] },
];

const SPACE_KEY = 'SHOSP';
const KVS_KEY = 'sampleHospital';

const HIST_SHORTAGE_KEY = 'sample-hist:cefazolin-2025';
const HIST_ISSUE_KEY = 'HIST-2025-CEF';
const REV_SHORTAGE_KEY = 'ndc:72205010207';
const REV_ISSUE_KEY = 'SAMPLE-REV-BUM';

interface SampleRefs {
  spaceKey?: string;
  pageIds: string[];
  formularyIds: string[];
  responseIds?: number[];
  tempChangeIds?: number[];
  projectKey?: string;
  createdSpace?: boolean;
  createdHomepageId?: string;
  createdPageIds?: string[];
}

// Order matters: dependent pages and P&T minutes are created so that links
// between direct drug protocols and dependent order sets / P&T minutes resolve
// cleanly via <ac:link><ri:page .../></ac:link> for Teamwork Graph 2nd-hop
// blast-radius traversal.
const SAMPLE_PAGES: { title: string; body: string }[] = [
  {
    title: 'Orthopedic arthroplasty admission order set',
    body: `<!-- shortfall-sample-page --><p>Fictional sample order set for elective total hip and knee arthroplasty admissions at Sample Hospital.</p><p>Preoperative antimicrobial prophylaxis follows the institutional surgical antibiotic prophylaxis protocol prior to skin incision.</p><p>Postoperative mobilization, DVT prophylaxis, and multimodal analgesia follow standard orthopedic care pathways.</p>`,
  },
  {
    title: 'ED airway escalation checklist',
    body: `<!-- shortfall-sample-page --><p>Fictional sample emergency department airway escalation checklist at Sample Hospital.</p><p>Before induction, confirm backup video laryngoscopy, supraglottic airway kit, and medication readiness per the <ac:link><ri:page ri:content-title="Rapid sequence intubation order set" /></ac:link>.</p>`,
  },
  {
    title: 'P&T minutes — 2025-09 cefazolin',
    body: `<!-- shortfall-sample-page --><p>Fictional Pharmacy &amp; Therapeutics committee minutes (September 2025) at Sample Hospital. No patient data.</p><p><strong>Decision — Cefazolin injection shortage (2025-09):</strong> Approved temporary conservation of premixed cefazolin 2 g bags exclusively for OR surgical prophylaxis; floor stock converted to pharmacy-compounded syringes for non-OR indications.</p><p><strong>Reversal (2025-11):</strong> Supply restored on the FDA drug shortages list; premix restriction lifted and floor stock returned to baseline.</p>`,
  },
  {
    title: 'ICU diuretic protocol — loop diuretic infusions',
    body: `<!-- shortfall-sample-page --><p>Fictional sample ICU diuretic guideline at Sample Hospital. No patient data.</p><p>Continuous and intermittent loop diuretic therapy includes furosemide and bumetanide injection (IV bumetanide 1 mg to 2 mg bolus or continuous infusion per ICU titration order set).</p><p>During supply constraints, temporary IV bumetanide vial conservation alerts are posted on this protocol and reversed once FDA marks supply resolved.</p>`,
  },
  {
    title: 'Cefazolin surgical prophylaxis protocol',
    body: `<!-- shortfall-sample-page --><p>Fictional sample protocol. For surgical antibiotic prophylaxis, cefazolin is the first-line agent for most procedures at Sample Hospital.</p><p>Adult dosing: cefazolin 2 g IV within 60 minutes of incision; redose every 4 hours intraoperatively.</p><p>Documented alternative per P&amp;T: clindamycin 900 mg IV or vancomycin per weight-based protocol for patients with severe beta-lactam allergy.</p><p>Dependent order sets referencing this protocol: <ac:link><ri:page ri:content-title="Orthopedic arthroplasty admission order set" /></ac:link>.</p>`,
  },
  {
    title: 'Perioperative nerve block guideline',
    body: `<!-- shortfall-sample-page --><p>Fictional sample guideline. Regional anesthesia for orthopedic surgery uses ropivacaine HCl injection 0.5% for peripheral nerve blockade, or bupivacaine HCl with epinephrine where a longer duration is required.</p><p>Maximum dose limits and aspiration precautions are listed in the anesthesia workstation checklist.</p>`,
  },
  {
    title: 'Rapid sequence intubation order set',
    body: `<!-- shortfall-sample-page --><p>Fictional sample order set. RSI paralytic: rocuronium bromide 1.2 mg/kg IV is the default neuromuscular blocker. Succinylcholine is restricted to specific indications per the airway committee.</p><p>Linked bedside checklist: <ac:link><ri:page ri:content-title="ED airway escalation checklist" /></ac:link>.</p>`,
  },
  {
    title: 'Local anesthetic maximum dosing quick reference',
    body: `<!-- shortfall-sample-page --><p>Fictional sample reference. Lidocaine HCl injection without epinephrine: max 4.5 mg/kg. With epinephrine: max 7 mg/kg. Bupivacaine: max 2.5 mg/kg.</p>`,
  },
  {
    title: 'Anticoagulation standard — heparin infusions',
    body: `<!-- shortfall-sample-page --><p>Fictional sample standard. Therapeutic unfractionated heparin sodium infusions are prepared per pharmacy standard concentrations and titrated by the aPTT protocol.</p>`,
  },
  {
    title: 'Drug shortage response log',
    body: `<!-- shortfall-sample-page --><p>Fictional running log of past shortage responses at Sample Hospital.</p><p><strong>2025-09 — cefazolin injection shortage:</strong> consented to conserve premixed bags to OR cases only; floor stock converted to pharmacy-compounded syringes. Restriction documented on <ac:link><ri:page ri:content-title="P&amp;T minutes — 2025-09 cefazolin" /></ac:link>. Reversed 2025-11 when supply returned.</p><p><strong>2025-04 — lidocaine injection shortage:</strong> restricted to code carts and procedures; topical jelly substituted for bedside use.</p>`,
  },
];

function extractInsertId(rows: unknown): number | undefined {
  if (!rows) return undefined;
  if (Array.isArray(rows)) {
    const first = rows[0] as { insertId?: number } | undefined;
    return first?.insertId;
  }
  return (rows as { insertId?: number }).insertId;
}

async function getRefs(): Promise<SampleRefs> {
  const stored = (await kvs.get(KVS_KEY)) as Partial<SampleRefs> | undefined;
  return {
    spaceKey: stored?.spaceKey,
    pageIds: stored?.pageIds ?? [],
    formularyIds: stored?.formularyIds ?? [],
    responseIds: stored?.responseIds ?? [],
    tempChangeIds: stored?.tempChangeIds ?? [],
    projectKey: stored?.projectKey,
    createdSpace: stored?.createdSpace,
    createdHomepageId: stored?.createdHomepageId,
    createdPageIds: stored?.createdPageIds,
  };
}

async function confluenceRequest(
  path: Route,
  init: { method?: string; body?: string; preferUser?: boolean } = {},
) {
  const opts = {
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    method: init.method ?? 'GET',
    ...(init.body !== undefined ? { body: init.body } : {}),
  };
  if (init.preferUser) {
    try {
      const userRes = await api.asUser().requestConfluence(path, opts);
      if (userRes.ok || userRes.status < 500) return userRes;
    } catch {
      // No user session (e.g. background/diagnostic call) — fall back to asApp().
    }
  }
  return api.asApp().requestConfluence(path, opts);
}

function spaceDescriptionIsOwned(description?: string): boolean {
  const d = (description ?? '').toLowerCase();
  return d.includes('[shortfall-sample-space]') || d.includes('created by shortfall');
}

async function createSampleSpace(key: string): Promise<{ key: string; id: string; homepageId?: string; owned: true }> {
  const res = await confluenceRequest(route`/wiki/rest/api/space`, {
    method: 'POST',
    preferUser: true,
    body: JSON.stringify({
      key,
      name: key === SPACE_KEY ? 'Sample Hospital' : 'Sample Hospital Demo',
      description: {
        plain: {
          value: '[shortfall-sample-space] Fictional sample content created by Shortfall for demonstration. No patient data.',
          representation: 'plain',
        },
      },
    }),
  });
  if (!res.ok) throw new Error(`space create failed: HTTP ${res.status} ${await res.text()}`);
  const created = (await res.json()) as { id: number; homepage?: { id?: string } };
  return {
    key,
    id: String(created.id),
    homepageId: created.homepage?.id ? String(created.homepage.id) : undefined,
    owned: true,
  };
}

async function lookupSpace(key: string): Promise<
  | { key: string; id: string; homepageId?: string; description?: string }
  | null
> {
  const list = await confluenceRequest(route`/wiki/api/v2/spaces?keys=${key}&description-format=plain`);
  if (!list.ok) return null;
  const data = (await list.json()) as {
    results?: {
      id: string;
      key: string;
      homepageId?: string;
      description?: { plain?: { value?: string }; view?: { value?: string }; value?: string } | string;
    }[];
  };
  const hit = data.results?.find((sp) => sp.key === key) ?? data.results?.[0];
  if (!hit) return null;
  const rawDescription = hit.description;
  const description =
    typeof rawDescription === 'string'
      ? rawDescription
      : rawDescription?.plain?.value ?? rawDescription?.view?.value ?? rawDescription?.value ?? '';
  return {
    key,
    id: String(hit.id),
    homepageId: hit.homepageId ? String(hit.homepageId) : undefined,
    description,
  };
}

async function ensureSpace(
  refs: SampleRefs,
): Promise<{ key: string; id: string; homepageId?: string; owned: boolean }> {
  const existing = await lookupSpace(SPACE_KEY);
  const existingOwned = Boolean(
    existing &&
      (refs.spaceKey === SPACE_KEY ||
        (refs.createdSpace && !refs.spaceKey && refs.createdHomepageId === existing.homepageId) ||
        spaceDescriptionIsOwned(existing.description)),
  );
  if (existing && existingOwned) {
    refs.spaceKey = SPACE_KEY;
    if (refs.createdSpace) refs.createdHomepageId = refs.createdHomepageId ?? existing.homepageId;
    return { ...existing, owned: true };
  }

  if (!existing) {
    const created = await createSampleSpace(SPACE_KEY);
    refs.spaceKey = created.key;
    refs.createdSpace = true;
    refs.createdHomepageId = created.homepageId;
    return created;
  }

  // SHOSP already exists but is real hospital content, not a Shortfall sample
  // space. Never write into it; use a clearly separate demo key instead.
  for (const altKey of ['SHOSPDEMO', 'SHOSP2']) {
    const alt = await lookupSpace(altKey);
    if (!alt) {
      const created = await createSampleSpace(altKey);
      refs.spaceKey = created.key;
      refs.createdSpace = true;
      refs.createdHomepageId = created.homepageId;
      return created;
    }
    const altOwned =
      refs.spaceKey === altKey ||
      (refs.createdSpace && !refs.spaceKey && refs.createdHomepageId === alt.homepageId) ||
      spaceDescriptionIsOwned(alt.description);
    if (altOwned) {
      refs.spaceKey = altKey;
      if (refs.createdSpace) refs.createdHomepageId = refs.createdHomepageId ?? alt.homepageId;
      return { ...alt, owned: true };
    }
  }
  throw new Error('SHOSP exists and is not a Shortfall sample space; no demo space key is available');
}

async function listExistingPagesInSpace(
  spaceId: string,
  spaceKey: string,
): Promise<Map<string, { id: string; version: number; title: string; body: string }>> {
  const byTitle = new Map<string, { id: string; version: number; title: string; body: string }>();

  // Confluence v2 cursor pagination, with storage bodies so ownership markers
  // can be inspected before overwriting anything.
  let cursor: string | undefined;
  for (let batchCount = 0; batchCount < 20; batchCount++) {
    const res = cursor
      ? await confluenceRequest(
          route`/wiki/api/v2/spaces/${spaceId}/pages?limit=100&body-format=storage&cursor=${cursor}`,
        )
      : await confluenceRequest(
          route`/wiki/api/v2/spaces/${spaceId}/pages?limit=100&body-format=storage`,
        );
    if (!res.ok) break;
    const data = (await res.json()) as {
      results?: {
        id: string;
        title: string;
        status?: string;
        version?: { number?: number };
        body?: { storage?: { value?: string } };
      }[];
      _links?: { next?: string };
    };
    for (const pg of data.results ?? []) {
      if (!pg.status || pg.status === 'current') {
        byTitle.set(pg.title.trim().toLowerCase(), {
          id: String(pg.id),
          version: Number(pg.version?.number ?? 1),
          title: pg.title,
          body: pg.body?.storage?.value ?? '',
        });
      }
    }
    const next = data._links?.next ?? '';
    if (!next) break;
    const queryPart = next.includes('?') ? next.slice(next.indexOf('?') + 1) : next;
    cursor = new URLSearchParams(queryPart).get('cursor') ?? undefined;
    if (!cursor) break;
  }

  // Fallback via CQL search so existing pages are never missed if v2 scope lags.
  if (byTitle.size === 0) {
    const cql = `space = "${spaceKey}" AND type = page`;
    const cqlRes = await confluenceRequest(
      route`/wiki/rest/api/content/search?cql=${cql}&limit=100&expand=version,body.storage`,
    );
    if (cqlRes.ok) {
      const data = (await cqlRes.json()) as {
        results?: {
          id: string;
          title: string;
          version?: { number?: number };
          body?: { storage?: { value?: string } };
        }[];
      };
      for (const pg of data.results ?? []) {
        byTitle.set(pg.title.trim().toLowerCase(), {
          id: String(pg.id),
          version: Number(pg.version?.number ?? 1),
          title: pg.title,
          body: pg.body?.storage?.value ?? '',
        });
      }
    }
  }

  return byTitle;
}

async function createPage(spaceId: string, title: string, body: string): Promise<string> {
  const res = await confluenceRequest(route`/wiki/api/v2/pages`, {
    method: 'POST',
    preferUser: true,
    body: JSON.stringify({
      spaceId,
      status: 'current',
      title,
      body: { representation: 'storage', value: body },
    }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const page = (await res.json()) as { id: string };
  return page.id;
}

async function updatePage(
  pageId: string,
  version: number,
  title: string,
  body: string,
): Promise<string> {
  const res = await confluenceRequest(route`/wiki/api/v2/pages/${pageId}`, {
    method: 'PUT',
    preferUser: true,
    body: JSON.stringify({
      id: pageId,
      status: 'current',
      title,
      body: { representation: 'storage', value: body },
      version: { number: version + 1, message: 'Shortfall sample protocol update' },
    }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return pageId;
}

async function insertFormularyItem(item: FormularyItem): Promise<void> {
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
      JSON.stringify(item.ingredientNames),
      JSON.stringify(item.ingredientRxcuis),
      JSON.stringify(item.packageNdcs),
      JSON.stringify(item.dosageForms),
    ],
  );
}

async function seedSampleHistoryAndReversal(refs: SampleRefs): Promise<void> {
  const responseIds = new Set<number>(refs.responseIds ?? []);
  const tempChangeIds = new Set<number>(refs.tempChangeIds ?? []);

  // 1. Seed a historical resolved Cefazolin shortage response for "What did we do last time?".
  const existingHist = await query<{ id: number }>(
    `SELECT id FROM response WHERE shortage_key = ? LIMIT 1`,
    [HIST_SHORTAGE_KEY],
  );
  if (existingHist.length) {
    responseIds.add(existingHist[0].id);
  } else {
    const res = await sql
      .prepare<UpdateQueryResponse>(
        `INSERT INTO response (shortage_key, ingredient, jira_issue_key, jira_issue_id, state, opened_at, resolved_at, reversal_needed, decision_summary)
         VALUES (?, ?, ?, ?, 'resolved', '2025-09-10 09:00:00', '2025-11-18 14:30:00', 0, ?)`,
      )
      .bindParams(
        HIST_SHORTAGE_KEY,
        'Cefazolin in Dextrose Injection',
        HIST_ISSUE_KEY,
        'sample-hist-cef',
        '2025-09 P&T decision: Conserved premix 2 g bags for OR surgical prophylaxis only; converted floor stock to pharmacy-compounded syringes. Reversed 2025-11 when FDA marked supply resolved.',
      )
      .execute();
    const id =
      extractInsertId(res.rows) ??
      (
        await query<{ id: number }>(
          `SELECT id FROM response WHERE shortage_key = ? ORDER BY id DESC LIMIT 1`,
          [HIST_SHORTAGE_KEY],
        )
      )[0]?.id;
    if (id) responseIds.add(id);
  }

  // 2. Seed a sample response + open temporary change attached to a Resolved FDA shortage
  // (ndc:72205010207, Bumetanide Injection) so the Reversal Checklist works out of the box.
  let bumResponseId: number | undefined;
  const existingBum = await query<{ id: number }>(
    `SELECT id FROM response WHERE shortage_key = ? AND jira_issue_key = ? LIMIT 1`,
    [REV_SHORTAGE_KEY, REV_ISSUE_KEY],
  );
  if (existingBum.length) {
    bumResponseId = existingBum[0].id;
    responseIds.add(bumResponseId);
  } else {
    const res = await sql
      .prepare<UpdateQueryResponse>(
        `INSERT INTO response (shortage_key, ingredient, jira_issue_key, jira_issue_id, state, opened_at, reversal_needed, decision_summary)
         VALUES (?, ?, ?, ?, 'open', NOW(), 1, ?)`,
      )
      .bindParams(
        REV_SHORTAGE_KEY,
        'Bumetanide Injection',
        REV_ISSUE_KEY,
        'sample-rev-bum',
        'Temporary conservation notice posted for IV bumetanide vials during supply constraint; awaiting reversal confirmation after FDA resolution.',
      )
      .execute();
    bumResponseId =
      extractInsertId(res.rows) ??
      (
        await query<{ id: number }>(
          `SELECT id FROM response WHERE shortage_key = ? AND jira_issue_key = ? ORDER BY id DESC LIMIT 1`,
          [REV_SHORTAGE_KEY, REV_ISSUE_KEY],
        )
      )[0]?.id;
    if (bumResponseId) responseIds.add(bumResponseId);
  }

  if (bumResponseId) {
    const existingChange = await query<{ id: number }>(
      `SELECT id FROM temporary_change WHERE response_id = ? LIMIT 1`,
      [bumResponseId],
    );
    if (existingChange.length) {
      tempChangeIds.add(existingChange[0].id);
    } else {
      const tcRes = await sql
        .prepare<UpdateQueryResponse>(
          `INSERT INTO temporary_change (response_id, description, state, created_at)
           VALUES (?, ?, 'open', NOW())`,
        )
        .bindParams(
          bumResponseId,
          'Remove temporary IV bumetanide vial conservation alert from ICU diuretic order set',
        )
        .execute();
      const tcId =
        extractInsertId(tcRes.rows) ??
        (
          await query<{ id: number }>(
            `SELECT id FROM temporary_change WHERE response_id = ? ORDER BY id DESC LIMIT 1`,
            [bumResponseId],
          )
        )[0]?.id;
      if (tcId) tempChangeIds.add(tcId);
    }
  }

  refs.responseIds = [...responseIds];
  refs.tempChangeIds = [...tempChangeIds];
}

/** Load the sample hospital: space + protocol pages + formulary + sample history/reversal. Idempotent. */
export async function loadSampleHospital(): Promise<{
  spaceKey: string;
  pageIds: string[];
  createdPages: number;
  updatedPages: number;
  reusedPages: number;
  formularyCount: number;
  mappedImpactPages: number;
  warnings?: string[];
}> {
  const refs = await getRefs();
  const warnings: string[] = [];

  const space = await ensureSpace(refs);
  refs.spaceKey = space.key;

  const settings = await getSettings();
  if (!settings.clinicalSpaceKeys.includes(space.key)) {
    await saveSettings({ clinicalSpaceKeys: [...settings.clinicalSpaceKeys, space.key] });
  }

  let createdPages = 0;
  let updatedPages = 0;
  let reusedPages = 0;

  const existingPages = await listExistingPagesInSpace(space.id, space.key);

  // Update "Sample Hospital Home" as the calling user so it isn't owned solely by the app bot.
  if (space.homepageId && space.owned) {
    try {
      const homeRes = await confluenceRequest(route`/wiki/api/v2/pages/${space.homepageId}`);
      if (homeRes.ok) {
        const homeData = (await homeRes.json()) as {
          title?: string;
          version?: { number?: number };
        };
        await updatePage(
          space.homepageId,
          Number(homeData.version?.number ?? 1),
          homeData.title ?? 'Sample Hospital Home',
          `<!-- shortfall-sample-page --><p>Fictional perioperative and ICU protocol library for demonstrating Shortfall drug shortage response inside Confluence and Jira. Contains no patient data.</p>`,
        );
      }
    } catch {
      // Best-effort homepage update.
    }
  }

  refs.createdPageIds = refs.createdPageIds ?? [];
  const persistRefs = async () => {
    refs.createdPageIds = [...new Set(refs.createdPageIds ?? [])];
    refs.pageIds = [...new Set(refs.pageIds)];
    await kvs.set(KVS_KEY, refs);
  };

  for (const page of SAMPLE_PAGES) {
    const existing = existingPages.get(page.title.trim().toLowerCase());
    if (existing) {
      const shortfallOwnsPage = Boolean(
        refs.createdPageIds?.includes(existing.id) ||
          existing.body.includes('shortfall-sample-page') ||
          (space.owned && existing.body.includes('Fictional sample')),
      );
      if (!shortfallOwnsPage) {
        warnings.push(`Skipped pre-existing page "${page.title}" to protect existing content`);
        continue;
      }
      try {
        await updatePage(existing.id, existing.version, page.title, page.body);
        updatedPages++;
      } catch {
        // Reuse the existing page cleanly if an update cannot be written.
        reusedPages++;
      }
      if (!refs.pageIds.includes(existing.id)) refs.pageIds.push(existing.id);
      if (!refs.createdPageIds.includes(existing.id)) refs.createdPageIds.push(existing.id);
      await persistRefs();
    } else {
      try {
        const id = await createPage(space.id, page.title, page.body);
        createdPages++;
        if (!refs.pageIds.includes(id)) refs.pageIds.push(id);
        if (!refs.createdPageIds.includes(id)) refs.createdPageIds.push(id);
        await persistRefs();
      } catch (e) {
        const msg = e instanceof Error ? e.message : 'request failed';
        warnings.push(`Could not create "${page.title}" (${msg})`);
      }
    }
  }

  const rxnav = new RxNavClient({
    cacheGet: (k) => kvs.get(k),
    cacheSet: (k, v) => kvs.set(k, v),
  });

  await mapWithConcurrency(SAMPLE_DRUGS, 4, async (drug) => {
    const rxcuis: string[] = [];
    for (const ing of drug.ingredients) {
      try {
        const rxcui = await rxnav.nameToRxcui(ing);
        if (rxcui) {
          const ins = await rxnav.ingredientsForRxcui(rxcui);
          rxcuis.push(...(ins.length ? ins.map((i) => i.rxcui) : [rxcui]));
        }
      } catch {
        /* names alone still match via fallback */
      }
    }
    const item: FormularyItem = {
      id: drug.id,
      displayName: drug.displayName,
      ingredientNames: drug.ingredients.map((n) => stripSalts(normalizeDrugName(n))),
      ingredientRxcuis: rxcuis,
      packageNdcs: drug.packageNdcs
        .map((n) => normalizeNdc(n))
        .filter((n): n is string => Boolean(n)),
      dosageForms: drug.dosageForms.map(normalizeDrugName),
    };
    await insertFormularyItem(item);
    if (!refs.formularyIds.includes(drug.id)) refs.formularyIds.push(drug.id);
  });

  // Remove any retired sample formulary entries (e.g. insulin glargine / metformin replaced by surgical staples).
  const currentSampleIds = new Set(SAMPLE_DRUGS.map((d) => d.id));
  const retiredIds = refs.formularyIds.filter((id) => !currentSampleIds.has(id));
  if (retiredIds.length > 0) {
    const ph = retiredIds.map(() => '?').join(',');
    await execute(`DELETE FROM \`match\` WHERE formulary_item_id IN (${ph})`, retiredIds);
    await execute(`DELETE FROM formulary_item WHERE id IN (${ph})`, retiredIds);
    refs.formularyIds = refs.formularyIds.filter((id) => currentSampleIds.has(id));
  }

  await seedSampleHistoryAndReversal(refs);
  await kvs.set(KVS_KEY, refs);

  // Immediately match against stored FDA shortages and scan the newly created
  // SHOSP pages directly (zero CQL indexing lag) so Load never leaves impact at 0.
  let mappedImpactPages = 0;
  try {
    const storedShortages = await query<{
      shortage_key: string;
      generic_name: string;
      status: string;
      presentation: string;
      package_ndc: string;
      dosage_form: string;
      company_name: string;
      openfda_json: string;
    }>(
      `SELECT shortage_key, generic_name, status, presentation, package_ndc, dosage_form, company_name, openfda_json FROM shortage`,
    );
    if (storedShortages.length > 0) {
      const formularyRows = await query<{
        id: string;
        display_name: string;
        ingredient_names: string;
        ingredient_rxcuis: string;
        package_ndcs: string;
        dosage_forms: string;
      }>(
        `SELECT id, display_name, ingredient_names, ingredient_rxcuis, package_ndcs, dosage_forms FROM formulary_item WHERE active = 1`,
      );
      const formulary: FormularyItem[] = formularyRows.map((r) => ({
        id: r.id,
        displayName: r.display_name,
        ingredientNames: JSON.parse(r.ingredient_names ?? '[]'),
        ingredientRxcuis: JSON.parse(r.ingredient_rxcuis ?? '[]'),
        packageNdcs: JSON.parse(r.package_ndcs ?? '[]'),
        dosageForms: JSON.parse(r.dosage_forms ?? '[]'),
      }));
      const records: FdaShortageRecord[] = storedShortages.map((r) => ({
        generic_name: r.generic_name,
        status: r.status,
        presentation: r.presentation,
        package_ndc: r.package_ndc,
        dosage_form: r.dosage_form,
        company_name: r.company_name,
        openfda: (() => {
          try {
            return JSON.parse(r.openfda_json ?? '{}');
          } catch {
            return {};
          }
        })(),
      }));
      // Use cached RxNav ingredient map only (no slow network calls on Load).
      const index: IngredientIndex = new Map();
      const rxcuis = new Set<string>();
      for (const r of records) for (const c of r.openfda?.rxcui ?? []) rxcuis.add(c);
      await mapWithConcurrency([...rxcuis], 10, async (c) => {
        const cached = (await kvs.get(`rxnav:in:${c}`)) as { rxcui: string; name: string }[] | undefined;
        if (cached) index.set(c, cached);
      });
      const matches = matchShortages(records, formulary, index);
      const matchedKeys = new Set(matches.map((m) => m.shortageKey));
      const activeMatches = await query<{ id: number; shortage_key: string; formulary_item_id: string }>(
        `SELECT id, shortage_key, formulary_item_id FROM \`match\` WHERE superseded = 0`,
      );
      const activePairs = new Set(activeMatches.map((r) => `${r.shortage_key}|${r.formulary_item_id}`));
      const wantedPairs = new Set(matches.map((m) => `${m.shortageKey}|${m.formularyItemId}`));
      const staleIds = activeMatches
        .filter((r) => !wantedPairs.has(`${r.shortage_key}|${r.formulary_item_id}`))
        .map((r) => r.id);
      if (staleIds.length > 0) {
        const ph = staleIds.map(() => '?').join(',');
        await execute(`UPDATE \`match\` SET superseded = 1 WHERE id IN (${ph})`, staleIds);
      }
      const toInsert = matches.filter((m) => !activePairs.has(`${m.shortageKey}|${m.formularyItemId}`));
      for (let i = 0; i < toInsert.length; i += 50) {
        const chunk = toInsert.slice(i, i + 50);
        const ph = chunk.map(() => '(?, ?, ?, ?, NOW())').join(', ');
        const params: unknown[] = [];
        for (const m of chunk) {
          params.push(m.shortageKey.slice(0, 64), m.formularyItemId.slice(0, 64), m.reason.slice(0, 32), m.detail.slice(0, 1024));
        }
        await execute(
          `INSERT INTO \`match\` (shortage_key, formulary_item_id, reason, detail, created_at) VALUES ${ph}`,
          params,
        );
      }
      const impactRes = await runImpactMapping(matchedKeys, { impactDone: 0, impactTotal: matchedKeys.size });
      mappedImpactPages = impactRes.pages;
    }
  } catch (e) {
    console.log(`[shortfall] post-load impact scan skipped: ${String(e).slice(0, 160)}`);
  }

  return {
    spaceKey: space.key,
    pageIds: refs.pageIds,
    createdPages,
    updatedPages,
    reusedPages,
    formularyCount: refs.formularyIds.length,
    mappedImpactPages,
    warnings: warnings.length ? warnings : undefined,
  };
}

/** Remove everything loadSampleHospital created, including sample history, matches, and orphaned impacts. */
export async function removeSampleHospital(): Promise<{
  removedPages: number;
  removedFormulary: number;
  warnings?: string[];
}> {
  const refs = await getRefs();
  const warnings: string[] = [];
  let removedPages = 0;

  const deletionIds = [...new Set(refs.createdPageIds !== undefined ? refs.createdPageIds : refs.pageIds)];
  const failedPageIds: string[] = [];
  for (const id of deletionIds) {
    const del = await confluenceRequest(route`/wiki/api/v2/pages/${id}`, { method: 'DELETE' });
    if (del.ok || del.status === 404) {
      removedPages++;
      await execute(`DELETE FROM impact_item WHERE kind = 'page' AND ref_id = ?`, [id]);
    } else {
      failedPageIds.push(id);
      warnings.push(`delete page ${id}: HTTP ${del.status}`);
    }
  }

  // Delete sample temporary changes and sample responses.
  for (const tcId of refs.tempChangeIds ?? []) {
    await execute(`DELETE FROM temporary_change WHERE id = ?`, [tcId]);
  }
  for (const respId of refs.responseIds ?? []) {
    await execute(`DELETE FROM temporary_change WHERE response_id = ?`, [respId]);
    await execute(`DELETE FROM response WHERE id = ?`, [respId]);
  }
  // Safety-net cleanup by known sample keys in case refs were partially recorded.
  const leftoverSampleResponses = await query<{ id: number }>(
    `SELECT id FROM response WHERE shortage_key = ? OR jira_issue_key IN (?, ?)`,
    [HIST_SHORTAGE_KEY, HIST_ISSUE_KEY, REV_ISSUE_KEY],
  );
  for (const r of leftoverSampleResponses) {
    await execute(`DELETE FROM temporary_change WHERE response_id = ?`, [r.id]);
    await execute(`DELETE FROM response WHERE id = ?`, [r.id]);
  }

  let removedFormulary = 0;
  for (const id of refs.formularyIds) {
    await execute(`DELETE FROM \`match\` WHERE formulary_item_id = ?`, [id]);
    await execute(`DELETE FROM formulary_item WHERE id = ?`, [id]);
    removedFormulary++;
  }

  // Delete orphaned impact_item rows no longer referenced by any active match.
  await execute(
    `DELETE FROM impact_item
     WHERE shortage_key NOT IN (SELECT DISTINCT shortage_key FROM \`match\` WHERE superseded = 0)`,
  );

  // Remove SHOSP from clinicalSpaceKeys.
  const settings = await getSettings();
  const sampleSpaceKey = refs.spaceKey ?? SPACE_KEY;
  if (settings.clinicalSpaceKeys.includes(sampleSpaceKey)) {
    await saveSettings({
      clinicalSpaceKeys: settings.clinicalSpaceKeys.filter((k) => k !== sampleSpaceKey),
    });
  }

  await kvs.set(KVS_KEY, {
    spaceKey: refs.spaceKey,
    pageIds: failedPageIds,
    createdPageIds: failedPageIds,
    formularyIds: [],
    responseIds: [],
    tempChangeIds: [],
    createdSpace: refs.createdSpace,
    createdHomepageId: refs.createdHomepageId,
  });

  // Note: Confluence exposes no space-delete API; the empty Sample Hospital
  // space shell is left behind if it was created.
  return {
    removedPages,
    removedFormulary,
    warnings: warnings.length ? warnings : undefined,
  };
}

export async function getSampleState() {
  return getRefs();
}
