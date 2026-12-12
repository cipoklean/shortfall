import { describe, it, expect, vi, beforeEach } from 'vitest';
import { OPENFDA_DISCLAIMER } from '../src/types';

interface MockActionState {
  reversalRows: {
    change_id: number;
    description: string;
    change_state: string;
    reversal_issue_key: string | null;
    jira_issue_key: string | null;
    shortage_key: string;
    generic_name: string | null;
    package_ndc: string | null;
    ingredient: string | null;
    fda_status: string | null;
    target_page_id?: string | null;
    target_page_title?: string | null;
    target_page_url?: string | null;
    target_owner_name?: string | null;
  }[];
  impactPages: {
    kind: string;
    ref_id: string;
    shortage_key: string;
    title: string;
    url: string;
    owner_name: string | null;
    team_name: string | null;
  }[];
  pastResponseRows: {
    shortage_key: string;
    ingredient: string;
    jira_issue_key: string | null;
    state: string;
    opened_at: string;
    resolved_at: string;
    decision_summary: string | null;
    decision_approved_by?: string | null;
    decision_approved_at?: string | null;
    decision_source_title?: string | null;
    decision_source_url?: string | null;
  }[];
}

const mockActionState: MockActionState = {
  reversalRows: [],
  impactPages: [],
  pastResponseRows: [],
};

vi.mock('@forge/kvs', () => ({
  kvs: {
    get: vi.fn(async (key: string) => {
      if (key === 'siteUrl') return 'https://one-atlas-ojjg.atlassian.net';
      return undefined;
    }),
    set: vi.fn(async () => undefined),
  },
}));

vi.mock('../src/graph', () => ({
  probeGraph: vi.fn(async () => ({ available: true, missingScopes: [] })),
}));

const visibleConfluenceIds = new Set<string>(['7307265', '88001']);

const requestConfluenceMock = vi.fn(async (path: { value?: string } | string) => {
  const url = typeof path === 'string' ? path : String(path?.value ?? path);
  const idParam = new URLSearchParams(url.split('?')[1] ?? '').get('id') ?? '';
  const ids = idParam.split(',').map(decodeURIComponent).filter(Boolean);
  return {
    ok: true,
    status: 200,
    json: async () => ({
      results: ids
        .filter((id) => visibleConfluenceIds.has(id))
        .map((id) => ({ id })),
    }),
  };
});

vi.mock('@forge/api', () => ({
  default: {
    asUser: () => ({
      requestConfluence: requestConfluenceMock,
      requestJira: vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ issues: [], isLast: true }),
      })),
    }),
  },
  route: (strings: TemplateStringsArray, ...vals: unknown[]) => ({
    value: strings.reduce((acc, part, i) => acc + part + (vals[i] ?? ''), ''),
  }),
  assumeTrustedRoute: (value: string) => ({ value }),
}));

vi.mock('../src/storage/schema', () => ({
  runMigrations: vi.fn(async () => []),
  query: vi.fn(async (stmt: string) => {
    const s = stmt.replace(/\s+/g, ' ').trim();
    if (s.startsWith('SELECT tc.id AS change_id')) {
      return mockActionState.reversalRows;
    }
    if (s.includes('FROM impact_item') && (s.includes("kind = 'page'") || s.startsWith('SELECT kind, ref_id, title, url'))) {
      return mockActionState.impactPages;
    }
    if (s.startsWith('SELECT shortage_key, ingredient, jira_issue_key, state')) {
      return mockActionState.pastResponseRows;
    }
    return [];
  }),
  execute: vi.fn(async () => undefined),
}));

import {
  actionGetReversalChecklist,
  actionGetShortageImpact,
  actionGetPastResponses,
  formatReversalStatusLabel,
  isPlaceholderJiraKey,
} from '../src/actions';

