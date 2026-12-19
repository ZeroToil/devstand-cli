import { describe, expect, test } from 'bun:test';
import type { CatalogueListing } from '../src/api';
import {
  buildBrowserLayout,
  compactVersionRange,
  computePageSize,
  extractTypes,
  filterAndSortListings,
  findHitbox,
  paginateListings,
  parseSgrMouse,
  renderBrowserFrame,
  splitInputTokens,
  wrapPlain,
  type BrowserState,
} from '../src/browser';

function makeListing(overrides: Partial<CatalogueListing>): CatalogueListing {
  return {
    href: '/sample',
    productType: { slug: 'plugin', name: 'Plugin' },
    title: 'Sample Plugin',
    author: 'Dev',
    authorHref: '/@dev',
    authorVerified: false,
    tags: ['utility'],
    categories: [],
    platforms: 'Paper',
    compatibility: '1.21',
    release: 'Available',
    price: 'Free',
    priceCents: 0,
    isFree: true,
    description: 'A clean sample plugin for Minecraft servers.',
    sortDate: '2026-12-01T00:00:00.000Z',
    reviewCount: 0,
    averageRating: null,
    ...overrides,
  };
}

const sampleListings: CatalogueListing[] = [
  makeListing({
    href: '/alpha',
    title: 'Alpha Guard',
    author: 'Studio A',
    authorVerified: true,
    productType: { slug: 'plugin', name: 'Plugin' },
    price: 'Free',
    priceCents: 0,
    isFree: true,
    sortDate: '2026-12-19T00:00:00.000Z',
    reviewCount: 5,
    averageRating: 4.9,
    tags: ['pvp', 'security'],
  }),
  makeListing({
    href: '/beta-shader',
    title: 'Beta Shader',
    author: 'Glory',
    productType: { slug: 'shaders', name: 'Shaders' },
    price: '$9.99',
    priceCents: 999,
    isFree: false,
    sortDate: '2026-12-15T00:00:00.000Z',
    reviewCount: 2,
    averageRating: 4.2,
    tags: ['visuals'],
  }),
  makeListing({
    href: '/gamma-mod',
    title: 'Gamma Mod',
    author: 'Studio C',
    productType: { slug: 'mod', name: 'Mod' },
    price: '$4.50',
    priceCents: 450,
    isFree: false,
    sortDate: '2026-12-18T00:00:00.000Z',
    reviewCount: 10,
    averageRating: 4.7,
    tags: ['fabric'],
  }),
];

