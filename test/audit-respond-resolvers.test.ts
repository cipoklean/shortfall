import { describe, it, expect, vi, beforeEach } from 'vitest';

interface TempChange {
  id: number;
  response_id: number;
  description: string;
  state: string;
  reversal_issue_key: string | null;
  created_at?: string | null;
  reversed_at?: string | null;
  target_page_id: string | null;
  target_page_title: string | null;
  target_page_url: string | null;
  target_owner_account_id: string | null;
  target_owner_name: string | null;
}

const state = {
  tempChanges: [] as TempChange[],
  responses: [] as {
    id: number;
    shortage_key: string;
    ingredient: string;
    jira_issue_key: string | null;
    state?: string;
  }[],
  shortages: [] as {
    shortage_key: string;
    generic_name: string;
    presentation: string;
    status: string;
    package_ndc: string;
    availability?: string;
    company_name?: string;
    update_date?: string;
  }[],
  activeSiblingNames: [] as string[],
  impacts: [] as {
    id?: number;
    shortage_key?: string;
    kind: string;
    ref_id: string;
    title: string;
    url: string;
    owner_account_id: string | null;
    owner_name: string | null;
    team_name: string | null;
  }[],
  ownerTasks: [] as { response_id: number; owner_key: string; jira_issue_key: string }[],
  executed: [] as { sql: string; params: unknown[] }[],
  issueCreateOk: true,
  adminPermission: 'deny' as 'allow' | 'deny' | 'error',
  visiblePage: true,
  issueCounter: 700,
  storedSettings: {
    clinicalSpaceKeys: ['SHOSP'],
    responseProjectKey: 'PROC',
    autoCreateResponses: true,
    setupComplete: true,
  } as Record<string, unknown>,
};

function resetState() {
  state.tempChanges = [];
  state.responses = [];
  state.shortages = [];
  state.activeSiblingNames = [];
  state.impacts = [];
  state.ownerTasks = [];
  state.executed = [];
  state.issueCreateOk = true;
  state.adminPermission = 'deny';
  state.visiblePage = true;
  state.issueCounter = 700;
  state.storedSettings = {
    clinicalSpaceKeys: ['SHOSP'],
    responseProjectKey: 'PROC',
    autoCreateResponses: true,
    setupComplete: true,
  };
}

function responseObj(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  } as Response;
}

const requestJira = vi.fn(async (path: { value?: string } | string, init?: { method?: string }) => {
  const url = typeof path === 'string' ? path : String(path?.value ?? path);
  const method = init?.method ?? 'GET';
  if (url.includes('/mypermissions')) {
    if (state.adminPermission === 'error') return responseObj({ error: 'down' }, 500);
    return responseObj({
      permissions: {
        ADMINISTER: { havePermission: state.adminPermission === 'allow' },
        EDIT_ISSUES: { havePermission: state.adminPermission === 'allow' },
        CREATE_ISSUES: { havePermission: state.adminPermission === 'allow' },
      },
    });
  }
  if (method === 'POST' && url === '/rest/api/3/issue') {
    if (!state.issueCreateOk) return responseObj({ errorMessages: ['simulated Jira outage'] }, 500);
    const key = `PROC-${state.issueCounter++}`;
    return responseObj({ id: String(state.issueCounter), key }, 201);
  }
  if (method === 'POST' && url === '/rest/api/3/issueLink') return responseObj({}, 201);
  if (url.includes('/search/jql')) return responseObj({ issues: [], isLast: true });
  return responseObj({}, 404);
});

const requestConfluence = vi.fn(async (path: { value?: string } | string) => {
  const url = typeof path === 'string' ? path : String(path?.value ?? path);
  if (url.startsWith('/wiki/api/v2/pages?')) {
    const idParam = new URLSearchParams(url.split('?')[1] ?? '').get('id') ?? '';
    const ids = idParam.split(',').filter(Boolean);
    return state.visiblePage
      ? responseObj({ results: ids.map((id) => ({ id })) })
      : responseObj({ error: 'denied' }, 403);
  }
  if (url.startsWith('/wiki/api/v2/pages/')) {
    return state.visiblePage ? responseObj({ id: url.split('/').pop() }) : responseObj({}, 404);
  }
  return responseObj({ results: [] });
});

vi.mock('@forge/api', () => ({
  default: {
    asApp: () => ({ requestJira, requestConfluence }),
    asUser: () => ({ requestJira, requestConfluence }),
  },
  route: (strings: TemplateStringsArray, ...vals: unknown[]) => ({
    value: strings.reduce((acc, part, i) => acc + part + (vals[i] ?? ''), ''),
  }),
  assumeTrustedRoute: (value: string) => ({ value }),
}));