describe('Rovo actions — reversal checklist & placeholder-key hygiene', () => {
  beforeEach(() => {
    requestConfluenceMock.mockClear();
    visibleConfluenceIds.add('7307265');
    visibleConfluenceIds.add('88001');
    mockActionState.reversalRows = [
      {
        change_id: 1,
        description: 'Remove temporary IV bumetanide vial conservation alert from ICU diuretic order set',
        change_state: 'reversal_open',
        reversal_issue_key: 'PROC-404',
        jira_issue_key: 'SAMPLE-REV-BUM',
        shortage_key: 'ndc:72205010207',
        generic_name: 'Bumetanide Injection',
        package_ndc: '72205-102-07',
        ingredient: 'Bumetanide Injection',
        fda_status: 'Resolved',
      },
    ];
    mockActionState.impactPages = [
      {
        kind: 'page',
        ref_id: '7307265',
        shortage_key: 'ndc:72205010207',
        title: 'ICU diuretic protocol — loop diuretic infusions',
        url: '/wiki/spaces/SHOSP/pages/7307265',
        owner_name: 'aghazie david',
        team_name: null,
      },
      {
        kind: 'page',
        ref_id: '999999',
        shortage_key: 'ndc:72205010207',
        title: 'Restricted endocrine protocol',
        url: '/wiki/spaces/SECRET/pages/999999',
        owner_name: 'Restricted Owner',
        team_name: null,
      },
    ];
    mockActionState.pastResponseRows = [
      {
        shortage_key: 'sample-hist:cefazolin-2025',
        ingredient: 'Cefazolin in Dextrose Injection',
        jira_issue_key: 'HIST-2025-CEF',
        state: 'resolved',
        opened_at: '2025-09-10 09:00:00',
        resolved_at: '2025-11-18 14:30:00',
        decision_summary: '2025-09 P&T decision: Conserved premix 2 g bags for OR surgical prophylaxis.',
        decision_approved_by: 'Dr. Approver',
        decision_approved_at: '2025-09-10 10:00:00',
        decision_source_title: 'P&T minutes — 2025-09 cefazolin',
        decision_source_url: '/wiki/spaces/SHOSP/pages/88001',
      },
      {
        shortage_key: 'ndc:combo',
        ingredient: 'Bupivacaine Hydrochloride and Epinephrine Injection',
        jira_issue_key: 'PROC-88',
        state: 'resolved',
        opened_at: '2025-09-10 09:00:00',
        resolved_at: '2025-11-18 14:30:00',
        decision_summary: 'Combination record must not match a single-ingredient query.',
      },
      {
        shortage_key: 'ndc:open',
        ingredient: 'Cefazolin in Dextrose Injection',
        jira_issue_key: 'PROC-89',
        state: 'open',
        opened_at: '2026-01-10 09:00:00',
        resolved_at: '',
        decision_summary: 'Still-open response must not be returned as past history.',
      },
    ];
  });

  it('identifies placeholder Jira keys and maps reversal status enums to human labels', () => {
    expect(isPlaceholderJiraKey('SAMPLE-REV-BUM')).toBe(true);
    expect(isPlaceholderJiraKey('HIST-2025-CEF')).toBe(true);
    expect(isPlaceholderJiraKey('PROC-404')).toBe(false);

    expect(formatReversalStatusLabel('reversal_open', 'Resolved')).toBe('Reversal in progress');
    expect(formatReversalStatusLabel('open', 'Resolved')).toBe('Reversal due');
    expect(formatReversalStatusLabel('reversed', 'Resolved')).toBe('Reversed');
  });

  it('actionGetReversalChecklist omits SAMPLE-REV-BUM, uses human status label, returns full checklist with owner & source page, and links openFDA', async () => {
    const out = await actionGetReversalChecklist({});
    const serialized = JSON.stringify(out);

    // 1. Never return placeholder Jira keys anywhere in action output.
    expect(serialized).not.toContain('SAMPLE-REV-BUM');
    // 2. Never expose raw enum `reversal_open` — use human label "Reversal in progress".
    expect(serialized).not.toContain('reversal_open');

    expect(out.items).toHaveLength(1);
    const item = out.items[0] as Record<string, unknown>;
    expect(item.status).toBe('Reversal in progress');
    expect(item.reversalWorkItem).toBe('PROC-404');
    expect(item.reversalWorkItemUrl).toBe('https://one-atlas-ojjg.atlassian.net/browse/PROC-404');
    expect('responseWorkItem' in item).toBe(false);
    expect(item.isSampleData).toBe(true);
    expect(String(item.sourceAttribution)).toContain('Sample hospital demonstration data');
    expect(item.sourcePage).toEqual({
      title: 'ICU diuretic protocol — loop diuretic infusions',
      url: 'https://one-atlas-ojjg.atlassian.net/wiki/spaces/SHOSP/pages/7307265',
      owner: 'aghazie david',
    });

    // 3. Actionable reversal checklist with owner, source page, and PROC-404 closure step.
    const checklist = item.checklist as {
      step: string;
      owner: string;
      sourcePage?: { title: string; url: string };
      jiraTask?: string;
    }[];
    expect(checklist.length).toBeGreaterThanOrEqual(4);
    for (const step of checklist) {
      expect(step.owner).toBe('aghazie david');
      expect(step.sourcePage?.title).toBe('ICU diuretic protocol — loop diuretic infusions');
      expect(step.sourcePage?.url).toBe(
        'https://one-atlas-ojjg.atlassian.net/wiki/spaces/SHOSP/pages/7307265',
      );
    }
    expect(checklist.some((s) => s.step.includes('PROC-404') && s.jiraTask === 'PROC-404')).toBe(
      true,
    );

    // 4. openFDA source link and verbatim disclaimer present.
    expect(String(item.openFdaRecordUrl)).toContain(
      'https://api.fda.gov/drug/shortages.json?search=package_ndc:',
    );
    expect(item.fdaDatabaseUrl).toBe('https://dps.fda.gov/drugshortages');
    expect(out.openFdaSources).toHaveLength(1);
    expect(out.disclaimer).toBe(OPENFDA_DISCLAIMER);
  });

  it('actionGetPastResponses never leaks placeholder HIST-2025-CEF as a Jira link', async () => {
    const out = await actionGetPastResponses({ inputs: { ingredient: 'cefazolin' } });
    const serialized = JSON.stringify(out);
    expect(serialized).not.toContain('HIST-2025-CEF');
    expect(serialized).not.toContain('/browse/HIST-');
    expect('responses' in out && Array.isArray(out.responses) && out.responses[0]).toMatchObject({
      isSampleData: true,
      status: 'Resolved',
      decisionApprovedBy: 'Dr. Approver',
      decisionSourceTitle: 'P&T minutes — 2025-09 cefazolin',
    });
    expect(out.responses).toHaveLength(1);
  });

  it('actionGetPastResponses excludes combination ingredients and still-open responses by exact signature', async () => {
    const out = await actionGetPastResponses({ inputs: { ingredient: 'cefazolin in dextrose injection' } });
    expect(out.responses).toHaveLength(1);
    expect(JSON.stringify(out)).not.toContain('PROC-88');
    expect(JSON.stringify(out)).not.toContain('PROC-89');
  });

  it('viewer permission filtering excludes restricted pages from the reversal checklist', async () => {
    visibleConfluenceIds.delete('7307265');
    const out = await actionGetReversalChecklist({});
    const item = out.items[0] as Record<string, unknown>;
    expect(item.sourcePage).toBeUndefined();
    visibleConfluenceIds.add('7307265');
  });


  it('uses literal commas in batched Confluence page ID permission URLs', async () => {
    await actionGetShortageImpact({ inputs: { shortageId: 'ndc:72205010207' } });
    const urls = requestConfluenceMock.mock.calls.map(([path]) =>
      String(typeof path === 'string' ? path : (path as { value?: string })?.value ?? path),
    );
    const batchUrl = urls.find((url) => url.startsWith('/wiki/api/v2/pages?id='));
    expect(batchUrl).toBeTruthy();
    expect(batchUrl).toContain('7307265,999999');
    expect(batchUrl).not.toContain('%2C');
  });

  it('prefers a bound target page and owner in the reversal checklist', async () => {
    mockActionState.reversalRows[0] = {
      ...mockActionState.reversalRows[0],
      target_page_id: '7307265',
      target_page_title: 'ICU bumetanide conservation order set',
      target_page_url: '/wiki/spaces/SHOSP/pages/7307265',
      target_owner_name: 'Target Page Owner',
    };
    const out = await actionGetReversalChecklist({});
    const item = out.items[0] as Record<string, unknown>;
    expect(item.sourcePage).toEqual({
      title: 'ICU bumetanide conservation order set',
      url: 'https://one-atlas-ojjg.atlassian.net/wiki/spaces/SHOSP/pages/7307265',
      owner: 'Target Page Owner',
    });
    const checklist = item.checklist as { owner: string; sourcePage?: { title: string } }[];
    expect(checklist[0].owner).toBe('Target Page Owner');
    expect(checklist[0].sourcePage?.title).toBe('ICU bumetanide conservation order set');
  });

  it('hides a temporary change entirely when its bound target page is restricted', async () => {
    mockActionState.reversalRows[0] = {
      ...mockActionState.reversalRows[0],
      target_page_id: '7307265',
      target_page_title: 'Restricted ICU page',
      target_page_url: '/wiki/spaces/SECRET/pages/7307265',
      target_owner_name: 'Restricted Target Owner',
    };
    visibleConfluenceIds.delete('7307265');
    const out = await actionGetReversalChecklist({});
    expect(out.items).toEqual([]);
    expect(JSON.stringify(out)).not.toContain('Restricted ICU page');
    expect(JSON.stringify(out)).not.toContain('Restricted Target Owner');
  });

  it('viewer permission filtering includes allowed pages and excludes restricted pages from shortage impact', async () => {
    const out = await actionGetShortageImpact({ inputs: { shortageId: 'ndc:72205010207' } });
    const refs = (out.impact as { ref: string }[]).map((i) => i.ref);
    expect(refs).toContain('7307265');
    expect(refs).not.toContain('999999');
    expect(JSON.stringify(out)).not.toContain('Restricted endocrine protocol');

    visibleConfluenceIds.delete('7307265');
    const restrictedOut = await actionGetShortageImpact({ inputs: { shortageId: 'ndc:72205010207' } });
    expect(restrictedOut.impact).toEqual([]);
    visibleConfluenceIds.add('7307265');
  });
});
