import { describe, it, expect, vi, beforeEach } from 'vitest';

function resp(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as Response;
}

const state = {
  spaces: new Map<string, { id: string; key: string; homepageId?: string; description?: string }>(),
  existingPages: [] as {
    id: string;
    title: string;
    version: number;
    body: string;
  }[],
  putPageIds: [] as string[],
  deletePageIds: [] as string[],
  createdSpaceKeys: [] as string[],
  createdPageIds: [] as string[],
  failDeleteIds: new Set<string>(),
  nextPageId: 1000,
  nextInsertId: 50,
  kvsData: new Map<string, unknown>(),
};

function reset() {
  state.spaces = new Map([
    ['SHOSP', { id: 'space-shosp', key: 'SHOSP', homepageId: 'home-1', description: '[shortfall-sample-space] created by Shortfall' }],
  ]);
  state.existingPages = [];
  state.putPageIds = [];
  state.deletePageIds = [];
  state.createdSpaceKeys = [];
  state.createdPageIds = [];
  state.failDeleteIds = new Set();
  state.nextPageId = 1000;
  state.nextInsertId = 50;
  state.kvsData = new Map();
}

const requestConfluence = vi.fn(async (
  path: { value?: string } | string,
  init?: { method?: string; body?: string },
) => {
  const url = typeof path === 'string' ? path : String(path?.value ?? path);
  const method = init?.method ?? 'GET';

  if (method === 'POST' && url === '/wiki/rest/api/space') {
    const body = JSON.parse(init?.body ?? '{}') as { key: string };
    state.createdSpaceKeys.push(body.key);
    const id = `space-${body.key.toLowerCase()}`;
    state.spaces.set(body.key, { id, key: body.key, homepageId: `home-${body.key}` });
    return resp({ id, key: body.key, homepage: { id: `home-${body.key}` } }, 201);
  }

  if (method === 'GET' && url.startsWith('/wiki/api/v2/spaces?keys=')) {
    const key = new URLSearchParams(url.split('?')[1] ?? '').get('keys') ?? '';
    const space = state.spaces.get(key);
    return resp({
      results: space
        ? [{
            id: space.id,
            key: space.key,
            homepageId: space.homepageId,
            description: { plain: { value: space.description ?? '' } },
          }]
        : [],
    });
  }

  const pagesInSpaceMatch = url.match(/^\/wiki\/api\/v2\/spaces\/([^/]+)\/pages/);
  if (method === 'GET' && pagesInSpaceMatch) {
    return resp({
      results: state.existingPages.map((p) => ({
        id: p.id,
        title: p.title,
        status: 'current',
        version: { number: p.version },
        body: { storage: { value: p.body } },
      })),
      _links: {},
    });
  }

  if (method === 'POST' && url === '/wiki/api/v2/pages') {
    const body = JSON.parse(init?.body ?? '{}') as { title: string };
    const id = String(state.nextPageId++);
    state.createdPageIds.push(id);
    state.existingPages.push({ id, title: body.title, version: 1, body: '<!-- shortfall-sample-page -->' });
    return resp({ id }, 201);
  }

  const pageMatch = url.match(/^\/wiki\/api\/v2\/pages\/([^/?]+)/);
  if (pageMatch) {
    const id = pageMatch[1];
    if (method === 'GET') return resp({ id, title: 'Sample Hospital Home', version: { number: 1 } });
    if (method === 'PUT') {
      state.putPageIds.push(id);
      return resp({ id });
    }
    if (method === 'DELETE') {
      state.deletePageIds.push(id);
      if (state.failDeleteIds.has(id)) return resp({ error: 'delete failed' }, 500);
      return resp({}, 204);
    }
  }

  if (url.includes('/content/search')) return resp({ results: [] });
  return resp({}, 404);
});

vi.mock('@forge/api', () => ({
  default: {
    asApp: () => ({ requestConfluence, requestJira: vi.fn(async () => resp({ issues: [] })) }),
    asUser: () => ({ requestConfluence, requestJira: vi.fn(async () => resp({ issues: [] })) }),
  },
  route: (strings: TemplateStringsArray, ...vals: unknown[]) => ({
    value: strings.reduce((acc, part, i) => acc + part + (vals[i] ?? ''), ''),
  }),
  assumeTrustedRoute: (value: string) => ({ value }),
}));

