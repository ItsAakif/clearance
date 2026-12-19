// Transport-neutral, read-only catalogue service used by the MCP tools.
//
// The Prisma implementation exposes only an allow-listed read surface:
//   $queryRaw (parameterised Prisma.sql only), jobListing.findUnique/findMany/count,
//   company.findMany, appSetting.findUnique, and optional $disconnect for shutdown.
// It never imports the backend Prisma singleton or env module, and the store it
// builds has no `appSetting` property, so the shared facet cache is a no-op and
// facets are always computed live.

import { Prisma } from '@prisma/client';
import type { PrismaClient } from '@prisma/client';
import {
  buildCataloguePlan,
  catalogueQuery,
  catalogueQuerySchema,
  emptyFacets,
  type CatalogueQueryInput,
  type CatalogueSort,
  type CatalogueStore,
  type PostedWithinDays,
} from '../search/query.js';
import {
  buildSearchDocument,
  type SearchDocument,
  type RegionId,
  type SeniorityLevel,
  type SpecializationId,
  type WorkMode,
} from '../search/document.js';
import { buildCatalogueWhere, createPrismaCatalogueStore } from '../search/store.js';
import { getCatalogueInsights } from '../search/insights.js';
import { validateInput } from '../shared/validation.js';
import { checkLiveness } from '../jobSources/liveness.js';
import { ToolError } from './errors.js';
import {
  shapeFacetsWithCap,
  shapeJobDetail,
  shapeJobSummary,
  toIsoStringOrNull,
  type CappedFacets,
  type FacetGroupName,
  type JobDetail,
  type JobSummary,
} from './shape.js';

/**
 * AppSetting key holding the last snapshot import timestamp. Mirrors the value
 * documented in the catalogue import feature; that module is deliberately not
 * imported here because it pulls the default Prisma singleton and job routes.
 */
export const CATALOGUE_IMPORTED_AT_KEY = 'catalogue:importedAt';

const DAY_MS = 24 * 60 * 60 * 1000;

export interface FilterInput {
  q?: string;
  location?: string;
  workMode?: WorkMode[];
  seniority?: SeniorityLevel[];
  specialization?: SpecializationId[];
  skills?: string[];
  salaryMin?: number;
  postedWithin?: PostedWithinDays;
  source?: string[];
  company?: string;
}

export interface SearchJobsInput extends FilterInput {
  sort?: CatalogueSort;
  page?: number;
  limit?: number;
}

export interface GetJobInput {
  id: string;
  includeDescription?: boolean;
  maxDescriptionChars?: number;
}

export interface FacetsInput extends FilterInput {
  facetLimit?: number;
}

export interface CheckJobsOpenInput {
  ids: string[];
  live?: boolean;
}

export interface CompanyInput {
  name: string;
  limit?: number;
  facetLimit?: number;
  includeRegistry?: boolean;
}

export interface SearchJobsResult {
  jobs: JobSummary[];
  page: number;
  limit: number;
  total: number;
  totalPages: number;
  hasMore: boolean;
  sort: CatalogueSort;
}

export interface JobDetailResult {
  job: JobDetail;
}

export interface FacetsResult {
  facets: CappedFacets;
  meta: {
    facetLimit: number;
    truncatedGroups: FacetGroupName[];
  };
}

export interface CatalogueStatsResult {
  totalListings: number;
  activeListings: number;
  inactiveListings: number;
  lastSnapshotImportAt: string | null;
  postedLast30: number;
  topSkills: Array<{ skill: string; count: number }>;
  workMode: Array<{ mode: 'remote' | 'hybrid'; count: number }>;
  seniority: Array<{ level: string; count: number }>;
  salaryByRegion: Array<{ region: string; currency: string; median: number; count: number }>;
  topCompanies: Array<{ company: string; count: number }>;
  workModeStated: number;
  seniorityStated: number;
  generatedAt: string;
}

export type LiveProbeResult =
  | { status: 'dead' | 'not_dead'; url: string; checkedAt: string }
  | { status: 'skipped_no_url' };

export type CheckJobsOpenItem =
  | { id: string; found: false }
  | {
      id: string;
      found: true;
      title: string;
      company: string;
      storedStatus: 'active' | 'inactive';
      isActive: boolean;
      lastVerifiedAt: string | null;
      verificationAgeDays: number | null;
      postedAt: string | null;
      firstSeenAt: string | null;
      liveProbe?: LiveProbeResult;
    };

