import { describe, expect, it, vi } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { buildSearchDocument, type SearchDocument } from '../search/document.js';
import { ValidationError } from '../shared/validation.js';
import {
  CATALOGUE_IMPORTED_AT_KEY,
  createPrismaCatalogueService,
  type CatalogueReadClient,
} from './catalogueService.js';
import { ToolError } from './errors.js';
import { createTools, type ToolResult } from './tools.js';

const DAY_MS = 24 * 60 * 60 * 1000;

interface RawCall {
  sql: string;
  values: unknown[];
}

interface FakeOptions {
  raw?: (call: RawCall) => unknown;
  findUnique?: (args: any) => unknown;
  findMany?: (args: any) => unknown;
  count?: (args?: any) => unknown;
  companyFindMany?: (args: any) => unknown;
  appSettingFindUnique?: (args: any) => unknown;
  disconnect?: () => Promise<void>;
}

function createFakeClient(opts: FakeOptions = {}) {
  const rawCalls: RawCall[] = [];
  const $queryRaw = vi.fn(async (query: any, ...rest: any[]) => {
    const sql = typeof query === 'string' ? query : String(query?.sql ?? '');
    const values = Array.isArray(query?.values) ? query.values : rest;
    const call = { sql, values };
    rawCalls.push(call);
    return opts.raw ? await opts.raw(call) : [];
  });
  const findUnique = vi.fn(async (args: any) =>
    opts.findUnique ? await opts.findUnique(args) : null,
  );
  const findMany = vi.fn(async (args: any) => (opts.findMany ? await opts.findMany(args) : []));
  const count = vi.fn(async (args?: any) => (opts.count ? await opts.count(args) : 0));
  const companyFindMany = vi.fn(async (args: any) =>
    opts.companyFindMany ? await opts.companyFindMany(args) : [],
  );
  const appSettingFindUnique = vi.fn(async (args: any) =>
    opts.appSettingFindUnique ? await opts.appSettingFindUnique(args) : null,
  );
  const base: any = {
    $queryRaw,
    jobListing: { findUnique, findMany, count },
    company: { findMany: companyFindMany },
    appSetting: { findUnique: appSettingFindUnique },
  };
  if (opts.disconnect) base.$disconnect = opts.disconnect;
  return {
    client: base as CatalogueReadClient,
    $queryRaw,
    findUnique,
    findMany,
    count,
    companyFindMany,
    appSettingFindUnique,
    rawCalls,
  };
}

function doc(overrides: Parameters<typeof buildSearchDocument>[0]): SearchDocument {
  return buildSearchDocument({
    source: 'greenhouse',
    sourceUrl: 'https://example.com/job',
    isActive: true,
    ...overrides,
  });
}

function pageRows(docs: SearchDocument[]) {
  return docs.map((entry) => ({ id: entry.id, canonicalKey: null, doc: entry }));
}

function parseError(result: ToolResult): { code: string; message: string } {
  expect(result.isError).toBe(true);
  expect(result.content).toHaveLength(1);
  return (JSON.parse(result.content[0].text) as { error: { code: string; message: string } })
    .error;
}

function makeSelectedRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'job-1',
    title: 'Senior Backend Engineer',
    company: 'Acme',
    location: 'Remote - US',
    source: 'greenhouse',
    sourceUrl: 'https://example.com/job',
    applyUrl: 'https://example.com/apply',
    postedAt: new Date('2026-10-20T12:00:00.000Z'),
    firstSeenAt: new Date('2026-10-21T12:00:00.000Z'),
    isActive: true,
    lastVerifiedAt: new Date('2026-10-29T12:00:00.000Z'),
    description:
      '<div>Build <b>APIs</b> with TypeScript and AWS.</div><script>alert(1)</script><p>Salary $150,000-$180,000.</p>',
    searchDocument: null,
    ...overrides,
  };
}

