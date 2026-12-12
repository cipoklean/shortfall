import { describe, it, expect, vi, beforeEach } from 'vitest';

const state = {
  clinicalSpaceKeys: ['SHOSP'] as string[],
  activeImpact: [] as {
    id: number;
    shortage_key: string;
    kind: string;
    ref_id: string;
    title: string | null;
    space_key: string | null;
    owner_name: string | null;
    hop: number;
  }[],
  executed: [] as { sql: string; params: unknown[] }[],
  failSecondPage: false,
  pageCalls: [] as string[],
  cqlCalls: 0,
};

function reset() {
  state.clinicalSpaceKeys = ['SHOSP'];
  state.activeImpact = [];
  state.executed = [];
  state.failSecondPage = false;
  state.pageCalls = [];
  state.cqlCalls = 0;
}

function resp(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as Response;
}

function page(id: number, mention = false) {
  return {
    id: String(id),
    title: mention ? 'Cefazolin surgical prophylaxis protocol' : `Protocol ${id}`,
    status: 'current',
    ownerId: 'acct-human',
    version: { authorId: 'acct-human' },
    _links: { webui: `/spaces/SHOSP/pages/${id}` },
    body: { storage: { value: mention ? '<p>cefazolin injection protocol</p>' : '<p>unrelated medication text</p>' } },
  };
}

const requestConfluence = vi.fn(async (path: { value?: string } | string) => {
  const url = typeof path === 'string' ? path : String(path?.value ?? path);
  if (url.startsWith('/wiki/api/v2/spaces?keys=')) {
    return resp({ results: [{ id: 'space-1', key: 'SHOSP', homepageId: 'home' }] });
  }
  if (url.startsWith('/wiki/api/v2/spaces/space-1/pages')) {
    state.pageCalls.push(url);
    const cursor = new URLSearchParams(url.split('?')[1] ?? '').get('cursor');
    if (!cursor) {
      return resp({
        results: [page(101, true), ...Array.from({ length: 99 }, (_, i) => page(200 + i))],
        _links: { next: '/wiki/api/v2/spaces/space-1/pages?cursor=abc123' },
      });
    }
    if (state.failSecondPage) return resp({ error: 'temporary failure' }, 500);
    return resp({ results: [page(301)], _links: {} });
  }
  if (url.startsWith('/wiki/rest/api/user')) {
    return resp({ displayName: 'Dr. Jane Doe', accountType: 'atlassian' });
  }
  if (url.includes('/content/search')) {
    state.cqlCalls++;
    return resp({ results: [] });
  }
  return resp({}, 404);
});

const requestJira = vi.fn(async () => resp({ issues: [], isLast: true }));

vi.mock('@forge/api', () => ({
  default: {
    asApp: () => ({ requestConfluence, requestJira }),
    asUser: () => ({ requestConfluence, requestJira }),
  },
  route: (strings: TemplateStringsArray, ...vals: unknown[]) => ({
    value: strings.reduce((acc, part, i) => acc + part + (vals[i] ?? ''), ''),
  }),
  assumeTrustedRoute: (value: string) => ({ value }),
}));

vi.mock('@forge/kvs', () => ({
  kvs: {
    get: vi.fn(async (key: string) => {
      if (key === 'settings') {
        return {
          clinicalSpaceKeys: state.clinicalSpaceKeys,
          responseProjectKey: 'PROC',
          autoCreateResponses: false,
          setupComplete: true,
        };
      }
      return undefined;
    }),
    set: vi.fn(async () => undefined),
  },
}));

vi.mock('../src/graph', () => ({
  probeGraph: vi.fn(async () => ({ available: true, missingScopes: [] })),
}));

vi.mock('../src/storage/schema', () => ({
  runMigrations: vi.fn(async () => []),
  query: vi.fn(async (stmt: string) => {
    const s = stmt.replace(/\s+/g, ' ').trim();
    if (s.startsWith('SELECT id, shortage_key, kind, ref_id, title, space_key')) return state.activeImpact;
    if (s.startsWith('SELECT jira_issue_key FROM response')) return [];
    if (s.startsWith('SELECT DISTINCT s.shortage_key')) {
      return [{
        shortage_key: 'ndc:cef',
        generic_name: 'Cefazolin in Dextrose Injection',
        openfda_json: '{}',
      }];
    }
    return [];
  }),
  execute: vi.fn(async (stmt: string, params: unknown[] = []) => {
    state.executed.push({ sql: stmt.replace(/\s+/g, ' ').trim(), params });
  }),
  sql: { prepare: vi.fn() },
}));

import { runImpactMapping } from '../src/impact';

describe('impact audit fixes', () => {
  beforeEach(() => {
    reset();
    vi.clearAllMocks();
  });

  it('follows Confluence v2 cursor pagination beyond the first batch and does not need CQL after a complete scan', async () => {
    const out = await runImpactMapping(new Set(['ndc:cef']), { impactDone: 0, impactTotal: 0 });
    expect(state.pageCalls.length).toBe(2);
    expect(state.pageCalls[1]).toContain('cursor=abc123');
    expect(state.cqlCalls).toBe(0);
    expect(out.pages).toBe(1);
    const insert = state.executed.find((e) => e.sql.startsWith('INSERT INTO impact_item'));
    expect(insert).toBeTruthy();
    expect(insert?.params).toContain('101');
  });

  it('prunes stale page mentions only after a complete scan', async () => {
    state.activeImpact.push({
      id: 77,
      shortage_key: 'ndc:cef',
      kind: 'page',
      ref_id: '999',
      title: 'Stale mention',
      space_key: 'SHOSP',
      owner_name: null,
      hop: 1,
    });
    await runImpactMapping(new Set(['ndc:cef']), { impactDone: 0, impactTotal: 0 });
    expect(state.executed.some((e) => e.sql.startsWith('DELETE FROM impact_item WHERE id IN') && e.params.includes(77))).toBe(true);

    reset();
    vi.clearAllMocks();
    state.failSecondPage = true;
    state.activeImpact.push({
      id: 77,
      shortage_key: 'ndc:cef',
      kind: 'page',
      ref_id: '999',
      title: 'Stale mention',
      space_key: 'SHOSP',
      owner_name: null,
      hop: 1,
    });
    await runImpactMapping(new Set(['ndc:cef']), { impactDone: 0, impactTotal: 0 });
    expect(state.executed.some((e) => e.sql.startsWith('DELETE FROM impact_item WHERE id IN') && e.params.includes(77))).toBe(false);
  });

  it('refuses site-wide CQL when no clinical spaces are configured and records a reduced-mode note', async () => {
    state.clinicalSpaceKeys = [];
    const out = await runImpactMapping(new Set(['ndc:cef']), { impactDone: 0, impactTotal: 0 });
    expect(state.cqlCalls).toBe(0);
    expect(out.reducedMode).toBe(true);
    expect(out.missing.join(' ')).toContain('No clinical Confluence spaces selected');
  });
});