export interface CheckJobsOpenResult {
  results: CheckJobsOpenItem[];
}

export interface CompanyCareerPageSummary {
  url: string;
  host: string;
  provider: string | null;
  tier: number;
  verifyStatus: string;
  resultCount: number;
  lastCheckedAt: string | null;
}

export interface CompanyRegistryMatch {
  slug: string;
  name: string;
  websiteUrl: string | null;
  hqCountry: string | null;
  industries: unknown;
  registrySource: string;
  careerPages: CompanyCareerPageSummary[];
}

export interface CompanyResult {
  query: string;
  matchMode: 'case_insensitive_contains';
  totalActiveListings: number;
  matchedCompanyNames: Array<{ company: string; count: number }>;
  recentJobs: JobSummary[];
  facets: CappedFacets;
  meta: {
    facetLimit: number;
    truncatedGroups: FacetGroupName[];
  };
  registryMatches: CompanyRegistryMatch[];
}

export interface CatalogueReadService {
  searchJobs(input: SearchJobsInput): Promise<SearchJobsResult>;
  getJob(input: GetJobInput): Promise<JobDetailResult>;
  facets(input: FacetsInput): Promise<FacetsResult>;
  stats(): Promise<CatalogueStatsResult>;
  checkJobsOpen(input: CheckJobsOpenInput): Promise<CheckJobsOpenResult>;
  company(input: CompanyInput): Promise<CompanyResult>;
  close(): Promise<void>;
}

/** The allow-listed read-only slice of Prisma used by the MCP service. */
export interface CatalogueReadClient {
  $queryRaw: PrismaClient['$queryRaw'];
  jobListing: Pick<PrismaClient['jobListing'], 'findUnique' | 'findMany' | 'count'>;
  company: Pick<PrismaClient['company'], 'findMany'>;
  appSetting: Pick<PrismaClient['appSetting'], 'findUnique'>;
  $disconnect?: () => Promise<void>;
}

export interface CatalogueReadServiceDeps {
  probeLiveness?: (url: string) => Promise<boolean>;
}

interface CompanyRegistryRow {
  slug: string;
  name: string;
  websiteUrl: string | null;
  hqCountry: string | null;
  industries: unknown;
  registrySource: string;
  careerPages: Array<{
    url: string;
    host: string;
    provider: string | null;
    tier: number;
    verifyStatus: string;
    resultCount: number;
    lastCheckedAt: Date | string | null;
  }>;
}

function pickFilterInput(input: FilterInput): Record<string, unknown> {
  const filter: Record<string, unknown> = {};
  if (input.q !== undefined) filter.q = input.q;
  if (input.location !== undefined) filter.location = input.location;
  if (input.workMode !== undefined) filter.workMode = input.workMode;
  if (input.seniority !== undefined) filter.seniority = input.seniority;
  if (input.specialization !== undefined) filter.specialization = input.specialization;
  if (input.skills !== undefined) filter.skills = input.skills;
  if (input.salaryMin !== undefined) filter.salaryMin = input.salaryMin;
  if (input.postedWithin !== undefined) filter.postedWithin = input.postedWithin;
  if (input.source !== undefined) filter.source = input.source;
  if (input.company !== undefined) filter.company = input.company;
  return filter;
}

function blankToNull(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return value.trim().length > 0 ? value : null;
}

