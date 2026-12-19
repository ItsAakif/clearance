import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CATALOGUE_PAGE_TOO_DEEP_CODE,
  CatalogueError,
} from '../search/query.js';
import { ValidationError } from '../shared/validation.js';
import type {
  CatalogueReadService,
  CheckJobsOpenResult,
  CompanyResult,
  FacetsResult,
  JobDetailResult,
  SearchJobsResult,
} from './catalogueService.js';
import { ToolError } from './errors.js';
import { toSdkInputSchema } from './server.js';
import {
  TOOL_NAMES,
  catalogueStatsInputSchema,
  checkJobsOpenInputSchema,
  companyInputSchema,
  createTools,
  facetsInputSchema,
  getJobInputSchema,
  searchJobsInputSchema,
  type ToolDefinition,
} from './tools.js';

const EMPTY_FACETS = {
  region: {},
  workMode: {},
  seniority: {},
  specialization: {},
  skills: {},
  source: {},
  postedWithin: {},
};

const JOB_SUMMARY = {
  id: 'j1',
  title: 'Senior Backend Engineer',
  company: 'Acme',
  location: 'Remote - US',
  source: 'greenhouse',
  workMode: 'remote' as const,
  seniority: 'senior' as const,
  specialization: 'backend-engineer',
  skills: ['typescript'],
  salary: { min: 150000, max: 180000, currency: 'USD' as const },
  region: 'us' as const,
  postedAt: '2026-10-29T12:00:00.000Z',
  firstSeenAt: '2026-10-29T13:00:00.000Z',
  isActive: true,
  applyUrl: 'https://example.com/apply',
  sourceUrl: 'https://example.com/job',
  descriptionExcerpt: 'Build APIs.',
  ghost: { level: 'clear' as const, evidence: [] },
};

const SEARCH_FIXTURE: SearchJobsResult = {
  jobs: [JOB_SUMMARY],
  page: 1,
  limit: 10,
  total: 1,
  totalPages: 1,
  hasMore: false,
  sort: 'newest',
};

const JOB_DETAIL_FIXTURE: JobDetailResult = {
  job: {
    id: 'j1',
    title: 'Senior Backend Engineer',
    company: 'Acme',
    location: 'Remote - US',
    source: 'greenhouse',
    sourceUrl: 'https://example.com/job',
    applyUrl: 'https://example.com/apply',
    postedAt: '2026-10-29T12:00:00.000Z',
    firstSeenAt: '2026-10-29T13:00:00.000Z',
    lastVerifiedAt: '2026-10-29T14:00:00.000Z',
    isActive: true,
    workMode: 'remote',
    seniority: 'senior',
    specialization: 'backend-engineer',
    skills: ['typescript'],
    salary: { min: 150000, max: 180000, currency: 'USD' },
    region: 'us',
    descriptionExcerpt: 'Build APIs.',
    description: 'Build APIs with TypeScript.',
    descriptionTotalChars: 28,
    descriptionTruncated: false,
    descriptionFormat: 'text',
  },
};

const FACETS_FIXTURE: FacetsResult = {
  facets: EMPTY_FACETS,
  meta: { facetLimit: 20, truncatedGroups: [] },
};

const CHECK_FIXTURE: CheckJobsOpenResult = {
  results: [
    {
      id: 'j1',
      found: true,
      title: 'Senior Backend Engineer',
      company: 'Acme',
      storedStatus: 'active',
      isActive: true,
      lastVerifiedAt: null,
      verificationAgeDays: null,
      postedAt: null,
      firstSeenAt: null,
    },
  ],
};

const COMPANY_FIXTURE: CompanyResult = {
  query: 'Acme',
  matchMode: 'case_insensitive_contains',
  totalActiveListings: 1,
  matchedCompanyNames: [{ company: 'Acme', count: 1 }],
  recentJobs: [JOB_SUMMARY],
  facets: EMPTY_FACETS,
  meta: { facetLimit: 20, truncatedGroups: [] },
  registryMatches: [],
};

