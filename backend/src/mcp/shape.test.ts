import { describe, expect, it } from 'vitest';
import { buildSearchDocument } from '../search/document.js';
import {
  buildCataloguePlan,
  createInMemoryCatalogueStore,
  emptyFacets,
} from '../search/query.js';
import {
  FACET_GROUP_NAMES,
  normalizeDescriptionText,
  shapeFacetsWithCap,
  shapeJobDetail,
  shapeJobSummary,
  toIsoStringOrNull,
} from './shape.js';

const NOW = new Date('2026-10-30T12:00:00.000Z');

function doc(overrides: Parameters<typeof buildSearchDocument>[0]) {
  return buildSearchDocument({
    source: 'greenhouse',
    sourceUrl: 'https://example.com/job',
    isActive: true,
    ...overrides,
  });
}

const JOB_SUMMARY_KEYS = [
  'id',
  'title',
  'company',
  'location',
  'source',
  'workMode',
  'seniority',
  'specialization',
  'skills',
  'salary',
  'region',
  'postedAt',
  'firstSeenAt',
  'isActive',
  'applyUrl',
  'sourceUrl',
  'descriptionExcerpt',
  'ghost',
].sort();

describe('shapeJobSummary', () => {
  it('shapes a search document into the active browse summary without full text', () => {
    const longDescription = 'We build reliable systems with TypeScript and AWS. '.repeat(40);
    const summaryDoc = doc({
      id: 'j1',
      title: 'Senior Backend Engineer',
      company: 'Acme',
      location: 'Remote - US',
      postedAt: new Date('2026-10-29T12:00:00.000Z'),
      firstSeenAt: new Date('2026-10-29T13:00:00.000Z'),
      applyUrl: 'https://example.com/apply',
      description: `${longDescription} Salary $150,000-$180,000.`,
    });

    const summary = shapeJobSummary(summaryDoc);

    expect(Object.keys(summary).sort()).toEqual(JOB_SUMMARY_KEYS);
    expect(summary.id).toBe('j1');
    expect(summary.title).toBe('Senior Backend Engineer');
    expect(summary.company).toBe('Acme');
    expect(summary.location).toBe('Remote - US');
    expect(summary.source).toBe('greenhouse');
    expect(summary.workMode).toBe('remote');
    expect(summary.seniority).toBe('senior');
    expect(summary.specialization).toBe('backend-engineer');
    expect(summary.skills).toContain('typescript');
    expect(summary.salary).toEqual({ min: 150000, max: 180000, currency: 'USD' });
    expect(summary.region).toBe('us');
    expect(summary.postedAt).toBe('2026-10-29T12:00:00.000Z');
    expect(summary.firstSeenAt).toBe('2026-10-29T13:00:00.000Z');
    expect(summary.isActive).toBe(true);
    expect(summary.applyUrl).toBe('https://example.com/apply');
    expect(summary.sourceUrl).toBe('https://example.com/job');
    expect(summary.descriptionExcerpt).toBe(summaryDoc.descriptionExcerpt);
    expect(summary.descriptionExcerpt.length).toBeLessThanOrEqual(280);
    expect(summary.descriptionExcerpt.length).toBeGreaterThan(0);
    expect(summary.ghost).toEqual({ level: 'clear', evidence: [] });
    expect('description' in summary).toBe(false);
  });

  it('keeps nullable fields present as null and arrays as []', () => {
    const summaryDoc = doc({
      id: 'j2',
      title: 'Coordinator',
      company: 'Acme',
      source: 'seed',
      sourceUrl: null,
      description: '',
    });
    const summary = shapeJobSummary(summaryDoc);
    expect(summary.location).toBeNull();
    expect(summary.workMode).toBeNull();
    expect(summary.seniority).toBeNull();
    expect(summary.specialization).toBeNull();
    expect(summary.salary).toBeNull();
    expect(summary.region).toBeNull();
    expect(summary.postedAt).toBeNull();
    expect(summary.firstSeenAt).toBeNull();
    expect(summary.applyUrl).toBeNull();
    expect(summary.sourceUrl).toBeNull();
    expect(summary.skills).toEqual([]);
    expect(summary.descriptionExcerpt).toBe('');
    expect(summary.ghost).toEqual({ level: 'clear', evidence: [] });
  });

  it('preserves computed ghost signal and normalizes malformed ghost values', () => {
    const withGhost = {
      ...doc({ id: 'g1', title: 'Engineer', company: 'Acme', description: 'Work.' }),
      ghost: { level: 'watch' as const, evidence: ['reposted 3 times across 2 sources'] },
    };
    expect(shapeJobSummary(withGhost).ghost).toEqual({
      level: 'watch',
      evidence: ['reposted 3 times across 2 sources'],
    });

    const malformed = {
      ...doc({ id: 'g2', title: 'Engineer', company: 'Acme', description: 'Work.' }),
      ghost: { level: 'unknown', evidence: 'nope' },
    } as unknown as Parameters<typeof shapeJobSummary>[0];
    expect(shapeJobSummary(malformed).ghost).toEqual({ level: 'clear', evidence: [] });
  });
});