vi.mock('@forge/kvs', () => ({
  kvs: {
    get: vi.fn(async (key: string) => {
      if (key === 'siteUrl') return 'https://example.atlassian.net';
      if (key === 'settings') {
        return state.storedSettings;
      }
      return undefined;
    }),
    set: vi.fn(async (key: string, value: unknown) => {
      if (key === 'settings') state.storedSettings = value as Record<string, unknown>;
    }),
  },
}));

async function sqlRows(stmt: string, params: unknown[] = []) {
  const s = stmt.replace(/\s+/g, ' ').trim();
  if (s.startsWith('SELECT id, description, impact_item_id')) {
    return state.tempChanges.filter((c) => c.response_id === Number(params[0]) && c.state === 'open');
  }
  if (s.startsWith('SELECT shortage_key, generic_name, presentation, status, package_ndc')) {
    return state.shortages.filter((x) => x.shortage_key === String(params[0])).slice(0, 1);
  }
  if (s.startsWith('SELECT id, ref_id, title, url, owner_account_id')) {
    return state.impacts.filter((x) => x.id === Number(params[0]) && x.kind === 'page').slice(0, 1);
  }
  if (s.startsWith('SELECT kind, ref_id, title, url, owner_account_id')) {
    return state.impacts.filter((x) => !x.shortage_key || x.shortage_key === String(params[0]));
  }
  if (s.startsWith('SELECT DISTINCT s.generic_name')) {
    return state.activeSiblingNames.map((generic_name) => ({ generic_name }));
  }
  if (s.startsWith('SELECT id, ingredient, jira_issue_key') && s.includes('FROM response')) {
    return state.responses.filter((r) => (r.state ?? 'open') === 'open' && r.jira_issue_key);
  }
  if (s.startsWith('SELECT id, ingredient, jira_issue_key FROM response WHERE shortage_key')) {
    return state.responses.filter((r) => r.shortage_key === String(params[0]) && (r.state ?? 'open') === 'open').slice(0, 1);
  }
  if (s.startsWith('SELECT jira_issue_key FROM owner_task WHERE response_id = ?')) {
    return state.ownerTasks.filter((t) => t.response_id === Number(params[0]) && t.owner_key === String(params[1]));
  }
  if (s.startsWith('SELECT i.shortage_key, i.title, s.generic_name')) {
    return state.impacts
      .filter((i) => i.kind === 'page' && i.ref_id === String(params[0]))
      .map((i) => {
        const sh = state.shortages.find((x) => x.shortage_key === i.shortage_key);
        return {
          shortage_key: i.shortage_key,
          title: i.title,
          generic_name: sh?.generic_name ?? '',
          presentation: sh?.presentation ?? '',
          package_ndc: sh?.package_ndc ?? '',
          status: sh?.status ?? 'Resolved',
          hop: 1,
        };
      });
  }
  if (s.startsWith('SELECT tc.id, tc.response_id, tc.description, tc.state') && s.includes("WHERE tc.state IN ('open', 'reversal_open')")) {
    return state.tempChanges
      .filter((c) => ['open', 'reversal_open'].includes(c.state) && (c.target_page_id === String(params[0]) || c.target_page_id === null))
      .map((c) => {
        const r = state.responses.find((x) => x.id === c.response_id);
        const sh = state.shortages.find((x) => x.shortage_key === r?.shortage_key);
        return {
          ...c,
          shortage_key: r?.shortage_key ?? '',
          ingredient: r?.ingredient ?? '',
          jira_issue_key: r?.jira_issue_key ?? null,
          generic_name: sh?.generic_name ?? null,
          presentation: sh?.presentation ?? null,
          package_ndc: sh?.package_ndc ?? null,
          fda_status: sh?.status ?? null,
        };
      });
  }
  if (s.startsWith('SELECT id, shortage_key, ingredient, jira_issue_key, state') && s.includes('FROM response')) {
    return state.responses.map((r) => ({ ...r, state: r.state ?? 'open' }));
  }
  if (s.startsWith('SELECT tc.id, tc.response_id, tc.description, tc.state') && s.includes('WHERE tc.response_id IN')) {
    return state.tempChanges.map((c) => {
      const r = state.responses.find((x) => x.id === c.response_id);
      const sh = state.shortages.find((x) => x.shortage_key === r?.shortage_key);
      return {
        ...c,
        shortage_key: r?.shortage_key ?? '',
        ingredient: r?.ingredient ?? '',
        jira_issue_key: r?.jira_issue_key ?? null,
        generic_name: sh?.generic_name ?? null,
        presentation: sh?.presentation ?? null,
        package_ndc: sh?.package_ndc ?? null,
        fda_status: sh?.status ?? null,
      };
    });
  }
  return [];
}