describe('searchJobs', () => {
  it('returns shaped summaries, page math, relevance default and issues no facet queries', async () => {
    const docs = [
      doc({
        id: 'j1',
        title: 'Senior Backend Engineer',
        company: 'Acme',
        location: 'Remote - US',
        postedAt: new Date('2026-10-29T12:00:00.000Z'),
        firstSeenAt: new Date('2026-10-29T13:00:00.000Z'),
        description: 'Build APIs with TypeScript and AWS. Salary $150,000-$180,000.',
      }),
      doc({
        id: 'j2',
        title: 'Old Engineer',
        company: 'Acme',
        location: 'Remote - US',
        postedAt: new Date('2026-07-01T12:00:00.000Z'),
        firstSeenAt: new Date('2026-07-01T12:00:00.000Z'),
        description: 'A very old listing.',
      }),
    ];
    const fake = createFakeClient({
      raw: ({ sql }) => {
        if (sql.includes('"searchDocument" AS doc')) return pageRows(docs);
        if (sql.includes('SELECT count(*)::int AS count FROM "JobListing" WHERE')) {
          return [{ count: 25 }];
        }
        if (sql.includes('COALESCE("canonicalKey", "id")')) return [];
        if (sql.includes('GROUPING SETS') || sql.includes('jsonb_array_elements_text')) {
          throw new Error('search must not run facet SQL');
        }
        return [];
      },
    });
    const service = createPrismaCatalogueService(fake.client);

    const result = await service.searchJobs({ q: 'engineer', page: 2, limit: 10 });

    expect(result.page).toBe(2);
    expect(result.limit).toBe(10);
    expect(result.total).toBe(25);
    expect(result.totalPages).toBe(3);
    expect(result.hasMore).toBe(true);
    expect(result.sort).toBe('relevance');
    expect(result.jobs.map((job) => job.id)).toEqual(['j1', 'j2']);
    expect(result.jobs[0].descriptionExcerpt).toContain('Build APIs');
    expect(result.jobs[0].descriptionExcerpt.length).toBeLessThanOrEqual(280);
    expect('description' in result.jobs[0]).toBe(false);
    expect(result.jobs[0].isActive).toBe(true);
    expect(result.jobs[0].ghost).toEqual({ level: 'clear', evidence: [] });
    expect(result.jobs[1].ghost.level).toBe('watch');
    expect(result.jobs[1].ghost.evidence.join(' ')).toContain('days ago');

    const rowCall = fake.rawCalls.find((call) => call.sql.includes('"searchDocument" AS doc'))!;
    expect(rowCall.sql).toContain('"searchDocument" IS NOT NULL AND "isActive" = true');
    expect(rowCall.sql).toContain('ts_rank(');
    expect(rowCall.sql).toContain('LIMIT ? OFFSET ?');
    expect(rowCall.values).toEqual(['engineer', 'engineer', 10, 10]);
    expect(
      fake.rawCalls.some(
        (call) =>
          call.sql.includes('GROUPING SETS') || call.sql.includes('jsonb_array_elements_text'),
      ),
    ).toBe(false);
    expect(fake.appSettingFindUnique).not.toHaveBeenCalled();
  });

  it('defaults sort to newest without q and computes totalPages/hasMore boundaries', async () => {
    const fake = createFakeClient({
      raw: ({ sql }) => {
        if (sql.includes('"searchDocument" AS doc')) return pageRows([]);
        if (sql.includes('SELECT count(*)::int AS count FROM "JobListing" WHERE')) {
          return [{ count: 20 }];
        }
        if (sql.includes('COALESCE("canonicalKey", "id")')) return [];
        return [];
      },
    });
    const service = createPrismaCatalogueService(fake.client);
    const result = await service.searchJobs({ page: 2, limit: 10 });
    expect(result.sort).toBe('newest');
    expect(result.totalPages).toBe(2);
    expect(result.hasMore).toBe(false);
    expect(result.jobs).toEqual([]);

    const rowCall = fake.rawCalls.find((call) => call.sql.includes('"searchDocument" AS doc'))!;
    expect(rowCall.sql).toContain(
      'ORDER BY coalesce("postedAt", "firstSeenAt") DESC NULLS LAST, "id" ASC',
    );
    expect(rowCall.values).toEqual([10, 10]);
  });

  it('returns totalPages 0 and hasMore false for an empty catalogue', async () => {
    const fake = createFakeClient({
      raw: ({ sql }) => {
        if (sql.includes('SELECT count(*)::int AS count FROM "JobListing" WHERE')) {
          return [{ count: 0 }];
        }
        return [];
      },
    });
    const service = createPrismaCatalogueService(fake.client);
    const result = await service.searchJobs({ page: 1, limit: 10 });
    expect(result).toMatchObject({ total: 0, totalPages: 0, hasMore: false, jobs: [] });
  });

  it('rejects over-deep pages before querying and maps to page_too_deep', async () => {
    const fake = createFakeClient({
      raw: () => {
        throw new Error('should not query');
      },
    });
    const service = createPrismaCatalogueService(fake.client);
    await expect(service.searchJobs({ page: 1001, limit: 10 })).rejects.toMatchObject({
      code: 'catalogue_page_too_deep',
    });
    expect(fake.$queryRaw).not.toHaveBeenCalled();

    const tools = createTools(service);
    const searchTool = tools.find((tool) => tool.name === 'search_jobs')!;
    const result = await searchTool.execute({ page: 1001, limit: 10 });
    const error = parseError(result);
    expect(error.code).toBe('page_too_deep');
    expect(error.message).toContain('10,000');
    expect(error.message).toContain('Narrow');
    expect(fake.$queryRaw).not.toHaveBeenCalled();
  });

  it('allows the exact depth cap boundary', async () => {
    const fake = createFakeClient({
      raw: ({ sql }) => {
        if (sql.includes('SELECT count(*)::int AS count FROM "JobListing" WHERE')) {
          return [{ count: 0 }];
        }
        return [];
      },
    });
    const service = createPrismaCatalogueService(fake.client);
    const result = await service.searchJobs({ page: 1000, limit: 10 });
    expect(result.page).toBe(1000);
    expect(fake.$queryRaw).toHaveBeenCalled();
  });
});

