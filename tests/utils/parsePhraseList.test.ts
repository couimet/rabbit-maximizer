import { parsePhraseList } from '../../src/utils/parsePhraseList.js';

import { getUniqueString } from '@couimet/dynamic-testing';
import { describe, expect, it } from '@jest/globals';

describe('parsePhraseList', () => {
  it('returns undefined for undefined', () => {
    expect(parsePhraseList(undefined)).toBeUndefined();
  });

  it('returns undefined for a blank value', () => {
    expect(parsePhraseList('   ')).toBeUndefined();
  });

  it('parses a JSON array of strings', () => {
    const phrase = getUniqueString();

    expect(parsePhraseList(`["seat is missing", "${phrase}"]`)).toStrictEqual(['seat is missing', phrase]);
  });

  it('treats a JSON array that holds a non-string as no phrases', () => {
    expect(parsePhraseList('[1,2,3]')).toStrictEqual([]);
  });

  it('treats a bare phrase that parses as a JSON scalar as a single-entry list', () => {
    expect(parsePhraseList('42')).toStrictEqual(['42']);
  });

  it('treats a malformed JSON array as no phrases', () => {
    expect(parsePhraseList('["seat is missing"')).toStrictEqual([]);
  });

  it('treats a malformed value without a leading bracket as a bare phrase', () => {
    expect(parsePhraseList('{ seat is missing')).toStrictEqual(['{ seat is missing']);
  });

  it('trims surrounding whitespace from a bare phrase', () => {
    const phrase = getUniqueString();

    expect(parsePhraseList(`  ${phrase}  `)).toStrictEqual([phrase]);
  });
});