vi.mock('../src/storage/schema', () => ({
  runMigrations: vi.fn(async () => []),
  query: vi.fn(async (stmt: string, params: unknown[] = []) => sqlRows(stmt, params)),
  execute: vi.fn(async (stmt: string, params: unknown[] = []) => {
    state.executed.push({ sql: stmt.replace(/\s+/g, ' ').trim(), params });
    const s = stmt.replace(/\s+/g, ' ').trim();
    if (s.startsWith('INSERT IGNORE INTO owner_task')) {
      state.ownerTasks.push({
        response_id: Number(params[0]),
        owner_key: String(params[2]),
        jira_issue_key: String(params[5]),
      });
    }
    if (s.startsWith('UPDATE temporary_change SET reversal_issue_key')) {
      const change = state.tempChanges.find((c) => c.id === Number(params[1]));
      if (change) {
        change.reversal_issue_key = String(params[0]);
        change.state = 'reversal_open';
      }
    }
  }),
  sql: {
    prepare: vi.fn((statement: string) => ({
      bindParams: (...params: unknown[]) => ({
        execute: async () => {
          const normalized = statement.replace(/\s+/g, ' ').trim();
          state.executed.push({ sql: normalized, params });
          if (normalized.startsWith('INSERT INTO temporary_change')) {
            const id = 900 + state.tempChanges.length;
            state.tempChanges.push({
              id,
              response_id: Number(params[0]),
              description: String(params[1]),
              state: 'open',
              reversal_issue_key: null,
              target_page_id: params[3] == null ? null : String(params[3]),
              target_page_title: params[4] == null ? null : String(params[4]),
              target_page_url: params[5] == null ? null : String(params[5]),
              target_owner_account_id: params[6] == null ? null : String(params[6]),
              target_owner_name: params[7] == null ? null : String(params[7]),
            });
            return { rows: [{ insertId: id }] };
          }
          return { rows: [] };
        },
      }),
    })),
  },
}));

import {
  processReversalsForResponse,
  createOwnerTasksForResponse,
  recordTemporaryChange,
} from '../src/respond';
import { getPageNoticeData, assertAdmin } from '../src/resolvers';
import { sanitizeSettingsForClient, saveSettings, DEFAULT_SETTINGS } from '../src/settings';
import { filterVisibleTemporaryChanges } from '../src/permissions';

function seedResolvedResponse() {
  state.shortages.push({
    shortage_key: 'ndc:resolved',
    generic_name: 'Bumetanide Injection',
    presentation: 'Bumetanide 0.25 mg/mL',
    status: 'Resolved',
    package_ndc: '72205-102-07',
  });
  state.responses.push({
    id: 41,
    shortage_key: 'ndc:resolved',
    ingredient: 'Bumetanide Injection',
    jira_issue_key: 'PROC-41',
    state: 'open',
  });
  state.tempChanges.push({
    id: 9,
    response_id: 41,
    description: 'Remove temporary ICU conservation alert',
    state: 'open',
    reversal_issue_key: null,
    target_page_id: '12345',
    target_page_title: 'ICU diuretic protocol',
    target_page_url: '/wiki/spaces/SHOSP/pages/12345',
    target_owner_account_id: 'acct-human',
    target_owner_name: null,
  });
}