export function createPrismaCatalogueService(
  client: CatalogueReadClient,
  deps: CatalogueReadServiceDeps = {},
): CatalogueReadService {
  const probeLiveness = deps.probeLiveness ?? checkLiveness;
  const readOnlySql: Pick<PrismaClient, '$queryRaw'> = {
    $queryRaw: client.$queryRaw.bind(client) as PrismaClient['$queryRaw'],
  };
  const store = createPrismaCatalogueStore(readOnlySql);
  const pageOnlyStore: CatalogueStore = {
    page: store.page,
    facets: async () => emptyFacets(),
  };

  return {
    async searchJobs(input: SearchJobsInput): Promise<SearchJobsResult> {
      const page = input.page ?? 1;
      const limit = input.limit ?? 10;
      const q = typeof input.q === 'string' ? input.q.trim() : '';
      const sort: CatalogueSort = input.sort ?? (q.length > 0 ? 'relevance' : 'newest');
      const queryInput = {
        ...pickFilterInput(input),
        sort,
        page,
        limit,
      };
      const result = await catalogueQuery(pageOnlyStore, queryInput);
      const total = result.meta.total;
      return {
        jobs: result.data.map(shapeJobSummary),
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
        hasMore: page * limit < total,
        sort,
      };
    },

    async getJob(input: GetJobInput): Promise<JobDetailResult> {
      const row = await client.jobListing.findUnique({
        where: { id: input.id },
        select: {
          id: true,
          title: true,
          company: true,
          location: true,
          source: true,
          sourceUrl: true,
          applyUrl: true,
          postedAt: true,
          firstSeenAt: true,
          isActive: true,
          lastVerifiedAt: true,
          description: true,
          searchDocument: true,
        },
      });
      if (!row) {
        throw new ToolError('job_not_found', 'Job listing not found');
      }

      const stored = row.searchDocument;
      const hasStored = stored !== null && typeof stored === 'object' && !Array.isArray(stored);
      const derived: Partial<SearchDocument> = hasStored
        ? (stored as unknown as Partial<SearchDocument>)
        : buildSearchDocument({
            id: row.id,
            title: row.title,
            company: row.company,
            location: row.location,
            source: row.source,
            sourceUrl: row.sourceUrl,
            applyUrl: row.applyUrl,
            postedAt: row.postedAt,
            firstSeenAt: row.firstSeenAt,
            isActive: row.isActive,
            description: row.description,
          });

      const job = shapeJobDetail(
        {
          id: row.id,
          title: row.title,
          company: row.company,
          location: row.location,
          source: row.source,
          sourceUrl: row.sourceUrl,
          applyUrl: row.applyUrl,
          postedAt: row.postedAt,
          firstSeenAt: row.firstSeenAt,
          isActive: row.isActive,
          lastVerifiedAt: row.lastVerifiedAt,
          description: row.description,
        },
        derived,
        {
          includeDescription: input.includeDescription ?? true,
          maxDescriptionChars: input.maxDescriptionChars ?? 8000,
        },
      );
      return { job };
    },

    async facets(input: FacetsInput): Promise<FacetsResult> {
      const validated = validateInput(
        catalogueQuerySchema,
        pickFilterInput(input),
      ) as CatalogueQueryInput;
      const plan = buildCataloguePlan(validated, new Date());
      const rawFacets = await store.facets(plan);
      const facetLimit = input.facetLimit ?? 20;
      const capped = shapeFacetsWithCap(rawFacets, facetLimit);
      return {
        facets: capped.facets,
        meta: { facetLimit, truncatedGroups: capped.truncatedGroups },
      };
    },

    async stats(): Promise<CatalogueStatsResult> {
      const [insights, totalRaw, activeRaw, imported] = await Promise.all([
        getCatalogueInsights(readOnlySql),
        client.jobListing.count(),
        client.jobListing.count({ where: { isActive: true } }),
        client.appSetting.findUnique({
          where: { key: CATALOGUE_IMPORTED_AT_KEY },
          select: { value: true },
        }),
      ]);
      const totalListings = Number(totalRaw);
      const activeListings = Number(activeRaw);
      const importedValue =
        typeof imported?.value === 'string' && imported.value.trim().length > 0
          ? imported.value.trim()
          : null;
      return {
        totalListings,
        activeListings,
        inactiveListings: totalListings - activeListings,
        lastSnapshotImportAt: importedValue,
        postedLast30: insights.postedLast30,
        topSkills: insights.topSkills,
        workMode: insights.workMode,
        seniority: insights.seniority,
        salaryByRegion: insights.salaryByRegion,
        topCompanies: insights.topCompanies,
        workModeStated: insights.workModeStated,
        seniorityStated: insights.seniorityStated,
        generatedAt: insights.updatedAt,
      };
    },

    async checkJobsOpen(input: CheckJobsOpenInput): Promise<CheckJobsOpenResult> {
      const ids = input.ids;
      const rows = await client.jobListing.findMany({
        where: { id: { in: ids } },
        select: {
          id: true,
          title: true,
          company: true,
          isActive: true,
          lastVerifiedAt: true,
          postedAt: true,
          firstSeenAt: true,
          applyUrl: true,
          sourceUrl: true,
        },
      });
      const byId = new Map<string, (typeof rows)[number]>();
      for (const row of rows) {
        if (!byId.has(row.id)) byId.set(row.id, row);
      }
      const now = new Date();
      const nowMs = now.getTime();
      const live = input.live === true;

      const results = await Promise.all(
        ids.map(async (id): Promise<CheckJobsOpenItem> => {
          const row = byId.get(id);
          if (!row) return { id, found: false };

          const isActive = row.isActive === true;
          const lastVerifiedAt = toIsoStringOrNull(row.lastVerifiedAt);
          const verificationAgeDays =
            lastVerifiedAt !== null
              ? Math.floor((nowMs - Date.parse(lastVerifiedAt)) / DAY_MS)
              : null;

          const base = {
            id,
            found: true as const,
            title: row.title,
            company: row.company,
            storedStatus: (isActive ? 'active' : 'inactive') as 'active' | 'inactive',
            isActive,
            lastVerifiedAt,
            verificationAgeDays,
            postedAt: toIsoStringOrNull(row.postedAt),
            firstSeenAt: toIsoStringOrNull(row.firstSeenAt),
          };

          if (!live) return base;

          const url = row.applyUrl || row.sourceUrl || null;
          if (!url) {
            return { ...base, liveProbe: { status: 'skipped_no_url' } };
          }

          let alive = true;
          try {
            alive = await probeLiveness(url);
          } catch {
            alive = true; // permissive checkLiveness semantics: network trouble is not a dead signal
          }
          const checkedAt = new Date().toISOString();
          return {
            ...base,
            liveProbe: {
              status: alive ? 'not_dead' : 'dead',
              url,
              checkedAt,
            },
          };
        }),
      );

      return { results };
    },

    async company(input: CompanyInput): Promise<CompanyResult> {
      const name = input.name.trim();
      const limit = input.limit ?? 5;
      const facetLimit = input.facetLimit ?? 20;
      const includeRegistry = input.includeRegistry !== false;

      const validated = validateInput(catalogueQuerySchema, {
        company: name,
        sort: 'newest',
        page: 1,
        limit,
      }) as CatalogueQueryInput;
      const now = new Date();
      const plan = buildCataloguePlan(validated, now);
      const where = buildCatalogueWhere(plan);

      const matchedNamesPromise = readOnlySql.$queryRaw<
        Array<{ company: unknown; count: unknown }>
      >(
        Prisma.sql`SELECT coalesce("searchDocument"->>'company', "company") AS company, count(*)::int AS count FROM "JobListing" WHERE ${where} GROUP BY 1 ORDER BY count DESC, company ASC LIMIT 10`,
      );

      const registryPromise: Promise<CompanyRegistryRow[]> = includeRegistry
        ? client.company.findMany({
            where: { name: { equals: name, mode: 'insensitive' } },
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
          })
        : Promise.resolve([]);

      const [queryResult, rawFacets, nameRows, registryRows] = await Promise.all([
        catalogueQuery(pageOnlyStore, validated, { now }),
        store.facets(plan),
        matchedNamesPromise,
        registryPromise,
      ]);

      const matchedCompanyNames = nameRows
        .map((row) => ({
          company: typeof row.company === 'string' ? row.company : String(row.company ?? ''),
          count: Number(row.count),
        }))
        .filter((row) => row.company.trim().length > 0 && Number.isFinite(row.count));

      const capped = shapeFacetsWithCap(rawFacets, facetLimit);

      const registryMatches: CompanyRegistryMatch[] = includeRegistry
        ? registryRows.slice(0, 3).map((row) => ({
            slug: String(row.slug),
            name: String(row.name),
            websiteUrl: blankToNull(row.websiteUrl),
            hqCountry: blankToNull(row.hqCountry),
            industries: row.industries ?? null,
            registrySource: String(row.registrySource),
            careerPages: Array.isArray(row.careerPages)
              ? row.careerPages.slice(0, 5).map((page) => ({
                  url: String(page.url),
                  host: String(page.host),
                  provider: blankToNull(page.provider),
                  tier: Number(page.tier),
                  verifyStatus: String(page.verifyStatus),
                  resultCount: Number(page.resultCount),
                  lastCheckedAt: toIsoStringOrNull(page.lastCheckedAt),
                }))
              : [],
          }))
        : [];

      return {
        query: name,
        matchMode: 'case_insensitive_contains',
        totalActiveListings: queryResult.meta.total,
        matchedCompanyNames,
        recentJobs: queryResult.data.map(shapeJobSummary),
        facets: capped.facets,
        meta: { facetLimit, truncatedGroups: capped.truncatedGroups },
        registryMatches,
      };
    },

    async close(): Promise<void> {
      if (typeof client.$disconnect === 'function') {
        await client.$disconnect();
      }
    },
  };
}