vi.mock('@forge/kvs', () => ({
  kvs: {
    get: vi.fn(async (key: string) => state.kvsData.get(key)),
    set: vi.fn(async (key: string, value: unknown) => {
      state.kvsData.set(key, value);
    }),
    delete: vi.fn(async (key: string) => {
      state.kvsData.delete(key);
    }),
  },
}));

vi.mock('../src/rxnav', () => ({
  RxNavClient: class {
    async nameToRxcui() { return null; }
    async ingredientsForRxcui() { return []; }
  },
  mapWithConcurrency: async <T, R>(items: T[], _n: number, fn: (item: T) => Promise<R>) => {
    const out: R[] = [];
    for (const item of items) out.push(await fn(item));
    return out;
  },
}));

vi.mock('../src/storage/schema', () => ({
  runMigrations: vi.fn(async () => []),
  query: vi.fn(async () => []),
  execute: vi.fn(async () => undefined),
  sql: {
    prepare: () => ({
      bindParams: () => ({
        execute: async () => ({ rows: [{ insertId: state.nextInsertId++ }] }),
      }),
    }),
  },
}));

import { loadSampleHospital, removeSampleHospital } from '../src/sample';

describe('sample hospital protection audit fixes', () => {
  beforeEach(() => {
    reset();
    vi.clearAllMocks();
  });

  it('never overwrites a pre-existing non-sample page with the same title', async () => {
    state.existingPages.push({
      id: '9001',
      title: 'Orthopedic arthroplasty admission order set',
      version: 7,
      body: '<p>Real hospital-owned orthopedic content. Do not overwrite.</p>',
    });

    const out = await loadSampleHospital();
    expect(out.warnings?.join(' ')).toContain('Skipped pre-existing page "Orthopedic arthroplasty admission order set"');
    expect(state.putPageIds).not.toContain('9001');

    const refs = state.kvsData.get('sampleHospital') as { createdPageIds?: string[]; pageIds?: string[] };
    expect(refs.createdPageIds ?? []).not.toContain('9001');
    expect(refs.pageIds ?? []).not.toContain('9001');
  });

  it('uses SHOSPDEMO instead of writing into a real pre-existing SHOSP space', async () => {
    state.spaces.set('SHOSP', {
      id: 'space-shosp',
      key: 'SHOSP',
      homepageId: 'home-real',
      description: 'Real hospital clinical space',
    });
    const out = await loadSampleHospital();
    expect(out.spaceKey).toBe('SHOSPDEMO');
    expect(state.createdSpaceKeys).toContain('SHOSPDEMO');
    expect(state.putPageIds).not.toContain('home-real');

    // A later run must keep using the app-created demo space; createdSpace=true
    // must never be reinterpreted as ownership of the real SHOSP space.
    const second = await loadSampleHospital();
    expect(second.spaceKey).toBe('SHOSPDEMO');
    expect(state.putPageIds).not.toContain('home-real');
  });

  it('deletes only recorded sample pages and retains failed deletions for retry', async () => {
    state.existingPages.push({
      id: '9001',
      title: 'Orthopedic arthroplasty admission order set',
      version: 7,
      body: '<p>Real hospital-owned orthopedic content. Do not overwrite.</p>',
    });
    await loadSampleHospital();
    const refsAfterLoad = state.kvsData.get('sampleHospital') as { createdPageIds: string[] };
    expect(refsAfterLoad.createdPageIds.length).toBeGreaterThan(0);
    const failedId = refsAfterLoad.createdPageIds[0];
    state.failDeleteIds.add(failedId);

    const firstRemove = await removeSampleHospital();
    expect(firstRemove.warnings?.join(' ')).toContain(`delete page ${failedId}`);
    expect(state.deletePageIds).not.toContain('9001');

    const refsAfterFailedRemove = state.kvsData.get('sampleHospital') as { createdPageIds: string[] };
    expect(refsAfterFailedRemove.createdPageIds).toEqual([failedId]);

    state.deletePageIds = [];
    state.failDeleteIds.delete(failedId);
    await removeSampleHospital();
    expect(state.deletePageIds).toEqual([failedId]);
    const refsFinal = state.kvsData.get('sampleHospital') as { createdPageIds: string[] };
    expect(refsFinal.createdPageIds).toEqual([]);
  });
});