describe('audit fixes — reversal processing and owner task scope', () => {
  beforeEach(() => {
    resetState();
    vi.clearAllMocks();
  });

  it('does not mark a response resolved when Jira reversal creation fails, then retries cleanly', async () => {
    seedResolvedResponse();
    state.issueCreateOk = false;
    const errors: string[] = [];
    const opened = await processReversalsForResponse(state.responses[0], 'PROC', errors);
    expect(opened).toBe(0);
    expect(errors).toHaveLength(1);
    expect(state.executed.some((e) => e.sql.includes("SET state = 'resolved'"))).toBe(false);
    expect(state.tempChanges[0].state).toBe('open');

    state.issueCreateOk = true;
    const retryErrors: string[] = [];
    const retryOpened = await processReversalsForResponse(state.responses[0], 'PROC', retryErrors);
    expect(retryOpened).toBe(1);
    expect(state.tempChanges[0].state).toBe('reversal_open');
    expect(state.executed.some((e) => e.sql.includes("SET state = 'resolved'"))).toBe(true);
  });

  it('defers ingredient-wide reversal closure while an active sibling presentation of the exact same ingredient remains', async () => {
    seedResolvedResponse();
    state.activeSiblingNames = ['Bumetanide Injection'];
    const errors: string[] = [];
    const opened = await processReversalsForResponse(state.responses[0], 'PROC', errors);
    expect(opened).toBe(0);
    expect(errors.join(' ')).toContain('active sibling presentation');
    expect(state.executed.some((e) => e.sql.includes("SET state = 'resolved'"))).toBe(false);
    expect(state.issueCounter).toBe(700);
  });

  it('uses target page owner and target page metadata for reversal assignment', async () => {
    seedResolvedResponse();
    const errors: string[] = [];
    await processReversalsForResponse(state.responses[0], 'PROC', errors);
    const issueCall = requestJira.mock.calls.find((c) => String((c[0] as { value?: string }).value ?? c[0]) === '/rest/api/3/issue');
    const body = JSON.parse(String((issueCall?.[1] as { body?: string }).body));
    expect(body.fields.assignee).toEqual({ accountId: 'acct-human' });
    expect(JSON.stringify(body.fields.description)).toContain('ICU diuretic protocol');
  });

  it('binds a temporary change to the selected impact page and owner metadata', async () => {
    state.impacts.push({
      id: 321,
      shortage_key: 'ndc:active',
      kind: 'page',
      ref_id: '555',
      title: 'RSI order set',
      url: '/wiki/pages/555',
      owner_account_id: 'acct-human',
      owner_name: 'Dr. Jane Doe',
      team_name: null,
    });
    const rec = await recordTemporaryChange(88, 'Switch to alternate airway stock layout', 321);
    expect(rec.id).toBeGreaterThan(0);
    const stored = state.tempChanges.find((c) => c.id === rec.id);
    expect(stored?.target_page_id).toBe('555');
    expect(stored?.target_page_title).toBe('RSI order set');
    expect(stored?.target_owner_account_id).toBe('acct-human');
    expect(stored?.target_owner_name).toBe('Dr. Jane Doe');
    expect(state.executed.some((e) => e.sql.includes('UPDATE response SET reversal_needed = 1'))).toBe(true);
  });

  it('scopes owner-task idempotency to response_id so a later episode creates a fresh task', async () => {
    state.shortages.push({
      shortage_key: 'ndc:active',
      generic_name: 'Rocuronium Bromide Injection',
      presentation: 'Rocuronium 100 mg/10 mL',
      status: 'Current',
      package_ndc: '66794-229-41',
    });
    state.responses.push({
      id: 88,
      shortage_key: 'ndc:active',
      ingredient: 'Rocuronium Bromide Injection',
      jira_issue_key: 'PROC-88',
      state: 'open',
    });
    state.impacts.push({
      shortage_key: 'ndc:active',
      kind: 'page',
      ref_id: '555',
      title: 'RSI order set',
      url: '/wiki/pages/555',
      owner_account_id: 'acct-human',
      owner_name: 'Dr. Jane Doe',
      team_name: null,
    });
    state.ownerTasks.push({ response_id: 77, owner_key: 'acct:acct-human', jira_issue_key: 'PROC-77' });

    const out = await createOwnerTasksForResponse('ndc:active');
    expect(out.error).toBeUndefined();
    expect(out.created).toHaveLength(1);
    expect(state.ownerTasks.some((t) => t.response_id === 88 && t.owner_key === 'acct:acct-human')).toBe(true);
  });
});