describe('facets', () => {
  const scalarRows = [
    { grp: 'region', value: 'us', count: 5 },
    { grp: 'region', value: 'eu', count: 3 },
    { grp: 'region', value: 'apac', count: 2 },
    { grp: 'workMode', value: 'remote', count: 4 },
    { grp: 'workMode', value: 'hybrid', count: 1 },
    { grp: 'seniority', value: 'senior', count: 3 },
    { grp: 'seniority', value: 'mid', count: 2 },
    { grp: 'specialization', value: 'backend-engineer', count: 4 },
    { grp: 'specialization', value: 'frontend-engineer', count: 1 },
    { grp: 'source', value: 'greenhouse', count: 5 },
    { grp: 'source', value: 'lever', count: 1 },
    { grp: 'postedWithin', value: '1', count: 2 },
    { grp: 'postedWithin', value: '7', count: 3 },
    { grp: 'postedWithin', value: '14', count: 1 },
  ];
  const skillRows = [
    { grp: 'skill', value: 'typescript', count: 4 },
    { grp: 'skill', value: 'aws', count: 2 },
    { grp: 'skill', value: 'node.js', count: 1 },
  ];

  function facetRaw({ sql }: RawCall): unknown {
    if (sql.includes('GROUPING SETS')) return scalarRows;
    if (sql.includes('jsonb_array_elements_text')) return skillRows;
    throw new Error(`unexpected SQL in facets test: ${sql}`);
  }

  it('computes live facets only, caps each group and reports truncation metadata', async () => {
    const fake = createFakeClient({ raw: facetRaw });
    const service = createPrismaCatalogueService(fake.client);

    const result = await service.facets({ workMode: ['remote'], facetLimit: 2 });

    expect(result.meta).toEqual({
      facetLimit: 2,
      truncatedGroups: ['region', 'skills', 'postedWithin'],
    });
    expect('total' in result).toBe(false);
    expect(result.facets.region).toEqual({ us: 5, eu: 3 });
    expect(result.facets.workMode).toEqual({ remote: 4, hybrid: 1 });
    expect(result.facets.seniority).toEqual({ senior: 3, mid: 2 });
    expect(result.facets.specialization).toEqual({
      'backend-engineer': 4,
      'frontend-engineer': 1,
    });
    expect(result.facets.source).toEqual({ greenhouse: 5, lever: 1 });
    expect(result.facets.skills).toEqual({ typescript: 4, aws: 2 });
    expect(result.facets.postedWithin).toEqual({ '14': 6, '30': 6 });

    expect(fake.rawCalls).toHaveLength(2);
    for (const call of fake.rawCalls) {
      expect(call.sql).toContain('"isActive" = true');
      expect(call.values).toContain('remote');
      expect(call.sql).not.toContain('"searchDocument" AS doc');
      expect(call.sql).not.toContain('SELECT count(*)::int AS count FROM "JobListing" WHERE');
      expect(call.sql).not.toContain('COALESCE("canonicalKey", "id")');
    }
    expect(fake.appSettingFindUnique).not.toHaveBeenCalled();
  });

  it('works unfiltered without appSetting access (no facet cache reads or writes)', async () => {
    const fake = createFakeClient({ raw: facetRaw });
    const service = createPrismaCatalogueService(fake.client);

    const result = await service.facets({ facetLimit: 20 });

    expect(result.meta).toEqual({ facetLimit: 20, truncatedGroups: [] });
    expect(result.facets.region).toEqual({ us: 5, eu: 3, apac: 2 });
    expect(result.facets.postedWithin).toEqual({
      '1': 2,
      '3': 2,
      '7': 5,
      '14': 6,
      '30': 6,
    });
    expect(fake.appSettingFindUnique).not.toHaveBeenCalled();
    expect(fake.rawCalls).toHaveLength(2);
    const scalarCall = fake.rawCalls.find((call) => call.sql.includes('GROUPING SETS'))!;
    expect(scalarCall.sql).toContain('"searchDocument" IS NOT NULL AND "isActive" = true');
    expect(scalarCall.values.length).toBeGreaterThan(0); // plan clock timestamps only
    expect(scalarCall.values).not.toContain('remote');
  });

  it('validates filter input before querying and rejects bad values', async () => {
    const fake = createFakeClient({
      raw: () => {
        throw new Error('validation should run before SQL');
      },
    });
    const service = createPrismaCatalogueService(fake.client);

    await expect(service.facets({ skills: [''] })).rejects.toBeInstanceOf(ValidationError);
    await expect(service.facets({ salaryMin: -1 })).rejects.toBeInstanceOf(ValidationError);
    await expect(
      service.facets({ postedWithin: 2 as unknown as 1 }),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(fake.$queryRaw).not.toHaveBeenCalled();

    const tools = createTools(service);
    const facetsTool = tools.find((tool) => tool.name === 'facets')!;
    const result = await facetsTool.execute({ postedWithin: 2 });
    expect(parseError(result).code).toBe('invalid_input');
    expect(fake.$queryRaw).not.toHaveBeenCalled();
  });
});

describe('getJob', () => {
  it('selects only detail columns and derives facets when searchDocument is null', async () => {
    const row = makeSelectedRow();
    const fake = createFakeClient({ findUnique: () => row });
    const service = createPrismaCatalogueService(fake.client);

    const { job } = await service.getJob({ id: 'job-1' });

    expect(fake.findUnique).toHaveBeenCalledTimes(1);
    const args = fake.findUnique.mock.calls[0][0] as any;
    expect(args.where).toEqual({ id: 'job-1' });
    expect(Object.keys(args.select).sort()).toEqual(
      [
        'id',
        'title',
        'company',
        'location',
        'source',
        'sourceUrl',
        'applyUrl',
        'postedAt',
        'firstSeenAt',
        'isActive',
        'lastVerifiedAt',
        'description',
        'searchDocument',
      ].sort(),
    );

    expect(job.id).toBe('job-1');
    expect(job.title).toBe('Senior Backend Engineer');
    expect(job.company).toBe('Acme');
    expect(job.location).toBe('Remote - US');
    expect(job.source).toBe('greenhouse');
    expect(job.sourceUrl).toBe('https://example.com/job');
    expect(job.applyUrl).toBe('https://example.com/apply');
    expect(job.postedAt).toBe('2026-10-20T12:00:00.000Z');
    expect(job.firstSeenAt).toBe('2026-10-21T12:00:00.000Z');
    expect(job.lastVerifiedAt).toBe('2026-10-29T12:00:00.000Z');
    expect(job.isActive).toBe(true);
    expect(job.workMode).toBe('remote');
    expect(job.seniority).toBe('senior');
    expect(job.specialization).toBe('backend-engineer');
    expect(job.skills).toEqual(expect.arrayContaining(['typescript', 'amazon web services']));
    expect(job.salary).toEqual({ min: 150000, max: 180000, currency: 'USD' });
    expect(job.region).toBe('us');
    expect(job.descriptionExcerpt).toContain('Build APIs');
    expect(job.description).toBe(
      'Build APIs with TypeScript and AWS. Salary $150,000-$180,000.',
    );
    expect(job.descriptionTotalChars).toBe(job.description!.length);
    expect(job.descriptionTruncated).toBe(false);
    expect(job.descriptionFormat).toBe('text');
  });

  it('uses stored searchDocument facet fields but current row identity/active/verification', async () => {
    const stored = {
      ...buildSearchDocument({
        id: 'ignored',
        title: 'Stored Title',
        company: 'Stored Co',
        location: 'Stored Loc',
        source: 'seed',
        sourceUrl: 'https://stored.example/job',
        description: 'Stored description. Salary $100,000-$120,000.',
      }),
      workMode: 'hybrid' as const,
      seniority: 'lead' as const,
      specialization: 'engineering-manager',
      skills: ['go'],
      salary: { min: 100000, max: 120000, currency: 'USD' as const },
      region: 'eu' as const,
      descriptionExcerpt: 'stored excerpt',
    };
    const row = makeSelectedRow({
      title: 'Current Row Title',
      company: 'Current Co',
      location: 'Current Location',
      source: 'lever',
      sourceUrl: 'https://current.example/job',
      applyUrl: 'https://current.example/apply',
      isActive: false,
      lastVerifiedAt: null,
      description: '<p>Current description text.</p>',
      searchDocument: stored,
    });
    const fake = createFakeClient({ findUnique: () => row });
    const service = createPrismaCatalogueService(fake.client);

    const { job } = await service.getJob({ id: 'job-1' });

    expect(job.title).toBe('Current Row Title');
    expect(job.company).toBe('Current Co');
    expect(job.location).toBe('Current Location');
    expect(job.source).toBe('lever');
    expect(job.sourceUrl).toBe('https://current.example/job');
    expect(job.applyUrl).toBe('https://current.example/apply');
    expect(job.isActive).toBe(false);
    expect(job.lastVerifiedAt).toBeNull();
    expect(job.workMode).toBe('hybrid');
    expect(job.seniority).toBe('lead');
    expect(job.specialization).toBe('engineering-manager');
    expect(job.skills).toEqual(['go']);
    expect(job.salary).toEqual({ min: 100000, max: 120000, currency: 'USD' });
    expect(job.region).toBe('eu');
    expect(job.descriptionExcerpt).toBe('stored excerpt');
    expect(job.description).toBe('Current description text.');
  });

  it('throws job_not_found for a missing id and maps safely at the tool layer', async () => {
    const fake = createFakeClient({ findUnique: () => null });
    const service = createPrismaCatalogueService(fake.client);
    await expect(service.getJob({ id: 'missing' })).rejects.toMatchObject({
      name: 'ToolError',
      code: 'job_not_found',
      message: 'Job listing not found',
    });
    await expect(service.getJob({ id: 'missing' })).rejects.toBeInstanceOf(ToolError);

    const getJobTool = createTools(service).find((tool) => tool.name === 'get_job')!;
    const result = await getJobTool.execute({ id: 'missing' });
    expect(parseError(result)).toEqual({
      code: 'job_not_found',
      message: 'Job listing not found',
    });
  });

  it('caps description at default 8,000, explicit 1,000 and max 20,000 with flags', async () => {
    const longDescription = 'word '.repeat(2000); // normalized length 9,999
    const row = makeSelectedRow({ description: longDescription });
    const fake = createFakeClient({ findUnique: () => row });
    const service = createPrismaCatalogueService(fake.client);

    const defaultResult = await service.getJob({ id: 'job-1' });
    expect(defaultResult.job.description!.length).toBe(8000);
    expect(defaultResult.job.descriptionTotalChars).toBe(9999);
    expect(defaultResult.job.descriptionTruncated).toBe(true);
    expect(defaultResult.job.descriptionFormat).toBe('text');

    const shortResult = await service.getJob({ id: 'job-1', maxDescriptionChars: 1000 });
    expect(shortResult.job.description!.length).toBe(1000);
    expect(shortResult.job.descriptionTotalChars).toBe(9999);
    expect(shortResult.job.descriptionTruncated).toBe(true);

    const maxResult = await service.getJob({ id: 'job-1', maxDescriptionChars: 20000 });
    expect(maxResult.job.description!.length).toBe(9999);
    expect(maxResult.job.descriptionTotalChars).toBe(9999);
    expect(maxResult.job.descriptionTruncated).toBe(false);
  });

  it('treats exact-length descriptions as not truncated', async () => {
    const row = makeSelectedRow({ description: 'x'.repeat(8000) });
    const fake = createFakeClient({ findUnique: () => row });
    const service = createPrismaCatalogueService(fake.client);
    const result = await service.getJob({ id: 'job-1' });
    expect(result.job.description!.length).toBe(8000);
    expect(result.job.descriptionTotalChars).toBe(8000);
    expect(result.job.descriptionTruncated).toBe(false);
  });

  it('omits description fields when includeDescription is false', async () => {
    const fake = createFakeClient({ findUnique: () => makeSelectedRow() });
    const service = createPrismaCatalogueService(fake.client);
    const { job } = await service.getJob({ id: 'job-1', includeDescription: false });
    expect('description' in job).toBe(false);
    expect('descriptionTotalChars' in job).toBe(false);
    expect('descriptionTruncated' in job).toBe(false);
    expect('descriptionFormat' in job).toBe(false);
    expect(job.descriptionExcerpt).toContain('Build APIs');

    const tool = createTools(service).find((entry) => entry.name === 'get_job')!;
    const result = await tool.execute({ id: 'job-1', includeDescription: false });
    expect(result.isError).toBeUndefined();
    const payload = JSON.parse(result.content[0].text) as { job: Record<string, unknown> };
    expect('description' in payload.job).toBe(false);
  });

  it('does not leak raw Prisma fields or stored documents', async () => {
    const row = makeSelectedRow({
      descriptionMd: 'md',
      descriptionMdHash: 'hash',
      descriptionMdAt: new Date(),
      createdAt: new Date(),
      canonicalKey: 'key',
      searchDocument: { level: 'x' },
    });
    const fake = createFakeClient({ findUnique: () => row });
    const service = createPrismaCatalogueService(fake.client);
    const { job } = await service.getJob({ id: 'job-1' });
    const keys = Object.keys(job);
    for (const forbidden of [
      'descriptionMd',
      'descriptionMdHash',
      'descriptionMdAt',
      'createdAt',
      'canonicalKey',
      'searchDocument',
      'docVersion',
      'sourceUrl2',
    ]) {
      expect(keys).not.toContain(forbidden);
    }
    expect(JSON.stringify(job)).not.toContain('hash');
  });
});

describe('stats', () => {
  function insightsRaw({ sql }: RawCall): unknown {
    if (sql.includes('percentile_cont')) {
      return [
        { region: 'us', currency: null, median: 100, count: 10 },
        { region: 'us', currency: 'USD', median: 0, count: 10 },
        { region: 'us', currency: 'USD', median: 100, count: 4 },
        { region: 'us', currency: 'USD', median: 180000, count: 207 },
      ];
    }
    if (sql.includes('jsonb_array_elements_text')) {
      return [
        { skill: 'typescript', count: 12 },
        { skill: 'aws', count: 7 },
      ];
    }
    if (sql.includes(`"searchDocument"->>'workMode'`)) {
      return [
        { mode: 'remote', count: 40 },
        { mode: 'hybrid', count: 10 },
      ];
    }
    if (sql.includes(`"searchDocument"->>'seniority'`)) {
      return [
        { level: 'senior', count: 25 },
        { level: 'lead', count: 5 },
      ];
    }
    if (sql.includes(`coalesce("searchDocument"->>'company', "company")`)) {
      return [
        { company: 'Acme', count: 30 },
        { company: '   ', count: 2 },
      ];
    }
    if (sql.includes('coalesce("postedAt", "firstSeenAt") >=')) {
      return [{ count: 9 }];
    }
    if (sql.includes('count(*)::int AS count FROM "JobListing" WHERE "isActive" = true')) {
      return [{ count: 999 }];
    }
    return [];
  }

  it('aggregates counts, insights and last snapshot timestamp over read-only surfaces', async () => {
    const fake = createFakeClient({
      raw: insightsRaw,
      count: (args?: any) => (args?.where?.isActive === true ? 100 : 120),
      appSettingFindUnique: () => ({ value: ' 2026-10-29T10:00:00.000Z ' }),
    });
    const service = createPrismaCatalogueService(fake.client);

    const result = await service.stats();

    expect(result.totalListings).toBe(120);
    expect(result.activeListings).toBe(100);
    expect(result.inactiveListings).toBe(20);
    expect(result.lastSnapshotImportAt).toBe('2026-10-29T10:00:00.000Z');
    expect(result.postedLast30).toBe(9);
    expect(result.topSkills).toEqual([
      { skill: 'typescript', count: 12 },
      { skill: 'aws', count: 7 },
    ]);
    expect(result.workMode).toEqual([
      { mode: 'remote', count: 40 },
      { mode: 'hybrid', count: 10 },
    ]);
    expect(result.seniority).toEqual([
      { level: 'senior', count: 25 },
      { level: 'lead', count: 5 },
    ]);
    expect(result.salaryByRegion).toEqual([
      { region: 'us', currency: 'USD', median: 180000, count: 207 },
    ]);
    expect(result.topCompanies).toEqual([{ company: 'Acme', count: 30 }]);
    expect(result.workModeStated).toBe(50);
    expect(result.seniorityStated).toBe(30);
    expect(Number.isFinite(Date.parse(result.generatedAt))).toBe(true);

    expect(fake.count.mock.calls[0]).toEqual([]);
    expect(fake.count.mock.calls[1]).toEqual([{ where: { isActive: true } }]);
    expect(CATALOGUE_IMPORTED_AT_KEY).toBe('catalogue:importedAt');
    expect(fake.appSettingFindUnique).toHaveBeenCalledWith({
      where: { key: 'catalogue:importedAt' },
      select: { value: true },
    });
    expect(fake.appSettingFindUnique).toHaveBeenCalledTimes(1);
  });

  it('returns null lastSnapshotImportAt for blank AppSetting values', async () => {
    const fake = createFakeClient({
      raw: () => [],
      count: () => 0,
      appSettingFindUnique: () => ({ value: '   ' }),
    });
    const service = createPrismaCatalogueService(fake.client);
    const result = await service.stats();
    expect(result.lastSnapshotImportAt).toBeNull();
    expect(result.totalListings).toBe(0);
    expect(result.activeListings).toBe(0);
    expect(result.inactiveListings).toBe(0);
  });

  it('returns null lastSnapshotImportAt when the AppSetting row is absent', async () => {
    const fake = createFakeClient({ raw: () => [], count: () => 0, appSettingFindUnique: () => null });
    const service = createPrismaCatalogueService(fake.client);
    expect((await service.stats()).lastSnapshotImportAt).toBeNull();
  });
});

describe('checkJobsOpen', () => {
  const nowMs = Date.now();
  const rows = [
    {
      id: 'a',
      title: 'Alpha',
      company: 'Acme',
      isActive: true,
      lastVerifiedAt: new Date(nowMs - 3 * DAY_MS - 6 * 60 * 60 * 1000),
      postedAt: new Date('2026-10-01T00:00:00.000Z'),
      firstSeenAt: null,
      applyUrl: 'https://example.com/a/apply',
      sourceUrl: 'https://example.com/a/source',
    },
    {
      id: 'b',
      title: 'Beta',
      company: 'Beta Co',
      isActive: false,
      lastVerifiedAt: null,
      postedAt: null,
      firstSeenAt: new Date('2026-10-02T00:00:00.000Z'),
      applyUrl: null,
      sourceUrl: '',
    },
    {
      id: 'c',
      title: 'Gamma',
      company: 'Gamma',
      isActive: true,
      lastVerifiedAt: new Date(nowMs - 10 * DAY_MS - 6 * 60 * 60 * 1000),
      postedAt: null,
      firstSeenAt: null,
      applyUrl: '',
      sourceUrl: 'https://example.com/c/source',
    },
    {
      id: 'd',
      title: 'Delta',
      company: 'Delta',
      isActive: false,
      lastVerifiedAt: new Date(nowMs - 20 * DAY_MS - 6 * 60 * 60 * 1000),
      postedAt: new Date('2026-09-01T00:00:00.000Z'),
      firstSeenAt: new Date('2026-09-02T00:00:00.000Z'),
      applyUrl: 'https://example.com/d/apply',
      sourceUrl: 'https://example.com/d/source',
    },
  ];

  it('uses stored-only mode by default: no probes, order preserved, missing marked found false', async () => {
    const probe = vi.fn(async () => true);
    const fake = createFakeClient({ findMany: () => rows });
    const service = createPrismaCatalogueService(fake.client, { probeLiveness: probe });
    const ids = ['c', 'missing', 'a', 'd', 'b'];

    const result = await service.checkJobsOpen({ ids });

    expect(probe).not.toHaveBeenCalled();
    expect(fake.findMany).toHaveBeenCalledTimes(1);
    const args = fake.findMany.mock.calls[0][0] as any;
    expect(args.where).toEqual({ id: { in: ids } });
    expect(Object.keys(args.select).sort()).toEqual(
      [
        'id',
        'title',
        'company',
        'isActive',
        'lastVerifiedAt',
        'postedAt',
        'firstSeenAt',
        'applyUrl',
        'sourceUrl',
      ].sort(),
    );

    expect(result.results.map((item) => item.id)).toEqual(ids);
    expect(result.results[1]).toEqual({ id: 'missing', found: false });

    const c = result.results[0];
    expect(c).toMatchObject({
      id: 'c',
      found: true,
      title: 'Gamma',
      company: 'Gamma',
      storedStatus: 'active',
      isActive: true,
      verificationAgeDays: 10,
    });
    expect('liveProbe' in c).toBe(false);

    const a = result.results[2];
    expect(a).toMatchObject({
      id: 'a',
      found: true,
      storedStatus: 'active',
      isActive: true,
      verificationAgeDays: 3,
      postedAt: '2026-10-01T00:00:00.000Z',
      firstSeenAt: null,
    });
    expect((a as any).lastVerifiedAt).toBe(
      new Date(nowMs - 3 * DAY_MS - 6 * 60 * 60 * 1000).toISOString(),
    );

    const d = result.results[3];
    expect(d).toMatchObject({
      id: 'd',
      found: true,
      storedStatus: 'inactive',
      isActive: false,
      verificationAgeDays: 20,
    });

    const b = result.results[4];
    expect(b).toMatchObject({
      id: 'b',
      found: true,
      storedStatus: 'inactive',
      isActive: false,
      lastVerifiedAt: null,
      verificationAgeDays: null,
      postedAt: null,
      firstSeenAt: '2026-10-02T00:00:00.000Z',
    });
  });

  it('live:true probes only found rows with stored URLs in parallel and maps labels', async () => {
    const probe = vi.fn(async (url: string) => !url.includes('/d/'));
    const fake = createFakeClient({ findMany: () => rows });
    const service = createPrismaCatalogueService(fake.client, { probeLiveness: probe });
    const before = Date.now();

    const result = await service.checkJobsOpen({
      ids: ['c', 'missing', 'a', 'd', 'b'],
      live: true,
    });

    const probedUrls = probe.mock.calls.map((call) => call[0]);
    expect(probedUrls).toHaveLength(3);
    expect(new Set(probedUrls)).toEqual(
      new Set([
        'https://example.com/a/apply',
        'https://example.com/c/source',
        'https://example.com/d/apply',
      ]),
    );

    const c = result.results[0] as any;
    expect(c.liveProbe.status).toBe('not_dead');
    expect(c.liveProbe.url).toBe('https://example.com/c/source');
    expect(Date.parse(c.liveProbe.checkedAt)).toBeGreaterThanOrEqual(before);

    expect((result.results[1] as any).liveProbe).toBeUndefined();
    expect(result.results[1]).toEqual({ id: 'missing', found: false });

    const a = result.results[2] as any;
    expect(a.liveProbe.status).toBe('not_dead');
    expect(a.liveProbe.url).toBe('https://example.com/a/apply');

    const d = result.results[3] as any;
    expect(d.liveProbe.status).toBe('dead');
    expect(d.liveProbe.url).toBe('https://example.com/d/apply');

    const b = result.results[4] as any;
    expect(b.liveProbe).toEqual({ status: 'skipped_no_url' });
    expect(Object.keys(b.liveProbe)).toEqual(['status']);
  });

  it('runs probes concurrently', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const probe = vi.fn(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 15));
      inFlight -= 1;
      return true;
    });
    const fake = createFakeClient({ findMany: () => rows });
    const service = createPrismaCatalogueService(fake.client, { probeLiveness: probe });
    await service.checkJobsOpen({ ids: ['a', 'c', 'd'], live: true });
    expect(probe).toHaveBeenCalledTimes(3);
    expect(maxInFlight).toBeGreaterThan(1);
  });

  it('contains a throwing probe and reports not_dead per permissive semantics', async () => {
    const probe = vi.fn(async () => {
      throw new Error('network exploded');
    });
    const fake = createFakeClient({ findMany: () => rows });
    const service = createPrismaCatalogueService(fake.client, { probeLiveness: probe });
    const result = await service.checkJobsOpen({ ids: ['a'], live: true });
    const item = result.results[0] as any;
    expect(item.found).toBe(true);
    expect(item.liveProbe.status).toBe('not_dead');
    expect(JSON.stringify(result)).not.toContain('network exploded');
  });
});

