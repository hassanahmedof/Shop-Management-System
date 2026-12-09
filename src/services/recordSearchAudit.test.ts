import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../lib/firebase', () => ({
  db: {},
}));

import {
  filterAndRankSelectOptions,
  partitionFrequentSelectOptions,
  recordSelectActivity,
  type SearchableSelectOption,
} from './recordSearchService';

describe('recordSearchService audit: ranking, token narrowing, cache invalidation, and usage cache', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('supports case-insensitive, partial/mid-word, and unordered multi-word matching across label, subtitle, meta, and keywords', () => {
    const options: SearchableSelectOption[] = [
      {
        value: 'p1',
        label: 'Pepsi Cola 1.5L PET',
        subtitle: 'Pepsi · Beverages · 1.5L',
        meta: 'Stock: 24 Bottles · Carton: Rs 1,200',
        keywords: ['cold drink', 'soda', 'Metro Distributors', 'Carton'],
      },
      {
        value: 'p2',
        label: 'Molfix Baby Diapers Large 40s',
        subtitle: 'Molfix · Baby Care',
        meta: 'Stock: 10 Packs · Pack: Rs 1,800',
        keywords: ['diaper', 'pampers alt', 'Al-Fatah Supply'],
      },
      {
        value: 'p3',
        label: 'Pepsi Zero Sugar Can 250ml',
        subtitle: 'Pepsi · Beverages · 250ml',
        meta: 'Stock: 12 Cans',
        keywords: ['diet', 'sugar free'],
        disabled: true,
      },
    ];

    // Case-insensitive partial/mid-word label match
    expect(filterAndRankSelectOptions(options, 'OLFiX').map((o) => o.value)).toEqual(['p2']);

    // Subtitle / category match
    expect(filterAndRankSelectOptions(options, 'bever').map((o) => o.value)).toEqual(['p1', 'p3']);

    // Keywords match
    expect(filterAndRankSelectOptions(options, 'soda').map((o) => o.value)).toEqual(['p1']);
    expect(filterAndRankSelectOptions(options, 'fatah').map((o) => o.value)).toEqual(['p2']);

    // Unordered multi-keyword matching across label + subtitle + keywords
    expect(filterAndRankSelectOptions(options, 'carton beverages pepsi').map((o) => o.value)).toEqual([
      'p1',
    ]);

    // Token-superset narrowing & shortening back without stale results
    expect(filterAndRankSelectOptions(options, 'pepsi').map((o) => o.value)).toEqual(['p1', 'p3']);
    expect(filterAndRankSelectOptions(options, 'zero pepsi').map((o) => o.value)).toEqual(['p3']);
    expect(filterAndRankSelectOptions(options, 'pepsi').map((o) => o.value)).toEqual(['p1', 'p3']);
  });

  it('preserves ranking priority (exact > prefix > word-start > mid-word > subtitle > keyword > meta, enabled before disabled)', () => {
    const options: SearchableSelectOption[] = [
      { value: 'meta', label: 'Zebra Item', meta: 'Ref: cola' },
      { value: 'kw', label: 'Yellow Drink', keywords: ['cola'] },
      { value: 'sub', label: 'Xtreme Fizz', subtitle: 'Beverage cola' },
      { value: 'mid', label: 'Acola Syrup' },
      { value: 'word', label: 'Diet Cola 500ml' },
      { value: 'prefix', label: 'Cola Max 1L' },
      { value: 'exact_disabled', label: 'Cola', disabled: true },
      { value: 'exact', label: 'Cola' },
    ];

    expect(filterAndRankSelectOptions(options, 'cola').map((o) => o.value)).toEqual([
      'exact',
      'exact_disabled',
      'prefix',
      'word',
      'mid',
      'sub',
      'kw',
      'meta',
    ]);
  });

  it('returns fresh results when options array updates and handles missing/malformed optional fields safely', () => {
    const initial: SearchableSelectOption[] = [
      { value: '1', label: 'Alpha Milk' },
      {
        value: '2',
        label: undefined as unknown as string,
        subtitle: null as unknown as string,
        meta: undefined,
        keywords: [null as unknown as string, 'beta'],
      },
    ];

    expect(filterAndRankSelectOptions(initial, 'beta').map((o) => o.value)).toEqual(['2']);
    expect(filterAndRankSelectOptions(initial, 'gamma')).toEqual([]);

    // Updated options reference invalidates WeakMap cache
    const updated: SearchableSelectOption[] = [
      ...initial,
      { value: '3', label: 'Gamma Juice', keywords: ['citrus'] },
    ];
    expect(filterAndRankSelectOptions(updated, 'gamma').map((o) => o.value)).toEqual(['3']);
    expect(filterAndRankSelectOptions([], 'gamma')).toEqual([]);
  });

  it('keeps localStorage frequent-usage cache consistent across writes and external localStorage clears', () => {
    const options: SearchableSelectOption[] = [
      { value: 'a', label: 'Alpha' },
      { value: 'b', label: 'Beta' },
      { value: 'c', label: 'Gamma' },
    ];

    expect(partitionFrequentSelectOptions(options, 'supplier').frequentOptions).toEqual([]);

    recordSelectActivity('supplier', 'b');
    recordSelectActivity('supplier', 'b');
    recordSelectActivity('supplier', 'c');

    const first = partitionFrequentSelectOptions(options, 'supplier');
    expect(first.frequentOptions.map((o) => o.value)).toEqual(['b', 'c']);
    expect(first.remainingOptions.map((o) => o.value)).toEqual(['a']);

    // Repeated read with unchanged localStorage returns identical ordering
    const second = partitionFrequentSelectOptions(options, 'supplier');
    expect(second.frequentOptions.map((o) => o.value)).toEqual(['b', 'c']);

    // External localStorage clear immediately invalidates cached parsed store
    window.localStorage.clear();
    const afterClear = partitionFrequentSelectOptions(options, 'supplier');
    expect(afterClear.frequentOptions).toEqual([]);
    expect(afterClear.remainingOptions.map((o) => o.value)).toEqual(['a', 'b', 'c']);
  });
});
