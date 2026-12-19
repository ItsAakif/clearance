import { describe, expect, it } from 'vitest';
import { JOB_SOURCE_IDS } from './sourceIds.js';
import { allSourceIds } from './providerRegistry.js';

describe('JOB_SOURCE_IDS drift guard', () => {
  it('matches providerRegistry.allSourceIds() exactly, including order', () => {
    expect(allSourceIds()).toEqual(JOB_SOURCE_IDS);
  });
});
