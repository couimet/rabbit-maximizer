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

  it('keeps a numeric array that also compiles as a character class', () => {
    expect(parseRegexList('[1,2,3]')).toStrictEqual(['[1,2,3]']);
  });

  it('keeps a single numeric character class', () => {
    expect(parseRegexList('[123]')).toStrictEqual(['[123]']);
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