describe('company', () => {
  const docs = [
    doc({
      id: 'c1',
      title: 'Backend Engineer',
      company: 'Acme Corp',
      location: 'Remote - US',
      postedAt: new Date('2026-10-29T00:00:00.000Z'),
      description: 'TypeScript and AWS. Salary $150,000-$180,000.',
    }),
    doc({
      id: 'c2',
      title: 'Frontend Engineer',
      company: 'Acme Labs',
      location: 'Berlin, Germany',
      postedAt: new Date('2026-10-25T00:00:00.000Z'),
      description: 'React and CSS.',
    }),
    doc({
      id: 'c3',
      title: 'Platform Engineer',
      company: 'Acme Corp',
      location: 'London, United Kingdom',
      postedAt: new Date('2026-10-20T00:00:00.000Z'),
      description: 'Kubernetes and Terraform.',
    }),
    doc({
      id: 'c4',
      title: 'Data Scientist',
      company: 'Acme Research',
      location: 'Paris, France',
      postedAt: new Date('2026-10-15T00:00:00.000Z'),
      description: 'Machine learning and Python.',
    }),
  ];

  const scalarRows = [
    { grp: 'region', value: 'us', count: 1 },
    { grp: 'region', value: 'eu', count: 1 },
    { grp: 'region', value: 'apac', count: 1 },
    { grp: 'workMode', value: 'remote', count: 2 },
  ];
  const skillRows = [
    { grp: 'skill', value: 'typescript', count: 2 },
    { grp: 'skill', value: 'aws', count: 1 },
  ];

  function companyRaw({ sql, values }: RawCall): unknown {
    if (sql.includes('GROUP BY 1 ORDER BY count DESC, company ASC LIMIT 10')) {
      return [
        { company: 'Acme Corp', count: 5n },
        { company: 'Acme Labs', count: 2 },
        { company: '   ', count: 1 },
      ];
    }
    if (sql.includes('"searchDocument" AS doc')) {
      const limit = Number(values[values.length - 2] ?? docs.length);
      const offset = Number(values[values.length - 1] ?? 0);
      return pageRows(docs.slice(offset, offset + limit));
    }
    if (sql.includes('SELECT count(*)::int AS count FROM "JobListing" WHERE')) {
      return [{ count: 7 }];
    }
    if (sql.includes('COALESCE("canonicalKey", "id")')) return [];
    if (sql.includes('GROUPING SETS')) return scalarRows;
    if (sql.includes('jsonb_array_elements_text')) return skillRows;
    return [];
  }

  const registryRows = Array.from({ length: 4 }, (_, index) => ({
    slug: `acme-${index}`,
    name: `Acme ${index}`,
    websiteUrl: index === 0 ? 'https://acme.test' : null,
    hqCountry: index === 0 ? 'US' : null,
    industries: index === 0 ? ['tech', 'software'] : null,
    registrySource: 'seed',
    careerPages: Array.from({ length: 7 }, (_, pageIndex) => ({
      url: `https://acme.test/careers/${pageIndex}`,
      host: 'acme.test',
      provider: pageIndex === 0 ? 'greenhouse' : null,
      tier: 1 + pageIndex,
      verifyStatus: 'ok',
      resultCount: 20 - pageIndex,
      lastCheckedAt: pageIndex === 0 ? new Date('2026-10-28T00:00:00.000Z') : null,
    })),
  }));

  it('assembles total, matched names, recent jobs, capped facets and registry matches', async () => {
    const fake = createFakeClient({
      raw: companyRaw,
      companyFindMany: () => registryRows,
    });
    const service = createPrismaCatalogueService(fake.client);

    const result = await service.company({ name: '  Acme  ', limit: 3, facetLimit: 2 });

    expect(result.query).toBe('Acme');
    expect(result.matchMode).toBe('case_insensitive_contains');
    expect(result.totalActiveListings).toBe(7);
    expect(result.matchedCompanyNames).toEqual([
      { company: 'Acme Corp', count: 5 },
      { company: 'Acme Labs', count: 2 },
    ]);
    expect(result.recentJobs.map((job) => job.id)).toEqual(['c1', 'c2', 'c3']);
    expect(result.recentJobs).toHaveLength(3);
    expect(result.facets.region).toEqual({ apac: 1, eu: 1 });
    expect(result.facets.workMode).toEqual({ remote: 2 });
    expect(result.facets.skills).toEqual({ typescript: 2, aws: 1 });
    expect(result.meta).toEqual({ facetLimit: 2, truncatedGroups: ['region'] });

    // Name breakdown SQL is parameterized and bounded.
    const nameCall = fake.rawCalls.find((call) =>
      call.sql.includes(`coalesce("searchDocument"->>'company', "company") AS company`),
    )!;
    expect(nameCall.sql).toContain('GROUP BY 1 ORDER BY count DESC, company ASC LIMIT 10');
    expect(nameCall.sql).toContain(`"isActive" = true`);
    expect(nameCall.sql).toContain('"searchDocument" IS NOT NULL');
    expect(nameCall.sql).toContain(`"searchDocument"->>'company' ILIKE ? ESCAPE '\\'`);
    expect(nameCall.values).toContain('%Acme%');

    // Page and facets share the company filter and active predicates.
    const rowCall = fake.rawCalls.find((call) => call.sql.includes('"searchDocument" AS doc'))!;
    expect(rowCall.sql).toContain(`"searchDocument"->>'company' ILIKE ? ESCAPE '\\'`);
    expect(rowCall.sql).toContain('"isActive" = true');
    expect(rowCall.sql).toContain(
      'ORDER BY coalesce("postedAt", "firstSeenAt") DESC NULLS LAST, "id" ASC',
    );
    expect(rowCall.values).toEqual(['%Acme%', 3, 0]);

    const facetCalls = fake.rawCalls.filter(
      (call) => call.sql.includes('GROUPING SETS') || call.sql.includes('jsonb_array_elements_text'),
    );
    expect(facetCalls).toHaveLength(2);
    for (const call of facetCalls) {
      expect(call.values).toContain('%Acme%');
      expect(call.sql).toContain('"isActive" = true');
    }
    expect(fake.appSettingFindUnique).not.toHaveBeenCalled();

    // Registry exact-insensitive lookup is bounded.
    expect(fake.companyFindMany).toHaveBeenCalledTimes(1);
    expect(fake.companyFindMany).toHaveBeenCalledWith({
      where: { name: { equals: 'Acme', mode: 'insensitive' } },
      take: 3,
      orderBy: { name: 'asc' },
      select: {
        slug: true,
        name: true,
        websiteUrl: true,
        hqCountry: true,
        industries: true,
        registrySource: true,
        careerPages: {
          where: { isActive: true },
          take: 5,
          orderBy: { resultCount: 'desc' },
          select: {
            url: true,
            host: true,
            provider: true,
            tier: true,
            verifyStatus: true,
            resultCount: true,
            lastCheckedAt: true,
          },
        },
      },
    });

    expect(result.registryMatches).toHaveLength(3);
    expect(result.registryMatches[0]).toEqual({
      slug: 'acme-0',
      name: 'Acme 0',
      websiteUrl: 'https://acme.test',
      hqCountry: 'US',
      industries: ['tech', 'software'],
      registrySource: 'seed',
      careerPages: [
        {
          url: 'https://acme.test/careers/0',
          host: 'acme.test',
          provider: 'greenhouse',
          tier: 1,
          verifyStatus: 'ok',
          resultCount: 20,
          lastCheckedAt: '2026-10-28T00:00:00.000Z',
        },
        expect.objectContaining({
          url: 'https://acme.test/careers/1',
          provider: null,
          tier: 2,
          resultCount: 19,
          lastCheckedAt: null,
        }),
        expect.objectContaining({ url: 'https://acme.test/careers/2' }),
        expect.objectContaining({ url: 'https://acme.test/careers/3' }),
        expect.objectContaining({ url: 'https://acme.test/careers/4' }),
      ],
    });
    expect(result.registryMatches[0].careerPages).toHaveLength(5);
    expect(result.registryMatches[1].websiteUrl).toBeNull();
    expect(result.registryMatches[1].industries).toBeNull();
  });

  it('skips registry lookup when includeRegistry is false', async () => {
    const fake = createFakeClient({
      raw: companyRaw,
      companyFindMany: () => {
        throw new Error('registry lookup must be skipped');
      },
    });
    const service = createPrismaCatalogueService(fake.client);
    const result = await service.company({ name: 'Acme', includeRegistry: false });
    expect(fake.companyFindMany).not.toHaveBeenCalled();
    expect(result.registryMatches).toEqual([]);
    expect(result.totalActiveListings).toBe(7);
    expect(result.recentJobs.length).toBeGreaterThan(0);
  });

  it('returns valid empty shapes when nothing matches', async () => {
    const fake = createFakeClient({
      raw: ({ sql }) => {
        if (sql.includes('GROUP BY 1 ORDER BY count DESC, company ASC LIMIT 10')) return [];
        if (sql.includes('SELECT count(*)::int AS count FROM "JobListing" WHERE')) {
          return [{ count: 0 }];
        }
        return [];
      },
      companyFindMany: () => [],
    });
    const service = createPrismaCatalogueService(fake.client);
    const result = await service.company({ name: 'NoSuchEmployer' });
    expect(result).toEqual({
      query: 'NoSuchEmployer',
      matchMode: 'case_insensitive_contains',
      totalActiveListings: 0,
      matchedCompanyNames: [],
      recentJobs: [],
      facets: {
        region: {},
        workMode: {},
        seniority: {},
        specialization: {},
        skills: {},
        source: {},
        postedWithin: {},
      },
      meta: { facetLimit: 20, truncatedGroups: [] },
      registryMatches: [],
    });
  });

  it('returns registry matches only for exact case-insensitive names and maps nulls', async () => {
    const fake = createFakeClient({
      raw: companyRaw,
      companyFindMany: (args: any) => {
        expect(args.where.name.mode).toBe('insensitive');
        return [{
          slug: 'acme',
          name: 'ACME',
          websiteUrl: '',
          hqCountry: 'GB',
          industries: null,
          registrySource: 'manual',
          careerPages: [{
            url: 'https://acme.test/jobs',
            host: 'acme.test',
            provider: 'lever',
            tier: 2,
            verifyStatus: 'unverified',
            resultCount: 0,
            lastCheckedAt: null,
          }],
        }];
      },
    });
    const service = createPrismaCatalogueService(fake.client);
    const result = await service.company({ name: 'acme' });
    expect(result.registryMatches).toEqual([{
      slug: 'acme',
      name: 'ACME',
      websiteUrl: null,
      hqCountry: 'GB',
      industries: null,
      registrySource: 'manual',
      careerPages: [{
        url: 'https://acme.test/jobs',
        host: 'acme.test',
        provider: 'lever',
        tier: 2,
        verifyStatus: 'unverified',
        resultCount: 0,
        lastCheckedAt: null,
      }],
    }]);
  });
});