function makeService(overrides: Partial<CatalogueReadService> = {}): CatalogueReadService {
  return {
    searchJobs: vi.fn(async () => SEARCH_FIXTURE),
    getJob: vi.fn(async () => JOB_DETAIL_FIXTURE),
    facets: vi.fn(async () => FACETS_FIXTURE),
    stats: vi.fn(async () => ({
      totalListings: 10,
      activeListings: 8,
      inactiveListings: 2,
      lastSnapshotImportAt: null,
      postedLast30: 3,
      topSkills: [],
      workMode: [],
      seniority: [],
      salaryByRegion: [],
      topCompanies: [],
      workModeStated: 0,
      seniorityStated: 0,
      generatedAt: '2026-10-30T12:00:00.000Z',
    })),
    checkJobsOpen: vi.fn(async () => CHECK_FIXTURE),
    company: vi.fn(async () => COMPANY_FIXTURE),
    close: vi.fn(async () => {}),
    ...overrides,
  };
}

function toolByName(tools: ToolDefinition[], name: (typeof TOOL_NAMES)[number]): ToolDefinition {
  const tool = tools.find((entry) => entry.name === name);
  if (!tool) throw new Error(`missing tool ${name}`);
  return tool;
}

function parseErrorText(result: { content: Array<{ type: string; text: string }> }): {
  code: string;
  message: string;
} {
  expect(result.content).toHaveLength(1);
  const parsed = JSON.parse(result.content[0].text) as {
    error: { code: string; message: string };
  };
  return parsed.error;
}