describe('shapeJobDetail', () => {
  const baseRow = {
    id: 'j1',
    title: 'Current Row Title',
    company: 'Current Co',
    location: 'London, UK',
    source: 'greenhouse',
    sourceUrl: 'https://example.com/job',
    applyUrl: 'https://example.com/apply',
    postedAt: new Date('2026-10-20T12:00:00.000Z'),
    firstSeenAt: new Date('2026-10-21T12:00:00.000Z'),
    isActive: true,
    lastVerifiedAt: new Date('2026-10-29T12:00:00.000Z'),
    description: '<div>Hello&nbsp; <b>World</b></div><br/><p>Line  two</p><script>bad()</script>',
  };

  it('normalizes HTML, collapses whitespace and reports truncation flags', () => {
    const derived = doc({
      id: 'j1',
      title: 'Senior Backend Engineer',
      company: 'Acme',
      location: 'Remote - US',
      description: baseRow.description,
    });
    const { job } = { job: shapeJobDetail(baseRow, derived, { includeDescription: true, maxDescriptionChars: 1000 }) };
    const expected = normalizeDescriptionText(baseRow.description);
    expect(expected).toBe('Hello World Line two');
    expect(job.description).toBe(expected);
    expect(job.descriptionTotalChars).toBe(expected.length);
    expect(job.descriptionTruncated).toBe(false);
    expect(job.descriptionFormat).toBe('text');
  });

  it('slices at maxDescriptionChars and sets flags', () => {
    const longRow = { ...baseRow, description: 'word '.repeat(2000) };
    const normalized = normalizeDescriptionText(longRow.description);
    const { job } = { job: shapeJobDetail(longRow, null, { includeDescription: true, maxDescriptionChars: 1000 }) };
    expect(job.description).toBe(normalized.slice(0, 1000));
    expect(job.descriptionTotalChars).toBe(normalized.length);
    expect(job.descriptionTruncated).toBe(true);
    expect(job.descriptionFormat).toBe('text');
  });

  it('uses current row values for identity/active/verification and stored fields for derived facets', () => {
    const stored = doc({
      id: 'stored-id',
      title: 'Stored Title',
      company: 'Stored Co',
      location: 'Stored Location',
      description: 'Stored description with $120,000-$140,000 salary. Kubernetes.',
      source: 'stored-source',
    });
    const derived = {
      ...stored,
      workMode: 'hybrid' as const,
      seniority: 'lead' as const,
      specialization: 'engineering-manager' as const,
      skills: ['go'],
      salary: { min: 100000, max: 120000, currency: 'EUR' as const },
      region: 'eu' as const,
      descriptionExcerpt: 'stored excerpt',
    };
    const job = shapeJobDetail(baseRow, derived, { includeDescription: true, maxDescriptionChars: 8000 });
    expect(job.id).toBe('j1');
    expect(job.title).toBe('Current Row Title');
    expect(job.company).toBe('Current Co');
    expect(job.location).toBe('London, UK');
    expect(job.source).toBe('greenhouse');
    expect(job.sourceUrl).toBe('https://example.com/job');
    expect(job.applyUrl).toBe('https://example.com/apply');
    expect(job.postedAt).toBe('2026-10-20T12:00:00.000Z');
    expect(job.firstSeenAt).toBe('2026-10-21T12:00:00.000Z');
    expect(job.lastVerifiedAt).toBe('2026-10-29T12:00:00.000Z');
    expect(job.isActive).toBe(true);
    expect(job.workMode).toBe('hybrid');
    expect(job.seniority).toBe('lead');
    expect(job.specialization).toBe('engineering-manager');
    expect(job.skills).toEqual(['go']);
    expect(job.salary).toEqual({ min: 100000, max: 120000, currency: 'EUR' });
    expect(job.region).toBe('eu');
    expect(job.descriptionExcerpt).toBe('stored excerpt');
    expect(job.description).toBe(normalizeDescriptionText(baseRow.description));
  });

  it('omits all description fields when includeDescription is false', () => {
    const job = shapeJobDetail(baseRow, null, { includeDescription: false, maxDescriptionChars: 8000 });
    expect('description' in job).toBe(false);
    expect('descriptionTotalChars' in job).toBe(false);
    expect('descriptionTruncated' in job).toBe(false);
    expect('descriptionFormat' in job).toBe(false);
    expect(job.descriptionExcerpt.length).toBeGreaterThan(0);
  });

  it('returns inactive rows with isActive false and derives excerpt when stored doc is absent', () => {
    const inactive = { ...baseRow, isActive: false };
    const job = shapeJobDetail(inactive, null, { includeDescription: true, maxDescriptionChars: 8000 });
    expect(job.isActive).toBe(false);
    expect(job.lastVerifiedAt).toBe('2026-10-29T12:00:00.000Z');
    expect(job.descriptionExcerpt).toContain('Hello World');
    expect(job.workMode).toBeNull();
    expect(job.skills).toEqual([]);
  });
});