describe('read-only guard', () => {
  it('calls every tool with a read-only fake client exposing no mutation methods', async () => {
    const accessed = new Set<string>();
    const fake = createFakeClient({
      raw: ({ sql }) => {
        if (sql.includes('"searchDocument" AS doc')) return [];
        if (sql.includes('SELECT count(*)::int AS count FROM "JobListing" WHERE')) {
          return [{ count: 0 }];
        }
        if (sql.includes('GROUP BY 1 ORDER BY count DESC, company ASC LIMIT 10')) return [];
        return [];
      },
      findUnique: () => makeSelectedRow(),
      findMany: () => [],
      count: () => 0,
      appSettingFindUnique: () => null,
    });

    const base = fake.client as any;
    expect(base.jobListing.update).toBeUndefined();
    expect(base.jobListing.updateMany).toBeUndefined();
    expect(base.jobListing.upsert).toBeUndefined();
    expect(base.jobListing.create).toBeUndefined();
    expect(base.jobListing.createMany).toBeUndefined();
    expect(base.jobListing.delete).toBeUndefined();
    expect(base.jobListing.deleteMany).toBeUndefined();
    expect(base.$executeRaw).toBeUndefined();
    expect(base.appSetting.upsert).toBeUndefined();
    expect(base.appSetting.update).toBeUndefined();
    expect(base.appSetting.create).toBeUndefined();
    expect(base.appSetting.delete).toBeUndefined();

    const inspect = (target: any, prefix: string): any =>
      new Proxy(target, {
        get(obj, prop, receiver) {
          if (typeof prop === 'string') accessed.add(prefix ? `${prefix}.${prop}` : prop);
          const value = Reflect.get(obj, prop, receiver);
          if (value && typeof value === 'object' && !Array.isArray(value) && prop !== '$queryRaw') {
            return inspect(value, prefix ? `${prefix}.${String(prop)}` : String(prop));
          }
          return value;
        },
      });

    const service = createPrismaCatalogueService(inspect(base, ''));
    const tools = createTools(service);
    const call = async (name: string, args: unknown) =>
      tools.find((tool) => tool.name === name)!.execute(args);

    const results = await Promise.all([
      call('search_jobs', {}),
      call('get_job', { id: 'job-1' }),
      call('facets', {}),
      call('catalogue_stats', {}),
      call('check_jobs_open', { ids: ['a'] }),
      call('company', { name: 'Acme' }),
    ]);
    for (const result of results) {
      expect(result.isError).toBeUndefined();
    }
    await service.close();

    expect(accessed.has('jobListing.findUnique')).toBe(true);
    expect(accessed.has('jobListing.findMany')).toBe(true);
    expect(accessed.has('jobListing.count')).toBe(true);
    expect(accessed.has('company.findMany')).toBe(true);
    expect(accessed.has('appSetting.findUnique')).toBe(true);
    expect(accessed.has('$queryRaw')).toBe(true);
    for (const key of accessed) {
      expect(key).not.toMatch(/update|upsert|create|delete|\$executeRaw/i);
    }
  });

  it('closes with optional $disconnect when provided', async () => {
    const disconnect = vi.fn(async () => {});
    const fake = createFakeClient({ disconnect });
    const service = createPrismaCatalogueService(fake.client);
    await service.close();
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it('source scan: MCP production files contain no forbidden imports or write tokens', () => {
    const dir = __dirname;
    const expected = [
      'catalogueService.ts',
      'config.ts',
      'errors.ts',
      'main.ts',
      'server.ts',
      'shape.ts',
      'tools.ts',
    ];
    const files = readdirSync(dir)
      .filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
      .sort();
    expect(files).toEqual(expected);

    const forbidden = [
      { label: 'Prisma singleton', pattern: /lib\/prisma/ },
      { label: 'env config module', pattern: /config\/env/ },
      { label: 'catalogue import service', pattern: /catalogueImportService/ },
      { label: '$executeRaw', pattern: /\$executeRaw/ },
      { label: '$queryRawUnsafe', pattern: /\$queryRawUnsafe/ },
      { label: 'write method call', pattern: /\.(?:update|updateMany|upsert|create|createMany|delete|deleteMany)\s*\(/ },
      { label: 'appSetting mutation', pattern: /appSetting\s*\.\s*(?:upsert|update|create|delete)/ },
      { label: 'stdout console call', pattern: /console\.(?:log|info|debug)\s*\(/ },
    ];

    for (const file of files) {
      const source = readFileSync(path.join(dir, file), 'utf8');
      for (const rule of forbidden) {
        expect(source, `${file} must not contain ${rule.label}`).not.toMatch(rule.pattern);
      }
    }
  });
});