describe('MCP tool schemas', () => {
  it('search_jobs defaults and bounds', () => {
    expect(searchJobsInputSchema.parse({})).toEqual({ page: 1, limit: 10 });
    expect(searchJobsInputSchema.parse({ q: '  backend  ', company: ' Acme ' })).toEqual({
      q: 'backend',
      company: 'Acme',
      page: 1,
      limit: 10,
    });
    expect(searchJobsInputSchema.safeParse({ limit: 21 }).success).toBe(false);
    expect(searchJobsInputSchema.safeParse({ limit: 0 }).success).toBe(false);
    expect(searchJobsInputSchema.safeParse({ limit: 1.5 }).success).toBe(false);
    expect(searchJobsInputSchema.safeParse({ limit: '10' }).success).toBe(false);
    expect(searchJobsInputSchema.safeParse({ page: 0 }).success).toBe(false);
    expect(searchJobsInputSchema.safeParse({ page: 1.2 }).success).toBe(false);
    expect(searchJobsInputSchema.safeParse({ sort: 'oldest' }).success).toBe(false);
    expect(searchJobsInputSchema.safeParse({ sort: 'relevance' }).success).toBe(true);
    expect(searchJobsInputSchema.safeParse({ sort: 'newest' }).success).toBe(true);
    expect(searchJobsInputSchema.safeParse({ q: 'x'.repeat(201) }).success).toBe(false);
    expect(searchJobsInputSchema.safeParse({ q: 'x'.repeat(200) }).success).toBe(true);
    expect(searchJobsInputSchema.safeParse({ location: 'x'.repeat(81) }).success).toBe(false);
    expect(searchJobsInputSchema.safeParse({ workMode: ['onsite'] }).success).toBe(false);
    expect(searchJobsInputSchema.safeParse({ workMode: ['remote', 'hybrid'] }).success).toBe(true);
    expect(searchJobsInputSchema.safeParse({ workMode: ['remote', 'hybrid', 'remote'] }).success).toBe(false);
    expect(searchJobsInputSchema.safeParse({ seniority: ['expert'] }).success).toBe(false);
    expect(searchJobsInputSchema.safeParse({ specialization: ['astronaut'] }).success).toBe(false);
    expect(searchJobsInputSchema.safeParse({ postedWithin: 2 }).success).toBe(false);
    expect(searchJobsInputSchema.safeParse({ postedWithin: '7' }).success).toBe(false);
    expect(searchJobsInputSchema.safeParse({ postedWithin: 30 }).success).toBe(true);
    expect(searchJobsInputSchema.safeParse({ salaryMin: -1 }).success).toBe(false);
    expect(searchJobsInputSchema.safeParse({ salaryMin: 1_000_001 }).success).toBe(false);
    expect(searchJobsInputSchema.safeParse({ salaryMin: 1.5 }).success).toBe(false);
    expect(searchJobsInputSchema.safeParse({ salaryMin: 120000 }).success).toBe(true);
    expect(searchJobsInputSchema.safeParse({ skills: [''] }).success).toBe(false);
    expect(searchJobsInputSchema.safeParse({ skills: ['   '] }).success).toBe(false);
    expect(searchJobsInputSchema.safeParse({ skills: ['x'.repeat(51)] }).success).toBe(false);
    expect(searchJobsInputSchema.safeParse({ skills: Array(21).fill('x') }).success).toBe(false);
    expect(searchJobsInputSchema.safeParse({ source: [''] }).success).toBe(false);
    expect(searchJobsInputSchema.safeParse({ source: Array(21).fill('x') }).success).toBe(false);
    expect(searchJobsInputSchema.safeParse({ company: 'x'.repeat(101) }).success).toBe(false);
    expect(searchJobsInputSchema.safeParse({ unknownKey: true }).success).toBe(false);
  });

  it('get_job defaults, bounds and unknown-key rejection', () => {
    expect(getJobInputSchema.parse({ id: '  j1  ' })).toEqual({
      id: 'j1',
      includeDescription: true,
      maxDescriptionChars: 8000,
    });
    expect(getJobInputSchema.parse({
      id: 'j1',
      includeDescription: false,
      maxDescriptionChars: 20_000,
    })).toEqual({ id: 'j1', includeDescription: false, maxDescriptionChars: 20_000 });
    expect(getJobInputSchema.safeParse({ id: '' }).success).toBe(false);
    expect(getJobInputSchema.safeParse({ id: '   ' }).success).toBe(false);
    expect(getJobInputSchema.safeParse({ id: 'x'.repeat(101) }).success).toBe(false);
    expect(getJobInputSchema.safeParse({ id: 'j1', maxDescriptionChars: 999 }).success).toBe(false);
    expect(getJobInputSchema.safeParse({ id: 'j1', maxDescriptionChars: 20_001 }).success).toBe(false);
    expect(getJobInputSchema.safeParse({ id: 'j1', maxDescriptionChars: 1000 }).success).toBe(true);
    expect(getJobInputSchema.safeParse({ id: 'j1', includeDescription: 'yes' }).success).toBe(false);
    expect(getJobInputSchema.safeParse({ id: 'j1', extra: 1 }).success).toBe(false);
  });

  it('facets defaults, bounds and no pagination/sort keys', () => {
    expect(facetsInputSchema.parse({})).toEqual({ facetLimit: 20 });
    expect(facetsInputSchema.safeParse({ facetLimit: 0 }).success).toBe(false);
    expect(facetsInputSchema.safeParse({ facetLimit: 101 }).success).toBe(false);
    expect(facetsInputSchema.safeParse({ facetLimit: 100 }).success).toBe(true);
    expect(facetsInputSchema.safeParse({ page: 1 }).success).toBe(false);
    expect(facetsInputSchema.safeParse({ limit: 10 }).success).toBe(false);
    expect(facetsInputSchema.safeParse({ sort: 'newest' }).success).toBe(false);
    expect(facetsInputSchema.safeParse({ workMode: ['remote'], company: 'Acme' }).success).toBe(true);
  });

  it('catalogue_stats accepts only an empty object', () => {
    expect(catalogueStatsInputSchema.parse({})).toEqual({});
    expect(catalogueStatsInputSchema.safeParse({ anything: true }).success).toBe(false);
    expect(catalogueStatsInputSchema.safeParse(null).success).toBe(false);
    expect(catalogueStatsInputSchema.safeParse('nope').success).toBe(false);
  });

  it('check_jobs_open bounds ids and defaults live to false', () => {
    expect(checkJobsOpenInputSchema.parse({ ids: [' a '] })).toEqual({ ids: ['a'], live: false });
    expect(checkJobsOpenInputSchema.safeParse({ ids: [] }).success).toBe(false);
    expect(checkJobsOpenInputSchema.safeParse({ ids: ['a', 'b', 'c', 'd', 'e', 'f'] }).success).toBe(false);
    expect(checkJobsOpenInputSchema.safeParse({ ids: ['a', 'b', 'c', 'd', 'e'] }).success).toBe(true);
    expect(checkJobsOpenInputSchema.safeParse({ ids: [''] }).success).toBe(false);
    expect(checkJobsOpenInputSchema.safeParse({ ids: ['x'.repeat(101)] }).success).toBe(false);
    expect(checkJobsOpenInputSchema.safeParse({ ids: ['a'], live: 'true' }).success).toBe(false);
    expect(checkJobsOpenInputSchema.safeParse({ ids: ['a'], extra: 1 }).success).toBe(false);
  });

  it('company schema defaults and bounds', () => {
    expect(companyInputSchema.parse({ name: ' Acme ' })).toEqual({
      name: 'Acme',
      limit: 5,
      facetLimit: 20,
      includeRegistry: true,
    });
    expect(companyInputSchema.safeParse({ name: '' }).success).toBe(false);
    expect(companyInputSchema.safeParse({ name: 'x'.repeat(101) }).success).toBe(false);
    expect(companyInputSchema.safeParse({ name: 'Acme', limit: 0 }).success).toBe(false);
    expect(companyInputSchema.safeParse({ name: 'Acme', limit: 11 }).success).toBe(false);
    expect(companyInputSchema.safeParse({ name: 'Acme', limit: 10 }).success).toBe(true);
    expect(companyInputSchema.safeParse({ name: 'Acme', facetLimit: 0 }).success).toBe(false);
    expect(companyInputSchema.safeParse({ name: 'Acme', facetLimit: 101 }).success).toBe(false);
    expect(companyInputSchema.safeParse({ name: 'Acme', includeRegistry: false }).success).toBe(true);
    expect(companyInputSchema.safeParse({ name: 'Acme', extra: 1 }).success).toBe(false);
  });

  it('exposes exactly the six tools with required warnings in descriptions', () => {
    const tools = createTools(makeService());
    expect(tools.map((tool) => tool.name)).toEqual([...TOOL_NAMES]);
    expect(tools).toHaveLength(6);
    for (const tool of tools) {
      expect(tool.description).toContain('untrusted third-party content');
    }
    const search = toolByName(tools, 'search_jobs');
    expect(search.description).toContain('active stored listings only');
    expect(search.description).toContain('not proof');
    expect(search.description).toContain('280-character descriptionExcerpt');
    expect(search.description).toContain('limit defaults to 10');
    expect(search.description).toContain('page_too_deep');
    expect(search.description).not.toContain('full description returned');

    const get = toolByName(tools, 'get_job');
    expect(get.description).toContain('including inactive rows');
    expect(get.description).toContain('8000');
    expect(get.description).toContain('20000');
    expect(get.description).toContain('includeDescription=false');
    expect(get.description).toContain('no live probe');

    const facets = toolByName(tools, 'facets');
    expect(facets.description).toContain('active stored listings only');
    expect(facets.description).toContain('truncatedGroups');
    expect(facets.description).toContain('facetLimit');
    expect(facets.description).toContain('No pagination');

    const stats = toolByName(tools, 'catalogue_stats');
    expect(stats.description).toContain('totalListings');
    expect(stats.description).toContain('activeListings');
    expect(stats.description).toContain('not a live-open guarantee');

    const check = toolByName(tools, 'check_jobs_open');
    expect(check.description).toContain('zero network calls');
    expect(check.description).toContain('5-second timeout');
    expect(check.description).toContain('parallel');
    expect(check.description).toContain('dead');
    expect(check.description).toContain('not_dead');
    expect(check.description).toContain('not proof');
    expect(check.description).toContain('skipped_no_url');

    const company = toolByName(tools, 'company');
    expect(company.description).toContain('substring');
    expect(company.description).toContain('matchedCompanyNames');
    expect(company.description).toContain('includeRegistry');
    expect(company.description).toContain('active stored listings only');
  });

  it('SDK input schemas advertise strict JSON Schema with caps', () => {
    const tools = createTools(makeService());
    for (const tool of tools) {
      const adapted = toSdkInputSchema(tool.inputSchema) as unknown as {
        '~standard': {
          jsonSchema: { input: (options: { target: string }) => Record<string, unknown> };
        };
      };
      const json = adapted['~standard'].jsonSchema.input({ target: 'draft-2020-12' });
      expect(json.type).toBe('object');
      expect(json.additionalProperties).toBe(false);
    }
    const search = toolByName(tools, 'search_jobs');
    const searchJson = (toSdkInputSchema(search.inputSchema) as unknown as {
      '~standard': {
        jsonSchema: { input: (options: { target: string }) => { properties?: Record<string, any> } };
      };
    })['~standard'].jsonSchema.input({ target: 'draft-2020-12' });
    expect(searchJson.properties?.limit?.maximum).toBe(20);
    expect(searchJson.properties?.limit?.default).toBe(10);
  });
});