describe('audit fixes — page notice, permissions, and settings sanitization', () => {
  beforeEach(() => {
    resetState();
    vi.clearAllMocks();
  });

  it('keeps a page notice as reversal pending after FDA resolution until the temporary change is reversed', async () => {
    seedResolvedResponse();
    state.tempChanges[0].target_page_id = null;
    state.impacts.push({
      shortage_key: 'ndc:resolved',
      kind: 'page',
      ref_id: '12345',
      title: 'ICU diuretic protocol',
      url: '/wiki/spaces/SHOSP/pages/12345',
      owner_account_id: 'acct-human',
      owner_name: 'Dr. Jane Doe',
      team_name: null,
    });

    const notice = await getPageNoticeData('12345');
    expect(notice.affected).toBe(true);
    if (notice.affected) {
      expect(notice.hasActiveShortage).toBe(false);
      expect(notice.reversalPending).toBe(true);
      expect(notice.openTemporaryChanges).toHaveLength(1);
      expect(notice.responseWorkItem).toBe('PROC-41');
    }

    state.tempChanges[0].state = 'reversed';
    const cleared = await getPageNoticeData('12345');
    expect(cleared.affected).toBe(false);
  });

  it('links the current open response rather than a resolved historical response for the same ingredient', async () => {
    state.shortages.push({
      shortage_key: 'ndc:active',
      generic_name: 'Cefazolin in Dextrose Injection',
      presentation: 'Cefazolin 2 g',
      status: 'Current',
      package_ndc: '00000-000-00',
    });
    state.impacts.push({
      shortage_key: 'ndc:active',
      kind: 'page',
      ref_id: '555',
      title: 'Cefazolin surgical prophylaxis protocol',
      url: '/wiki/pages/555',
      owner_account_id: null,
      owner_name: null,
      team_name: null,
    });
    state.responses.push(
      {
        id: 10,
        shortage_key: 'ndc:old',
        ingredient: 'Cefazolin in Dextrose Injection',
        jira_issue_key: 'PROC-10',
        state: 'resolved',
      },
      {
        id: 11,
        shortage_key: 'ndc:active',
        ingredient: 'Cefazolin in Dextrose Injection',
        jira_issue_key: 'PROC-11',
        state: 'open',
      },
    );
    const notice = await getPageNoticeData('555');
    expect(notice.affected).toBe(true);
    if (notice.affected) expect(notice.responseWorkItem).toBe('PROC-11');
  });

  it('denies the page notice to viewers who cannot read the Confluence page', async () => {
    seedResolvedResponse();
    state.visiblePage = false;
    const notice = await getPageNoticeData('12345');
    expect(notice.affected).toBe(false);
  });

  it('allows only explicit diagnostic callers to bypass the page permission check', async () => {
    seedResolvedResponse();
    state.visiblePage = false;
    const notice = await getPageNoticeData('12345', { skipPermissionCheck: true });
    expect(notice.affected).toBe(true);
    if (notice.affected) expect(notice.reversalPending).toBe(true);
  });

  it('filters target page metadata on temporary changes fail-closed by viewer permission', async () => {
    const changes = [
      { id: 1, target_page_id: '555', target_page_title: 'Restricted protocol' },
      { id: 2, target_page_id: null, target_page_title: null },
    ];
    state.visiblePage = true;
    await expect(filterVisibleTemporaryChanges(changes)).resolves.toHaveLength(2);
    state.visiblePage = false;
    const filtered = await filterVisibleTemporaryChanges(changes);
    expect(filtered).toHaveLength(1);
    expect(filtered[0].id).toBe(2);
    state.visiblePage = true;
  });

  it('assertAdmin fails closed on HTTP errors and indeterminate permissions', async () => {
    state.adminPermission = 'error';
    await expect(assertAdmin()).rejects.toThrow(/Admin permission/);
    state.adminPermission = 'deny';
    await expect(assertAdmin()).rejects.toThrow(/Admin permission/);
    state.adminPermission = 'allow';
    await expect(assertAdmin()).resolves.toBeUndefined();
  });



  it('saveSettings preserves a stored openfdaApiKey on unrelated or empty patches and clears only explicitly', async () => {
    state.storedSettings.openfdaApiKey = 'secret-value';
    const unrelated = await saveSettings({ autoCreateResponses: false });
    expect(unrelated.openfdaApiKey).toBe('secret-value');

    const emptyPatch = await saveSettings({ openfdaApiKey: '' });
    expect(emptyPatch.openfdaApiKey).toBe('secret-value');

    const cleared = await saveSettings({ clearOpenfdaApiKey: true });
    expect(cleared.openfdaApiKey).toBeUndefined();
    expect(state.storedSettings.openfdaApiKey).toBeUndefined();
  });

  it('sanitizeSettingsForClient is idempotent when applied to an already sanitized object', () => {
    const once = sanitizeSettingsForClient({ ...DEFAULT_SETTINGS, openfdaApiKey: 'fda-secret' });
    const twice = sanitizeSettingsForClient(once);
    expect(twice.hasOpenfdaApiKey).toBe(true);
    expect('openfdaApiKey' in twice).toBe(false);
  });

  it('sanitizeSettingsForClient strips openfdaApiKey and exposes only hasOpenfdaApiKey', () => {
    const clean = sanitizeSettingsForClient({
      clinicalSpaceKeys: ['SHOSP'],
      responseProjectKey: 'PROC',
      autoCreateResponses: true,
      setupComplete: true,
      openfdaApiKey: 'secret-value',
    });
    expect(clean.hasOpenfdaApiKey).toBe(true);
    expect('openfdaApiKey' in clean).toBe(false);
    expect(JSON.stringify(clean)).not.toContain('secret-value');
  });
});
