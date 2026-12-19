// Pure shaping for MCP tool output: compact summaries, bounded details, capped
// facets and safe date/text normalization. No I/O and no MCP SDK imports.

import {
  REGION_IDS,
  SENIORITY_LEVELS,
  deriveExcerpt,
  type SearchDocument,
  type SalaryCurrency,
} from '../search/document.js';
import type { CatalogueFacets } from '../search/query.js';
import { htmlToText } from '../jobSources/htmlText.js';

export type JobWorkMode = 'remote' | 'hybrid';
export type JobSeniority = 'junior' | 'mid' | 'senior' | 'staff' | 'lead' | 'principal';
export type JobRegion = 'us' | 'uk' | 'eu' | 'latam' | 'mena' | 'africa' | 'apac' | 'cis';

export interface JobSalary {
  min: number;
  max: number;
  currency: SalaryCurrency;
}

export interface JobGhost {
  level: 'clear' | 'watch';
  evidence: string[];
}

/** Active browse summary row. Never carries the full description. */
export interface JobSummary {
  id: string;
  title: string;
  company: string;
  location: string | null;
  source: string;
  workMode: JobWorkMode | null;
  seniority: JobSeniority | null;
  specialization: string | null;
  skills: string[];
  salary: JobSalary | null;
  region: JobRegion | null;
  postedAt: string | null;
  firstSeenAt: string | null;
  isActive: boolean;
  applyUrl: string | null;
  sourceUrl: string | null;
  descriptionExcerpt: string;
  ghost: JobGhost;
}

/** Explicit-id detail row; may describe an inactive listing. */
export interface JobDetail {
  id: string;
  title: string;
  company: string;
  location: string | null;
  source: string;
  sourceUrl: string | null;
  applyUrl: string | null;
  postedAt: string | null;
  firstSeenAt: string | null;
  lastVerifiedAt: string | null;
  isActive: boolean;
  workMode: JobWorkMode | null;
  seniority: string | null;
  specialization: string | null;
  skills: string[];
  salary: JobSalary | null;
  region: string | null;
  descriptionExcerpt: string;
  description?: string;
  descriptionTotalChars?: number;
  descriptionTruncated?: boolean;
  descriptionFormat?: 'text';
}

export interface JobDetailRow {
  id: string;
  title: string;
  company: string;
  location: string | null;
  source: string;
  sourceUrl: string | null;
  applyUrl: string | null;
  postedAt: Date | string | null;
  firstSeenAt: Date | string | null;
  isActive: boolean;
  lastVerifiedAt: Date | string | null;
  description: string | null;
}

export interface JobDetailOptions {
  includeDescription: boolean;
  maxDescriptionChars: number;
}

export const FACET_GROUP_NAMES = [
  'region',
  'workMode',
  'seniority',
  'specialization',
  'skills',
  'source',
  'postedWithin',
] as const;
export type FacetGroupName = (typeof FACET_GROUP_NAMES)[number];

export type PostedWithinKey = '1' | '3' | '7' | '14' | '30';
const POSTED_WITHIN_KEYS: readonly PostedWithinKey[] = ['1', '3', '7', '14', '30'];

export interface CappedFacets {
  region: Record<string, number>;
  workMode: Record<string, number>;
  seniority: Record<string, number>;
  specialization: Record<string, number>;
  skills: Record<string, number>;
  source: Record<string, number>;
  postedWithin: Partial<Record<PostedWithinKey, number>>;
}

export interface CappedFacetsResult {
  facets: CappedFacets;
  truncatedGroups: FacetGroupName[];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : [];
}

function asNullableString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function asWorkMode(value: unknown): JobWorkMode | null {
  return value === 'remote' || value === 'hybrid' ? value : null;
}

function asSeniority(value: unknown): JobSeniority | null {
  return typeof value === 'string' && (SENIORITY_LEVELS as readonly string[]).includes(value)
    ? (value as JobSeniority)
    : null;
}

function asRegion(value: unknown): JobRegion | null {
  return typeof value === 'string' && (REGION_IDS as readonly string[]).includes(value)
    ? (value as JobRegion)
    : null;
}

function asSalary(value: unknown): JobSalary | null {
  const record = asRecord(value);
  if (!record) return null;
  const min = typeof record.min === 'number' && Number.isFinite(record.min) ? record.min : null;
  const max = typeof record.max === 'number' && Number.isFinite(record.max) ? record.max : null;
  const currency =
    record.currency === 'USD' || record.currency === 'EUR' || record.currency === 'GBP'
      ? record.currency
      : null;
  if (min === null || max === null || currency === null) return null;
  return { min, max, currency };
}

function asGhost(value: unknown): JobGhost {
  const record = asRecord(value);
  if (!record || (record.level !== 'clear' && record.level !== 'watch')) {
    return { level: 'clear', evidence: [] };
  }
  return { level: record.level, evidence: asStringArray(record.evidence) };
}

/** ISO timestamp string for Date/string input, or null when absent/invalid. */
export function toIsoStringOrNull(value: unknown): string | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length === 0) return null;
    const parsed = new Date(trimmed);
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
  }
  return null;
}

/** HTML -> plain text, whitespace-collapsed to one line, trimmed. */
export function normalizeDescriptionText(raw: string | null | undefined): string {
  return htmlToText(raw ?? '').replace(/\s+/g, ' ').trim();
}

