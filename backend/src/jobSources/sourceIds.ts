// Canonical ordered job-source vocabulary (filterable JobListing.source values).
// Leaf module with no imports so shared validation can read the vocabulary without
// pulling the provider registry stack. providerRegistry.allSourceIds() remains the
// runtime derivation; sourceIds.test.ts guards that the two stay identical.

export const JOB_SOURCE_IDS: readonly string[] = [
  'greenhouse',
  'ashby',
  'lever',
  'workday',
  'rss',
  'json',
  'smartrecruiters',
  'recruitee',
  'personio',
  'jobicy',
  'hnalgolia',
  'adzuna',
  'usajobs',
  'reed',
  'findwork',
  'workable',
  'bamboohr',
  'breezyhr',
  'jobvite',
  'teamtailor',
  'pinpoint',
  'freshteam',
  'career-page',
  'search',
  'scraper',
  'dorking',
  'browser',
];