describe('MCP tool handlers', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns one compact JSON text part for success', async () => {
    const service = makeService();
    const tools = createTools(service);
    const result = await toolByName(tools, 'search_jobs').execute({ q: 'engineer' });
    expect(result.isError).toBeUndefined();
    expect(result.content).toHaveLength(1);
    expect(result.content[0].type).toBe('text');
    expect(result.content[0].text).toBe(JSON.stringify(SEARCH_FIXTURE));
    expect(result.content[0].text).not.toContain('\n');
    expect(service.searchJobs).toHaveBeenCalledWith({
      q: 'engineer',
      page: 1,
      limit: 10,
    });
  });

  it('applies defaults before calling the service', async () => {
    const service = makeService();
    const tools = createTools(service);

    await toolByName(tools, 'search_jobs').execute({});
    expect(service.searchJobs).toHaveBeenCalledWith({ page: 1, limit: 10 });

    await toolByName(tools, 'get_job').execute({ id: 'j1' });
    expect(service.getJob).toHaveBeenCalledWith({
      id: 'j1',
      includeDescription: true,
      maxDescriptionChars: 8000,
    });

    await toolByName(tools, 'facets').execute({ workMode: ['remote'] });
    expect(service.facets).toHaveBeenCalledWith({ workMode: ['remote'], facetLimit: 20 });

    await toolByName(tools, 'check_jobs_open').execute({ ids: ['j1'] });
    expect(service.checkJobsOpen).toHaveBeenCalledWith({ ids: ['j1'], live: false });

    await toolByName(tools, 'company').execute({ name: 'Acme' });
    expect(service.company).toHaveBeenCalledWith({
      name: 'Acme',
      limit: 5,
      facetLimit: 20,
      includeRegistry: true,
    });

    await toolByName(tools, 'catalogue_stats').execute({});
    expect(service.stats).toHaveBeenCalledTimes(1);
  });

  it('serializes each successful tool output as compact JSON', async () => {
    const service = makeService();
    const tools = createTools(service);
    const expected: Record<string, unknown> = {
      search_jobs: SEARCH_FIXTURE,
      get_job: JOB_DETAIL_FIXTURE,
      facets: FACETS_FIXTURE,
      catalogue_stats: await service.stats(),
      check_jobs_open: CHECK_FIXTURE,
      company: COMPANY_FIXTURE,
    };
    const args: Record<string, unknown> = {
      search_jobs: {},
      get_job: { id: 'j1' },
      facets: {},
      catalogue_stats: {},
      check_jobs_open: { ids: ['j1'] },
      company: { name: 'Acme' },
    };
    for (const name of TOOL_NAMES) {
      const result = await toolByName(tools, name).execute(args[name]);
      expect(result.isError).toBeUndefined();
      expect(result.content).toHaveLength(1);
      expect(JSON.parse(result.content[0].text)).toEqual(expected[name]);
    }
  });

  it('invalid direct input returns invalid_input JSON envelope, not a throw', async () => {
    const service = makeService();
    const tools = createTools(service);
    const cases: Array<[(typeof TOOL_NAMES)[number], unknown]> = [
      ['search_jobs', { limit: 21 }],
      ['search_jobs', { unknownKey: true }],
      ['get_job', { id: '' }],
      ['get_job', { id: 'j1', maxDescriptionChars: 999 }],
      ['facets', { page: 1 }],
      ['catalogue_stats', { extra: 1 }],
      ['check_jobs_open', { ids: [] }],
      ['check_jobs_open', { ids: ['a', 'b', 'c', 'd', 'e', 'f'] }],
      ['company', { name: 'Acme', limit: 11 }],
      ['search_jobs', 'not-an-object'],
    ];
    for (const [name, args] of cases) {
      const result = await toolByName(tools, name).execute(args);
      expect(result.isError).toBe(true);
      expect(result.content).toHaveLength(1);
      const error = parseErrorText(result);
      expect(error.code).toBe('invalid_input');
      expect(error.message.length).toBeGreaterThan(0);
      expect(result.content[0].text).not.toContain('\n');
    }
    expect(service.searchJobs).not.toHaveBeenCalled();
    expect(service.getJob).not.toHaveBeenCalled();
    expect(service.facets).not.toHaveBeenCalled();
    expect(service.stats).not.toHaveBeenCalled();
    expect(service.checkJobsOpen).not.toHaveBeenCalled();
    expect(service.company).not.toHaveBeenCalled();
  });

  it('maps ToolError job_not_found safely', async () => {
    const service = makeService({
      getJob: vi.fn(async () => {
        throw new ToolError('job_not_found', 'Job listing not found');
      }),
    });
    const result = await toolByName(createTools(service), 'get_job').execute({ id: 'missing' });
    expect(result.isError).toBe(true);
    const error = parseErrorText(result);
    expect(error).toEqual({ code: 'job_not_found', message: 'Job listing not found' });
    expect(result.content[0].text).not.toContain('\n');
  });

  it('maps catalogue_page_too_deep to page_too_deep with guidance', async () => {
    const service = makeService({
      searchJobs: vi.fn(async () => {
        throw new CatalogueError(400, CATALOGUE_PAGE_TOO_DEEP_CODE, 'Page is too deep');
      }),
    });
    const result = await toolByName(createTools(service), 'search_jobs').execute({ page: 1001, limit: 20 });
    expect(result.isError).toBe(true);
    const error = parseErrorText(result);
    expect(error.code).toBe('page_too_deep');
    expect(error.message).toContain('10,000');
    expect(error.message).toContain('Narrow');
    expect(result.content[0].text).not.toContain('\n');
  });

  it('maps ValidationError to invalid_input without echoing the raw validation message', async () => {
    const service = makeService({
      facets: vi.fn(async () => {
        throw new ValidationError('Validation failed: q: raw internal echo');
      }),
    });
    const result = await toolByName(createTools(service), 'facets').execute({});
    expect(result.isError).toBe(true);
    const error = parseErrorText(result);
    expect(error).toEqual({ code: 'invalid_input', message: 'Invalid input' });
    expect(result.content[0].text).not.toContain('raw internal echo');
  });

  it('maps Prisma initialization failure to database_unavailable and logs bounded detail only', async () => {
    const logged: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: any) => {
      logged.push(String(chunk));
      return true;
    });
    const dbError = Object.assign(
      new Error("Can't reach database server at postgresql://user:secret@127.0.0.1:1/clearance"),
      { name: 'PrismaClientInitializationError' },
    );
    const service = makeService({
      stats: vi.fn(async () => {
        throw dbError;
      }),
    });
    const result = await toolByName(createTools(service), 'catalogue_stats').execute({});
    expect(result.isError).toBe(true);
    const error = parseErrorText(result);
    expect(error).toEqual({
      code: 'database_unavailable',
      message: 'Catalogue database is unavailable',
    });
    expect(result.content[0].text).not.toContain('postgresql://');
    expect(result.content[0].text).not.toContain('secret');
    expect(result.content[0].text).not.toContain('\n');
    const stderr = logged.join('');
    expect(stderr).toContain('[clearance-mcp] database_unavailable');
    expect(stderr).toContain('PrismaClientInitializationError');
    expect(stderr).not.toContain('secret');
    expect(stderr).not.toContain('postgresql://');
    expect(stderr).not.toContain('\n    at');
  });

  it('maps unknown failures to a generic internal_error with no stack leaked', async () => {
    const logged: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: any) => {
      logged.push(String(chunk));
      return true;
    });
    const service = makeService({
      company: vi.fn(async () => {
        throw new Error('SQL SELECT * FROM "JobListing" failed');
      }),
    });
    const result = await toolByName(createTools(service), 'company').execute({ name: 'Acme' });
    expect(result.isError).toBe(true);
    const error = parseErrorText(result);
    expect(error.code).toBe('internal_error');
    expect(error.message).toBe('An unexpected error occurred');
    expect(result.content[0].text).not.toContain('SELECT');
    expect(result.content[0].text).not.toContain('JobListing');
    expect(result.content[0].text).not.toContain('\n');
    expect(result.content[0].text).not.toContain('at ');
    const stderr = logged.join('');
    expect(stderr).toContain('[clearance-mcp] internal_error');
    expect(stderr).toContain('SQL SELECT');
    expect(stderr).not.toContain('\n    at');
  });
});
