import { parseRepoFilter } from '../../src/utils/parseRepoFilter.js';

import { getUniqueString } from '@couimet/dynamic-testing';
import { describe, expect, it } from '@jest/globals';

describe('parseRepoFilter', () => {
  it('returns an empty list for undefined', () => {
    expect(parseRepoFilter(undefined)).toStrictEqual([]);
  });

  it('returns an empty list for a blank value', () => {
    expect(parseRepoFilter('   ')).toStrictEqual([]);
  });

  it('parses a JSON array and infers the scope of each pattern', () => {
    const repo = getUniqueString();

    expect(parseRepoFilter(`["couimet/*", "${repo}/specific"]`)).toStrictEqual([
      { pattern: 'couimet/*', scope: 'user' },
      { pattern: `${repo}/specific`, scope: 'repo' },
    ]);
  });

  it('treats a JSON array that holds a non-string as no patterns', () => {
    expect(parseRepoFilter('[1,2,3]')).toStrictEqual([]);
  });

  it('treats a malformed JSON array as no patterns', () => {
    expect(parseRepoFilter('["couimet/*"')).toStrictEqual([]);
  });

  it('parses a bare single pattern and infers the user scope', () => {
    expect(parseRepoFilter('couimet/*')).toStrictEqual([{ pattern: 'couimet/*', scope: 'user' }]);
  });

  it('treats a two-part pattern whose second part is not a wildcard as the repo scope', () => {
    expect(parseRepoFilter('couimet/rabbit-maximizer')).toStrictEqual([{ pattern: 'couimet/rabbit-maximizer', scope: 'repo' }]);
  });

  it('treats a pattern with more than two parts as the repo scope', () => {
    expect(parseRepoFilter('couimet/rabbit-maximizer/extra')).toStrictEqual([{ pattern: 'couimet/rabbit-maximizer/extra', scope: 'repo' }]);
  });

  it('trims surrounding whitespace from a bare pattern', () => {
    const owner = getUniqueString();

    expect(parseRepoFilter(`  ${owner}/*  `)).toStrictEqual([{ pattern: `${owner}/*`, scope: 'user' }]);
  });
});