/**
 * Map a SearchDocument row to the active browse summary. Full description is
 * never included; ghost defaults to clear when a fixture omitted it.
 */
export function shapeJobSummary(doc: SearchDocument): JobSummary {
  return {
    id: typeof doc.id === 'string' ? doc.id : String(doc.id ?? ''),
    title: typeof doc.title === 'string' ? doc.title : '',
    company: typeof doc.company === 'string' ? doc.company : '',
    location: asNullableString(doc.location),
    source: typeof doc.source === 'string' ? doc.source : '',
    workMode: asWorkMode(doc.workMode),
    seniority: asSeniority(doc.seniority),
    specialization: asNullableString(doc.specialization),
    skills: asStringArray(doc.skills),
    salary: asSalary(doc.salary),
    region: asRegion(doc.region),
    postedAt: asNullableString(doc.postedAt),
    firstSeenAt: asNullableString(doc.firstSeenAt),
    isActive: true,
    applyUrl: asNullableString(doc.applyUrl),
    sourceUrl: asNullableString(doc.sourceUrl),
    descriptionExcerpt: typeof doc.descriptionExcerpt === 'string' ? doc.descriptionExcerpt : '',
    ghost: asGhost(doc.ghost),
  };
}

/**
 * Map an explicit-id row plus its derived facet fields to the detail shape.
 * Identity/active/verification fields come from the current row; facet fields
 * come from the stored search document when present, else a fresh derivation.
 */
export function shapeJobDetail(
  row: JobDetailRow,
  derived: Partial<SearchDocument> | null,
  options: JobDetailOptions,
): JobDetail {
  const record = asRecord(derived) ?? {};
  const excerpt =
    typeof record.descriptionExcerpt === 'string'
      ? record.descriptionExcerpt
      : deriveExcerpt(row.description ?? '');

  const job: JobDetail = {
    id: row.id,
    title: row.title,
    company: row.company,
    location: asNullableString(row.location),
    source: row.source,
    sourceUrl: asNullableString(row.sourceUrl),
    applyUrl: asNullableString(row.applyUrl),
    postedAt: toIsoStringOrNull(row.postedAt),
    firstSeenAt: toIsoStringOrNull(row.firstSeenAt),
    lastVerifiedAt: toIsoStringOrNull(row.lastVerifiedAt),
    isActive: row.isActive === true,
    workMode: asWorkMode(record.workMode),
    seniority: asNullableString(record.seniority),
    specialization: asNullableString(record.specialization),
    skills: asStringArray(record.skills),
    salary: asSalary(record.salary),
    region: asNullableString(record.region),
    descriptionExcerpt: excerpt,
  };

  if (options.includeDescription) {
    const normalized = normalizeDescriptionText(row.description);
    const totalChars = normalized.length;
    const truncated = totalChars > options.maxDescriptionChars;
    job.description = truncated ? normalized.slice(0, options.maxDescriptionChars) : normalized;
    job.descriptionTotalChars = totalChars;
    job.descriptionTruncated = truncated;
    job.descriptionFormat = 'text';
  }

  return job;
}

function capGroup(
  value: unknown,
  limit: number,
): { values: Record<string, number>; truncated: boolean } {
  const record = asRecord(value) ?? {};
  const entries = Object.entries(record)
    .map(([key, count]) => ({ key, count: Number(count) }))
    .filter((entry) => entry.key.length > 0 && Number.isFinite(entry.count))
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
  const values: Record<string, number> = {};
  for (const entry of entries.slice(0, limit)) {
    values[entry.key] = entry.count;
  }
  return { values, truncated: entries.length > limit };
}

/**
 * Cap each facet group to its first `facetLimit` entries (highest counts first,
 * key ascending tie-break) and report groups whose full map was larger.
 * postedWithin is cumulative and keeps only the known bucket keys.
 */
export function shapeFacetsWithCap(facets: CatalogueFacets, facetLimit: number): CappedFacetsResult {
  const limit = Math.max(0, Math.floor(facetLimit));
  const truncatedGroups: FacetGroupName[] = [];

  const region = capGroup(facets.region, limit);
  if (region.truncated) truncatedGroups.push('region');
  const workMode = capGroup(facets.workMode, limit);
  if (workMode.truncated) truncatedGroups.push('workMode');
  const seniority = capGroup(facets.seniority, limit);
  if (seniority.truncated) truncatedGroups.push('seniority');
  const specialization = capGroup(facets.specialization, limit);
  if (specialization.truncated) truncatedGroups.push('specialization');
  const skills = capGroup(facets.skills, limit);
  if (skills.truncated) truncatedGroups.push('skills');
  const source = capGroup(facets.source, limit);
  if (source.truncated) truncatedGroups.push('source');
  const postedRaw = capGroup(facets.postedWithin, limit);
  if (postedRaw.truncated) truncatedGroups.push('postedWithin');

  const postedWithin: Partial<Record<PostedWithinKey, number>> = {};
  for (const key of POSTED_WITHIN_KEYS) {
    if (Object.prototype.hasOwnProperty.call(postedRaw.values, key)) {
      postedWithin[key] = postedRaw.values[key];
    }
  }

  return {
    facets: {
      region: region.values,
      workMode: workMode.values,
      seniority: seniority.values,
      specialization: specialization.values,
      skills: skills.values,
      source: source.values,
      postedWithin,
    },
    truncatedGroups,
  };
}