describe('shapeFacetsWithCap', () => {
  it('caps each group by count desc then key asc and reports truncated groups', () => {
    const facets = {
      ...emptyFacets(),
      region: { us: 5, eu: 3, apac: 2, africa: 1 },
      workMode: { remote: 4, hybrid: 1 },
      skills: { typescript: 4, aws: 2, node: 1 },
      source: { greenhouse: 5, lever: 1 },
      postedWithin: { '1': 2, '3': 2, '7': 5, '14': 6, '30': 6 },
    };
    const { facets: capped, truncatedGroups } = shapeFacetsWithCap(facets, 2);

    expect(capped.region).toEqual({ us: 5, eu: 3 });
    expect(capped.workMode).toEqual({ remote: 4, hybrid: 1 });
    expect(capped.skills).toEqual({ typescript: 4, aws: 2 });
    expect(capped.source).toEqual({ greenhouse: 5, lever: 1 });
    expect(capped.postedWithin).toEqual({ '14': 6, '30': 6 });
    expect(truncatedGroups).toEqual(['region', 'skills', 'postedWithin']);
    expect(truncatedGroups.every((group) => FACET_GROUP_NAMES.includes(group))).toBe(true);
  });

  it('does not report truncated groups when everything fits', () => {
    const facets = {
      ...emptyFacets(),
      region: { us: 5 },
      workMode: { remote: 4 },
      postedWithin: { '30': 10 },
    };
    const { facets: capped, truncatedGroups } = shapeFacetsWithCap(facets, 100);
    expect(capped.region).toEqual({ us: 5 });
    expect(capped.postedWithin).toEqual({ '30': 10 });
    expect(truncatedGroups).toEqual([]);
  });

  it('handles empty facets and keeps only known postedWithin bucket keys', () => {
    const empty = shapeFacetsWithCap(emptyFacets(), 20);
    expect(empty.truncatedGroups).toEqual([]);
    expect(empty.facets).toEqual({
      region: {},
      workMode: {},
      seniority: {},
      specialization: {},
      skills: {},
      source: {},
      postedWithin: {},
    });

    const withExtraBucket = {
      ...emptyFacets(),
      postedWithin: { '1': 2, '7': 4, '99': 9 },
    };
    const capped = shapeFacetsWithCap(withExtraBucket, 20);
    expect(capped.facets.postedWithin).toEqual({ '1': 2, '7': 4 });
  });

  it('works with facets from the in-memory filtered store and counts cumulative buckets', async () => {
    const docs = [
      doc({
        id: 'd1',
        title: 'Senior Backend Engineer',
        company: 'Acme',
        location: 'Remote - US',
        postedAt: new Date('2026-10-29T12:00:00.000Z'),
        description: 'TypeScript and AWS. Salary $150,000-$180,000.',
      }),
      doc({
        id: 'd2',
        title: 'Backend Engineer',
        company: 'Beta',
        location: 'Remote - US',
        postedAt: new Date('2026-10-20T12:00:00.000Z'),
        description: 'Node.js and Go. Salary $120,000-$140,000.',
      }),
      doc({
        id: 'd3',
        title: 'Frontend Engineer',
        company: 'Gamma',
        location: 'Berlin, Germany',
        postedAt: new Date('2026-10-29T12:00:00.000Z'),
        description: 'React and CSS.',
      }),
    ];
    const store = createInMemoryCatalogueStore(docs);
    const plan = buildCataloguePlan({ workMode: ['remote'] }, NOW);
    const raw = await store.facets(plan);

    expect(raw.workMode).toEqual({ remote: 2 });
    expect(raw.postedWithin).toEqual({ '1': 1, '3': 1, '7': 1, '14': 2, '30': 2 });
    expect(raw.postedWithin['1']).toBe(1);

    const { facets, truncatedGroups } = shapeFacetsWithCap(raw, 2);
    expect(facets.postedWithin).toEqual({ '14': 2, '30': 2 });
    expect(truncatedGroups).toContain('postedWithin');
    for (const group of FACET_GROUP_NAMES) {
      expect(Object.keys(facets[group]).length).toBeLessThanOrEqual(2);
    }
  });
});

describe('normalization helpers', () => {
  it('converts valid Date/string values to ISO and invalid values to null', () => {
    expect(toIsoStringOrNull(new Date('2026-10-30T12:00:00.000Z'))).toBe('2026-10-30T12:00:00.000Z');
    expect(toIsoStringOrNull('2026-10-30T12:00:00.000Z')).toBe('2026-10-30T12:00:00.000Z');
    expect(toIsoStringOrNull('not-a-date')).toBeNull();
    expect(toIsoStringOrNull('   ')).toBeNull();
    expect(toIsoStringOrNull(null)).toBeNull();
    expect(toIsoStringOrNull(undefined)).toBeNull();
    expect(toIsoStringOrNull(new Date('bad'))).toBeNull();
  });

  it('normalizes HTML descriptions and collapses all whitespace', () => {
    expect(normalizeDescriptionText('<p>One</p><p>Two &amp; Three</p>')).toBe('One Two & Three');
    expect(normalizeDescriptionText(null)).toBe('');
    expect(normalizeDescriptionText('   ')).toBe('');
  });
});