describe('marketplace browser helpers', () => {
  test('extracts sorted unique product types', () => {
    expect(extractTypes(sampleListings)).toEqual([
      ['mod', 'Mod'],
      ['plugin', 'Plugin'],
      ['shaders', 'Shaders'],
    ]);
  });

  test('filters by query, type, and price and sorts accurately', () => {
    expect(filterAndSortListings(sampleListings, { query: 'fabric' }).map((i) => i.href)).toEqual(['/gamma-mod']);
    expect(filterAndSortListings(sampleListings, { type: 'shaders' }).map((i) => i.href)).toEqual(['/beta-shader']);
    expect(filterAndSortListings(sampleListings, { price: 'free' }).map((i) => i.href)).toEqual(['/alpha']);
    expect(filterAndSortListings(sampleListings, { price: 'paid', sort: 'price-asc' }).map((i) => i.href)).toEqual([
      '/gamma-mod',
      '/beta-shader',
    ]);
    expect(filterAndSortListings(sampleListings, { price: 'paid', sort: 'price-desc' }).map((i) => i.href)).toEqual([
      '/beta-shader',
      '/gamma-mod',
    ]);
    expect(filterAndSortListings(sampleListings, { sort: 'rating' }).map((i) => i.href)).toEqual([
      '/alpha',
      '/gamma-mod',
      '/beta-shader',
    ]);
    expect(filterAndSortListings(sampleListings, { sort: 'name' }).map((i) => i.href)).toEqual([
      '/alpha',
      '/beta-shader',
      '/gamma-mod',
    ]);
  });

  test('paginates cleanly and clamps out-of-bounds pages', () => {
    const page1 = paginateListings(sampleListings, 0, 2);
    expect(page1.items.length).toBe(2);
    expect(page1.page).toBe(0);
    expect(page1.totalPages).toBe(2);

    const page99 = paginateListings(sampleListings, 99, 2);
    expect(page99.page).toBe(1);
    expect(page99.items.length).toBe(1);
    expect(page99.startIndex).toBe(2);
  });

  test('computes bounded page sizes from terminal height and compacts version ranges', () => {
    expect(computePageSize(18)).toBe(2);
    expect(computePageSize(28)).toBe(5);
    expect(computePageSize(80)).toBe(10);
    expect(compactVersionRange('1.21, 1.21.1 - 1.21.11, 26.1, 26.2')).toBe('MC 1.21-26.2');
    expect(compactVersionRange('1.20.4 - 1.21')).toBe('MC 1.20.4 - 1.21');
    expect(compactVersionRange('-')).toBe('');
  });

  test('wraps description lines without overflowing maxWidth', () => {
    const wrapped = wrapPlain(
      'Prevent unauthorized PvP on your server with dynamic warning scaling and automated bans.',
      38,
      2,
    );
    expect(wrapped.length).toBe(2);
    expect(wrapped[0]!.length).toBeLessThanOrEqual(38);
    expect(wrapped[1]!.length).toBeLessThanOrEqual(38);
    expect(wrapped[1]!.endsWith('…')).toBe(true);
  });

  test('renders browse frame, pagination dots, live inspector, and detail view cleanly', () => {
    const state: BrowserState = {
      allListings: sampleListings,
      query: '',
      searchActive: false,
      typeFilter: null,
      priceFilter: 'all',
      sort: 'newest',
      cursor: 0,
      page: 0,
      toast: null,
      detailOpen: false,
      helpOpen: false,
    };

    const frame = renderBrowserFrame(state, { width: 84, height: 24 }, { isTTY: true, env: { NO_COLOR: '1' } });
    expect(frame).toContain('DEVSTAND');
    expect(frame).toContain('Marketplace');
    expect(frame).toContain('[All]');
    expect(frame).toContain('Alpha Guard');
    expect(frame).not.toContain('Free');
    expect(frame).toContain('Gamma Mod  $4.50');
    expect(frame).toContain('devstand.com/alpha');
    expect(frame).not.toContain('│');

    const layout = buildBrowserLayout(state, { width: 84, height: 24 }, { isTTY: true, env: { NO_COLOR: '1' } });
    const pluginTab = layout.hitboxes.find((box) => box.action.type === 'tab' && box.action.slug === 'plugin');
    expect(pluginTab).toBeTruthy();
    expect(findHitbox(layout.hitboxes, pluginTab!.colStart, pluginTab!.row)).toEqual({ type: 'tab', slug: 'plugin' });
    const itemHit = layout.hitboxes.find((box) => box.action.type === 'item' && box.action.index === 0);
    expect(itemHit).toBeTruthy();
    expect(findHitbox(layout.hitboxes, 5, itemHit!.row)).toEqual({ type: 'item', index: 0 });
    expect(layout.hitboxes.some((box) => box.action.type === 'sort')).toBe(true);
    expect(layout.hitboxes.some((box) => box.action.type === 'price')).toBe(true);

    const detail = renderBrowserFrame(
      { ...state, detailOpen: true },
      { width: 84, height: 24 },
      { isTTY: true, env: { NO_COLOR: '1' } },
    );
    expect(detail).toContain('https://www.devstand.com/alpha');
    expect(detail).toContain('claim & download');
    expect(detail).toContain('add to library');

    const paidDetail = renderBrowserFrame(
      { ...state, cursor: 2, detailOpen: true },
      { width: 84, height: 24 },
      { isTTY: true, env: { NO_COLOR: '1' } },
    );
    expect(paidDetail).not.toContain('claim & download');
    expect(paidDetail).not.toContain('add to library');

    const help = renderBrowserFrame(
      { ...state, helpOpen: true },
      { width: 84, height: 24 },
      { isTTY: true, env: { NO_COLOR: '1' } },
    );
    expect(help).toContain('Marketplace shortcuts');
    expect(help).toContain('Claim & download free product');
    expect(help).toContain('Refresh catalog');
    expect(frame).toContain('? help');
    expect(frame).not.toContain('https://www.devstand.com/alpha');
  });

  test('parses SGR mouse clicks, scroll wheel, and mixed input tokens', () => {
    expect(parseSgrMouse('\x1b[<0;12;3M')).toEqual({ kind: 'click', col: 12, row: 3 });
    expect(parseSgrMouse('\x1b[<0;12;3m')).toBeNull();
    expect(parseSgrMouse('\x1b[<2;80;1M')).toEqual({ kind: 'rightClick', col: 80, row: 1 });
    expect(parseSgrMouse('\x1b[<64;10;10M')).toEqual({ kind: 'wheelUp', col: 10, row: 10 });
    expect(parseSgrMouse('\x1b[<65;10;10M')).toEqual({ kind: 'wheelDown', col: 10, row: 10 });
    expect(splitInputTokens('a\x1b[<0;5;3M\x1b[B')).toEqual(['a', '\x1b[<0;5;3M', '\x1b[B']);
  });

  test('keeps frame height identical across 0-line, 1-line, 2-line descriptions and empty results', () => {
    const opts = { isTTY: true, env: { NO_COLOR: '1' } };
    const dims = { width: 80, height: 26 };
    const mixed = [
      makeListing({ href: '/empty-desc', description: null }),
      makeListing({ href: '/one-line', description: 'Short one-line description.' }),
      makeListing({
        href: '/two-line',
        description:
          'Prevent unauthorized PvP on your server with dynamic warning scaling, automated bans, and full inventory protection.',
      }),
    ];
    const base: BrowserState = {
      allListings: mixed,
      query: '',
      searchActive: false,
      typeFilter: null,
      priceFilter: 'all',
      sort: 'newest',
      cursor: 0,
      page: 0,
      toast: null,
      detailOpen: false,
      helpOpen: false,
    };

    const h0 = renderBrowserFrame({ ...base, cursor: 0 }, dims, opts).split('\n').length;
    const h1 = renderBrowserFrame({ ...base, cursor: 1 }, dims, opts).split('\n').length;
    const h2 = renderBrowserFrame({ ...base, cursor: 2 }, dims, opts).split('\n').length;
    const hEmpty = renderBrowserFrame({ ...base, query: 'no-such-item' }, dims, opts).split('\n').length;
    expect(h1).toBe(h0);
    expect(h2).toBe(h0);
    expect(hEmpty).toBe(h0);
  });
});
