import { parseRegexList } from '../../src/utils/parseRegexList.js';

import { getUniqueString } from '@couimet/dynamic-testing';
import { describe, expect, it } from '@jest/globals';

describe('parseRegexList', () => {
  it('returns undefined for undefined', () => {
    expect(parseRegexList(undefined)).toBeUndefined();
  });

  it('returns undefined for a blank value', () => {
    expect(parseRegexList('   ')).toBeUndefined();
  });

  it('parses a JSON array of strings', () => {
    const pattern = getUniqueString();

    expect(parseRegexList(`["^release:", "${pattern}"]`)).toStrictEqual(['^release:', pattern]);
  });

  it('treats a JSON array that holds a non-string as no patterns', () => {
    expect(parseRegexList('[1,2,3]')).toStrictEqual([]);
  });

  it('treats a bare pattern that parses as a JSON scalar as a single-entry list', () => {
    expect(parseRegexList('42')).toStrictEqual(['42']);
  });

  it('keeps a malformed bracket value that compiles as a regular expression', () => {
    expect(parseRegexList('[A-Z]')).toStrictEqual(['[A-Z]']);
  });

  it('treats a malformed bracket value that does not compile as no patterns', () => {
    expect(parseRegexList('["unclosed')).toStrictEqual([]);
  });

  it('treats a malformed value without a leading bracket as a bare pattern', () => {
    expect(parseRegexList('(unclosed')).toStrictEqual(['(unclosed']);
  });

  it('trims surrounding whitespace from a bare pattern', () => {
    const pattern = getUniqueString();

    expect(parseRegexList(`  ${pattern}  `)).toStrictEqual([pattern]);
  });
});
