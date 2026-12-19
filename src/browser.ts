import { spawnSync } from 'node:child_process';
import stringWidth from 'string-width';
import {
  getCatalogue,
  marketplaceUrlForHref,
  slugFromHref,
  type CatalogueListing,
} from './api';
import { openBrowser } from './auth';
import {
  PALETTE,
  createStyler,
  enterAltScreen,
  exitAltScreen,
  isAltScreenActive,
  renderCatalogueDetail,
  supportsColor,
  supportsUnicode,
  symbols,
  type ColorOptions,
} from './ui';

export type SortMode = 'newest' | 'rating' | 'price-asc' | 'price-desc' | 'name';
export type PriceFilter = 'all' | 'free' | 'paid';

export type BrowserState = {
  allListings: CatalogueListing[];
  query: string;
  searchActive: boolean;
  typeFilter: string | null;
  priceFilter: PriceFilter;
  sort: SortMode;
  cursor: number;
  page: number;
  toast: string | null;
  detailOpen: boolean;
  helpOpen: boolean;
};

export type HitAction =
  | { type: 'tab'; slug: string | null }
  | { type: 'price' }
  | { type: 'sort' }
  | { type: 'pageNext' }
  | { type: 'pagePrev' }
  | { type: 'item'; index: number }
  | { type: 'search' }
  | { type: 'typeCycle' }
  | { type: 'detail' }
  | { type: 'open' }
  | { type: 'copy' }
  | { type: 'claim' }
  | { type: 'download' }
  | { type: 'help' }
  | { type: 'back' };

export type Hitbox = {
  row: number; // 1-based terminal row
  colStart: number; // 1-based inclusive
  colEnd: number; // 1-based inclusive
  action: HitAction;
};

export type MouseEvent = {
  kind: 'click' | 'rightClick' | 'wheelUp' | 'wheelDown';
  col: number;
  row: number;
};

const SORT_ORDER: SortMode[] = ['newest', 'rating', 'price-asc', 'price-desc', 'name'];
const PRICE_ORDER: PriceFilter[] = ['all', 'free', 'paid'];

const SORT_LABELS: Record<SortMode, string> = {
  newest: 'newest',
  rating: 'top rated',
  'price-asc': 'price ↑',
  'price-desc': 'price ↓',
  name: 'name A–Z',
};

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

function vis(text: string): number {
  return stringWidth(text);
}

function trunc(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return '';
  if (vis(text) <= maxWidth) return text;
  if (maxWidth === 1) return '…';
  let out = '';
  let used = 0;
  for (const { segment } of segmenter.segment(text)) {
    const w = vis(segment);
    if (used + w > maxWidth - 1) break;
    out += segment;
    used += w;
  }
  return `${out.trimEnd()}…`;
}

function rowPair(left: string, right: string, width: number): string {
  const gap = width - vis(left) - vis(right);
  if (gap >= 2) return `${left}${' '.repeat(gap)}${right}`;
  return `${left}  ${right}`;
}

export function parseSgrMouse(text: string): MouseEvent | null {
  const match = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])$/.exec(text);
  if (!match) return null;
  const code = Number(match[1]);
  const col = Number(match[2]);
  const row = Number(match[3]);
  const pressed = match[4] === 'M';
  if (!pressed) return null;
  if (code === 64) return { kind: 'wheelUp', col, row };
  if (code === 65) return { kind: 'wheelDown', col, row };
  if ((code & 0x03) === 0 && (code & 0x20) === 0) return { kind: 'click', col, row };
  if ((code & 0x03) === 2 && (code & 0x20) === 0) return { kind: 'rightClick', col, row };
  return null;
}

export function splitInputTokens(chunk: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  while (i < chunk.length) {
    if (chunk[i] === '\x1b') {
      const rest = chunk.slice(i);
      const sgr = /^\x1b\[<\d+;\d+;\d+[Mm]/.exec(rest);
      if (sgr) {
        tokens.push(sgr[0]);
        i += sgr[0].length;
        continue;
      }
      const csi = /^\x1b\[[0-9;?]*[A-Za-z~]/.exec(rest);
      if (csi) {
        tokens.push(csi[0]);
        i += csi[0].length;
        continue;
      }
      tokens.push('\x1b');
      i += 1;
      continue;
    }
    tokens.push(chunk[i]!);
    i += 1;
  }
  return tokens;
}

export function findHitbox(hitboxes: Hitbox[], col: number, row: number): HitAction | null {
  for (let i = hitboxes.length - 1; i >= 0; i -= 1) {
    const box = hitboxes[i]!;
    if (row === box.row && col >= box.colStart && col <= box.colEnd) {
      return box.action;
    }
  }
  return null;
}

export function wrapPlain(text: string, maxWidth: number, maxLines = 2): string[] {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (!cleaned || maxWidth < 8) return [];
  const words = cleaned.split(' ');
  const lines: string[] = [];
  let current = '';

  for (let i = 0; i < words.length; i += 1) {
    const word = words[i]!;
    const candidate = current ? `${current} ${word}` : word;
    if (vis(candidate) <= maxWidth) {
      current = candidate;
      continue;
    }
    if (current) {
      lines.push(current);
      if (lines.length === maxLines - 1) {
        const rest = [word, ...words.slice(i + 1)].join(' ');
        lines.push(trunc(rest, maxWidth));
        return lines;
      }
      current = trunc(word, maxWidth);
    } else {
      lines.push(trunc(word, maxWidth));
      if (lines.length === maxLines) return lines;
    }
  }

  if (current) lines.push(current);
  return lines.slice(0, maxLines);
}

export function extractTypes(listings: CatalogueListing[]): Array<[string, string]> {
  const map = new Map<string, string>();
  for (const listing of listings) {
    if (listing.productType?.slug) {
      map.set(listing.productType.slug, listing.productType.name || listing.productType.slug);
    }
  }
  return [...map.entries()].sort((a, b) => a[1].localeCompare(b[1]));
}

export function filterAndSortListings(
  listings: CatalogueListing[],
  filters: { query?: string; type?: string | null; price?: PriceFilter; sort?: SortMode },
): CatalogueListing[] {
  const needle = filters.query?.trim().toLowerCase() ?? '';
  const type = filters.type?.trim().toLowerCase() || null;
  const price = filters.price ?? 'all';
  const sort = filters.sort ?? 'newest';

  const filtered = listings.filter((item) => {
    if (type && item.productType?.slug.toLowerCase() !== type) return false;
    if (price === 'free' && !item.isFree) return false;
    if (price === 'paid' && item.isFree) return false;
    if (!needle) return true;
    const haystack = [
      item.title,
      slugFromHref(item.href),
      item.author,
      item.productType?.name ?? '',
      item.productType?.slug ?? '',
      item.platforms,
      item.compatibility,
      item.description ?? '',
      ...item.tags,
      ...item.categories,
    ]
      .join(' ')
      .toLowerCase();
    return haystack.includes(needle);
  });

  const sorted = [...filtered];
  sorted.sort((a, b) => {
    switch (sort) {
      case 'rating': {
        const ra = a.averageRating ?? -1;
        const rb = b.averageRating ?? -1;
        if (rb !== ra) return rb - ra;
        return b.reviewCount - a.reviewCount;
      }
      case 'price-asc': {
        const pa = a.isFree ? 0 : (a.priceCents ?? Number.MAX_SAFE_INTEGER);
        const pb = b.isFree ? 0 : (b.priceCents ?? Number.MAX_SAFE_INTEGER);
        return pa - pb || a.title.localeCompare(b.title);
      }
      case 'price-desc': {
        const pa = a.isFree ? 0 : (a.priceCents ?? 0);
        const pb = b.isFree ? 0 : (b.priceCents ?? 0);
        return pb - pa || a.title.localeCompare(b.title);
      }
      case 'name':
        return a.title.localeCompare(b.title);
      case 'newest':
      default: {
        const da = a.sortDate ? Date.parse(a.sortDate) : 0;
        const db = b.sortDate ? Date.parse(b.sortDate) : 0;
        return db - da;
      }
    }
  });

  return sorted;
}

export function compactVersionRange(raw: string): string {
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (!cleaned || cleaned === '-') return '';
  if (vis(cleaned) <= 20) return `MC ${cleaned}`;
  const tokens = cleaned.match(/\d+(?:\.\d+)+/g);
  if (tokens && tokens.length >= 2) {
    const first = tokens[0]!;
    const last = tokens[tokens.length - 1]!;
    if (first !== last) return `MC ${first}–${last}`;
  }
  return `MC ${trunc(cleaned, 18)}`;
}

export function computePageSize(rows: number): number {
  const available = Math.max(6, rows - 13);
  return Math.max(2, Math.min(10, Math.floor((available + 1) / 3)));
}

export function paginateListings<T>(
  items: T[],
  page: number,
  pageSize: number,
): { items: T[]; page: number; totalPages: number; startIndex: number } {
  const safeSize = Math.max(1, pageSize);
  const totalPages = Math.max(1, Math.ceil(items.length / safeSize));
  const clampedPage = Math.max(0, Math.min(totalPages - 1, page));
  const startIndex = clampedPage * safeSize;
  return {
    items: items.slice(startIndex, startIndex + safeSize),
    page: clampedPage,
    totalPages,
    startIndex,
  };
}

function renderPaginationIndicator(page: number, totalPages: number, options: ColorOptions): string {
  const s = createStyler(options);
  const sym = symbols(options.env);
  if (totalPages <= 1) return s.hex(PALETTE.muted)('Page 1/1');
  if (totalPages <= 8) {
    const dots = Array.from({ length: totalPages }, (_, index) =>
      index === page ? s.hex(PALETTE.flame)(sym.circleFilled) : s.hex(PALETTE.border)(sym.circleEmpty),
    ).join(' ');
    return `${dots}  ${s.hex(PALETTE.muted)(`${page + 1}/${totalPages}`)}`;
  }
  return `${s.hex(PALETTE.amber)(`Page ${page + 1}`)}${s.hex(PALETTE.muted)(`/${totalPages}`)}`;
}

export function buildBrowserLayout(
  state: BrowserState,
  dims: { width?: number; height?: number } = {},
  options: ColorOptions = {},
): { frame: string; hitboxes: Hitbox[] } {
  const s = createStyler(options);
  const sym = symbols(options.env);
  const isColor = supportsColor({ isTTY: options.isTTY ?? process.stdout.isTTY === true }, options.env);
  const ruleChar = supportsUnicode(options.env) ? '─' : '-';
  const rawCols = dims.width ?? process.stdout.columns ?? 80;
  const width = Math.max(54, Math.min(rawCols - 1, 108));
  const height = dims.height ?? process.stdout.rows ?? 26;
  const pageSize = computePageSize(height);
  const hitboxes: Hitbox[] = [];

  const filtered = filterAndSortListings(state.allListings, {
    query: state.query,
    type: state.typeFilter,
    price: state.priceFilter,
    sort: state.sort,
  });

  if (state.helpOpen) {
    const rows: Array<[string, string]> = [
      ['↑ / ↓  or  k / j', 'Move selection (scroll wheel works too)'],
      ['← / →  or  [ / ]', 'Previous / next page (PgUp / PgDn)'],
      ['g / G', 'Jump to first / last product'],
      ['/', 'Live search by title, slug, author, or tag'],
      ['t  or  Tab', 'Cycle product type tab (Shift+Tab back)'],
      ['f', 'Cycle price filter (all / free / paid)'],
      ['s', 'Cycle sort (newest, rating, price, name)'],
      ['Enter', 'Open full product details'],
      ['d', 'Claim & download free product'],
      ['g', 'Add free product to library'],
      ['o', 'Open selected product on devstand.com'],
      ['c', 'Copy product slug to clipboard'],
      ['r', 'Refresh catalog from Devstand API'],
      ['q  or  Esc', 'Close overlay / return to menu'],
    ];
    const keyW = Math.max(...rows.map(([k]) => vis(k)));
    const lines = [
      '',
      `  ${s.bold('Marketplace shortcuts')}`,
      s.hex(PALETTE.border)(ruleChar.repeat(width)),
      '',
      ...rows.map(([k, desc]) => `  ${s.hex(PALETTE.amber)(k)}${' '.repeat(keyW - vis(k) + 3)}${s.hex(PALETTE.muted)(desc)}`),
      '',
      s.hex(PALETTE.border)(ruleChar.repeat(width)),
      `  ${s.hex(PALETTE.muted)('Press any key or click anywhere to close')}`,
    ];
    hitboxes.push({ row: 1, colStart: 1, colEnd: width, action: { type: 'help' } });
    return { frame: lines.join('\n'), hitboxes };
  }

  if (state.detailOpen) {
    const selected = filtered[Math.max(0, Math.min(filtered.length - 1, state.cursor))];
    if (selected) {
      const detailBlock = renderCatalogueDetail(selected, { ...options, width });
      const lines = ['', ...detailBlock.split('\n'), '', s.hex(PALETTE.border)(ruleChar.repeat(width))];
      const keyRow = lines.length + 1;
      if (state.toast) {
        lines.push(`  ${s.hex(PALETTE.success)(state.toast)}`);
      } else {
        const items: Array<{ key: string; label: string; action: HitAction }> = [
          ...(selected.isFree
            ? ([
                { key: 'd', label: 'claim & download', action: { type: 'download' } },
                { key: 'g', label: 'add to library', action: { type: 'claim' } },
              ] as Array<{ key: string; label: string; action: HitAction }>)
            : []),
          { key: 'o', label: 'open web', action: { type: 'open' } },
          { key: 'c', label: 'copy slug', action: { type: 'copy' } },
          { key: 'q', label: 'back', action: { type: 'back' } },
        ];
        let col = 3; // 1-based after "  "
        const rendered = items.map((entry) => {
          const text = `${s.hex(PALETTE.amber)(entry.key)} ${s.hex(PALETTE.muted)(entry.label)}`;
          const w = vis(text);
          hitboxes.push({ row: keyRow, colStart: col, colEnd: col + w - 1, action: entry.action });
          col += w + 3;
          return text;
        });
        lines.push(`  ${rendered.join('   ')}`);
      }
      return { frame: lines.join('\n'), hitboxes };
    }
  }

  const pageSlice = paginateListings(filtered, state.page, pageSize);
  const clampedCursor = filtered.length === 0 ? 0 : Math.max(0, Math.min(filtered.length - 1, state.cursor));
  const types = extractTypes(state.allListings);

  // Row 1: Header + clickable pagination
  const brand = isColor
    ? s.bgHex(PALETTE.flame).hex(PALETTE.coal).bold(' DEVSTAND ')
    : 'DEVSTAND';
  const headerLeft = `${brand}  ${s.bold('Marketplace')}`;
  const countText = `${s.hex(PALETTE.amber)(String(filtered.length))} ${s.hex(PALETTE.muted)(filtered.length === 1 ? 'product' : 'products')}`;
  const pageText = renderPaginationIndicator(pageSlice.page, pageSlice.totalPages, options);
  const headerRight = `${countText}  ${s.hex(PALETTE.border)(sym.dot)}  ${pageText}`;
  const headerLine = rowPair(headerLeft, headerRight, width);
  const headerLineWidth = vis(headerLine);
  const pageWidth = vis(pageText);
  if (pageSlice.totalPages > 1) {
    hitboxes.push({
      row: 1,
      colStart: Math.max(1, headerLineWidth - pageWidth + 1),
      colEnd: headerLineWidth,
      action: { type: 'pageNext' },
    });
  }

  // Row 3: Clickable type tabs + clickable price/sort chips
  let filterBar: string;
  if (state.searchActive) {
    const cursorGlyph = isColor ? s.hex(PALETTE.flame)('▏') : '_';
    filterBar =
      `  ${s.hex(PALETTE.amber).bold('/')} ${state.query}${cursorGlyph}` +
      `  ${s.hex(PALETTE.muted)(filtered.length === 0 ? 'no matches' : `${filtered.length} found`)}` +
      `  ${s.hex(PALETTE.border)(sym.dot)}  ${s.hex(PALETTE.muted)('Enter keep · Esc clear')}`;
  } else {
    const tabEntries: Array<{ slug: string | null; label: string }> = [
      { slug: null, label: 'All' },
      ...types.map(([slug, name]) => ({ slug, label: name })),
    ];
    const priceLabel =
      state.priceFilter === 'all' ? 'all' : state.priceFilter === 'free' ? 'free' : 'paid';
    const priceStyled =
      state.priceFilter === 'free'
        ? s.hex(PALETTE.success)(priceLabel)
        : state.priceFilter === 'paid'
          ? s.hex(PALETTE.flame)(priceLabel)
          : s.hex(PALETTE.muted)(priceLabel);
    const sortStyled = s.hex(PALETTE.muted)(SORT_LABELS[state.sort]);
    const rightChips = `${priceStyled} ${s.hex(PALETTE.border)(sym.dot)} ${sortStyled}`;
    const rightBudget = vis(rightChips) + 4;

    let col = 3; // 1-based after leading "  "
    const renderedTabs: string[] = [];
    for (const tab of tabEntries) {
      const active = tab.slug === state.typeFilter;
      const styled = active
        ? isColor
          ? s.bgHex(PALETTE.amber).hex(PALETTE.coal).bold(` ${tab.label} `)
          : `[${tab.label}]`
        : s.hex(PALETTE.muted)(tab.label);
      const w = vis(styled);
      if (col - 1 + w > width - rightBudget && renderedTabs.length > 0 && !active) {
        if (!renderedTabs[renderedTabs.length - 1]?.includes('…')) {
          renderedTabs.push(s.hex(PALETTE.muted)('…'));
        }
        continue;
      }
      hitboxes.push({ row: 3, colStart: col, colEnd: col + w - 1, action: { type: 'tab', slug: tab.slug } });
      renderedTabs.push(styled);
      col += w + 2;
    }

    filterBar = rowPair(`  ${renderedTabs.join('  ')}`, rightChips, width);
    const totalBarW = vis(filterBar);
    const sortW = vis(sortStyled);
    const priceW = vis(priceStyled);
    const sortStart = totalBarW - sortW + 1;
    const priceEnd = sortStart - 4;
    const priceStart = priceEnd - priceW + 1;
    hitboxes.push({ row: 3, colStart: priceStart, colEnd: priceEnd, action: { type: 'price' } });
    hitboxes.push({ row: 3, colStart: sortStart, colEnd: totalBarW, action: { type: 'sort' } });
  }

  const lines: string[] = [
    headerLine,
    s.hex(PALETTE.border)(ruleChar.repeat(width)),
    filterBar,
    '',
  ];

  // Item list (inline price directly after title ONLY when paid — no right-aligned "Free"!)
  if (filtered.length === 0) {
    lines.push(`  ${s.hex(PALETTE.muted)('No products match the current filters.')}`);
    lines.push(`  ${s.hex(PALETTE.muted)('Press Esc or click All / price to reset.')}`);
    const expectedRows = pageSize * 3 - 1;
    for (let i = 2; i < expectedRows; i += 1) lines.push('');
  } else {
    for (let i = 0; i < pageSlice.items.length; i += 1) {
      const listing = pageSlice.items[i]!;
      const globalIndex = pageSlice.startIndex + i;
      const isSelected = globalIndex === clampedCursor;
      const pointer = isSelected ? s.hex(PALETTE.flame).bold(sym.pointer) : ' ';

      const paidPrice = !listing.isFree && listing.price ? listing.price : null;
      const priceSuffixPlain = paidPrice ? `  ${paidPrice}` : '';
      const maxTitleW = Math.max(16, width - 3 - vis(priceSuffixPlain));
      const titlePlain = trunc(listing.title, maxTitleW);
      const titleStyled = isSelected
        ? isColor
          ? s.hex(PALETTE.paper).bold(titlePlain)
          : s.bold(titlePlain)
        : s.bold(titlePlain);
      const priceStyled = paidPrice ? `  ${s.hex(PALETTE.flame).bold(paidPrice)}` : '';

      const titleRowNum = lines.length + 1;
      lines.push(`${pointer} ${titleStyled}${priceStyled}`);

      const slug = slugFromHref(listing.href);
      const metaTail: string[] = [];
      if (listing.productType?.name) metaTail.push(listing.productType.name);
      if (listing.author) {
        metaTail.push(listing.authorVerified ? `${listing.author} ${sym.success}` : listing.author);
      }
      if (listing.platforms && listing.platforms !== '-') metaTail.push(listing.platforms);
      const maxMetaTail = Math.max(0, width - 3 - vis(slug) - 3);
      const tailPlain = trunc(metaTail.join(` ${sym.dot} `), maxMetaTail);
      const slugStyled = isSelected ? s.hex(PALETTE.amber).bold(slug) : s.hex(PALETTE.amber)(slug);
      lines.push(`  ${slugStyled}${tailPlain ? s.hex(PALETTE.muted)(` ${sym.dot} ${tailPlain}`) : ''}`);

      hitboxes.push({ row: titleRowNum, colStart: 1, colEnd: width, action: { type: 'item', index: globalIndex } });
      hitboxes.push({ row: titleRowNum + 1, colStart: 1, colEnd: width, action: { type: 'item', index: globalIndex } });

      if (i < pageSlice.items.length - 1) lines.push('');
    }
    const usedRows = pageSlice.items.length * 3 - 1;
    const expectedRows = pageSize * 3 - 1;
    for (let i = usedRows; i < expectedRows; i += 1) lines.push('');
  }

  // Fixed 4-row calm inspector strip (2 muted desc lines + blank + split meta/url row)
  lines.push(s.hex(PALETTE.border)(ruleChar.repeat(width)));
  const selected = filtered[clampedCursor];
  if (selected) {
    const descLines = wrapPlain(selected.description ?? '', width - 4, 2);
    if (descLines.length === 0) {
      lines.push(`  ${s.hex(PALETTE.muted)('No description provided.')}`);
      lines.push('');
    } else if (descLines.length === 1) {
      lines.push(`  ${s.hex(PALETTE.muted)(descLines[0]!)}`);
      lines.push('');
    } else {
      lines.push(`  ${s.hex(PALETTE.muted)(descLines[0]!)}`);
      lines.push(`  ${s.hex(PALETTE.muted)(descLines[1]!)}`);
    }
    lines.push('');
    const factsRow = lines.length + 1;
    const facts: string[] = [];
    if (selected.averageRating !== null && selected.reviewCount > 0) {
      facts.push(`${selected.averageRating.toFixed(1)}/5 (${selected.reviewCount})`);
    }
    const ver = compactVersionRange(selected.compatibility ?? '');
    if (ver) facts.push(ver);
    if (selected.tags.length > 0) facts.push(selected.tags.slice(0, 2).join(', '));

    const urlPlain = `devstand.com${selected.href}`;
    const urlStyled = s.hex(PALETTE.amber)(urlPlain);
    const maxFacts = Math.max(0, width - 4 - vis(urlPlain) - 4);
    const factsPlain = maxFacts > 6 ? trunc(facts.join(`  ${sym.dot}  `), maxFacts) : '';
    const leftMeta = `  ${s.hex(PALETTE.muted)(factsPlain)}`;
    const metaLine = rowPair(leftMeta, urlStyled, width);
    lines.push(metaLine);
    const urlEnd = vis(metaLine);
    hitboxes.push({
      row: factsRow,
      colStart: Math.max(1, urlEnd - vis(urlPlain) + 1),
      colEnd: urlEnd,
      action: { type: 'open' },
    });
  } else {
    lines.push('');
    lines.push('');
    lines.push('');
    lines.push('');
  }

  // Minimal 5-item clickable keybar (press ? for full shortcuts)
  lines.push('');
  const keyRowNum = lines.length + 1;
  if (state.toast) {
    lines.push(`  ${s.hex(PALETTE.success)(`${sym.success} ${state.toast}`)}`);
  } else {
    const keyItems: Array<{ key: string; label: string; action: HitAction | null }> = state.searchActive
      ? [
          { key: 'Enter', label: 'apply', action: { type: 'search' } },
          { key: 'Esc', label: 'clear', action: { type: 'back' } },
        ]
      : [
          { key: '/', label: 'find', action: { type: 'search' } },
          { key: '↵', label: 'open', action: { type: 'detail' } },
          { key: '←→', label: 'page', action: { type: 'pageNext' } },
          { key: 'q', label: 'back', action: { type: 'back' } },
          { key: '?', label: 'help', action: { type: 'help' } },
        ];
    let col = 3;
    const renderedKeys: string[] = [];
    for (const item of keyItems) {
      const styled = `${s.hex(PALETTE.amber)(item.key)} ${s.hex(PALETTE.muted)(item.label)}`;
      const w = vis(styled);
      if (col - 1 + w > width - 1) break;
      if (item.action) {
        hitboxes.push({ row: keyRowNum, colStart: col, colEnd: col + w - 1, action: item.action });
      }
      renderedKeys.push(styled);
      col += w + 3;
    }
    lines.push(`  ${renderedKeys.join('   ')}`);
  }

  return { frame: lines.join('\n'), hitboxes };
}

export function renderBrowserFrame(
  state: BrowserState,
  dims: { width?: number; height?: number } = {},
  options: ColorOptions = {},
): string {
  return buildBrowserLayout(state, dims, options).frame;
}

function copyToClipboard(text: string): boolean {
  try {
    if (process.platform === 'darwin') {
      return spawnSync('pbcopy', { input: text }).status === 0;
    }
    if (process.platform === 'win32') {
      return spawnSync('clip', { input: text }).status === 0;
    }
    if (spawnSync('wl-copy', { input: text }).status === 0) return true;
    return spawnSync('xclip', ['-selection', 'clipboard'], { input: text }).status === 0;
  } catch {
    return false;
  }
}

function enableMouse(): void {
  if (process.stdout.isTTY) {
    process.stdout.write('\x1b[?1000h\x1b[?1006h');
  }
}

function disableMouse(): void {
  if (process.stdout.isTTY) {
    process.stdout.write('\x1b[?1006l\x1b[?1000l\x1b[?25h');
  }
}

export type BrowserOutcome = { action: 'download'; listing: CatalogueListing } | null;

export type BrowserOptions = {
  onClaim?: (listing: CatalogueListing) => Promise<{ ok: boolean; message: string }>;
};

export async function runMarketplaceBrowser(
  initialListings: CatalogueListing[],
  options: BrowserOptions = {},
): Promise<BrowserOutcome> {
  const alreadyAlt = isAltScreenActive();
  if (!alreadyAlt) enterAltScreen();
  enableMouse();

  const types = extractTypes(initialListings);
  const state: BrowserState = {
    allListings: initialListings,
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

  let currentHitboxes: Hitbox[] = [];
  let outcome: BrowserOutcome = null;
  let claiming = false;
  let toastTimer: ReturnType<typeof setTimeout> | null = null;
  const flash = (message: string) => {
    state.toast = message;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      state.toast = null;
      draw();
    }, 1800);
  };

  const getFiltered = () =>
    filterAndSortListings(state.allListings, {
      query: state.query,
      type: state.typeFilter,
      price: state.priceFilter,
      sort: state.sort,
    });

  const syncPage = () => {
    const filtered = getFiltered();
    const pageSize = computePageSize(process.stdout.rows ?? 26);
    if (filtered.length === 0) {
      state.cursor = 0;
      state.page = 0;
      return;
    }
    state.cursor = Math.max(0, Math.min(filtered.length - 1, state.cursor));
    state.page = Math.floor(state.cursor / pageSize);
  };

  const draw = () => {
    const layout = buildBrowserLayout(state);
    currentHitboxes = layout.hitboxes;
    const cleared = layout.frame
      .split('\n')
      .map((line) => `${line}\x1b[K`)
      .join('\n');
    process.stdout.write(`\x1b[?25l\x1b[H${cleared}\x1b[J`);
  };

  process.stdout.write('\x1b[2J\x1b[H');
  const prevRaw = process.stdin.isRaw ?? false;
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  process.stdin.resume();

  const onProcessExit = () => {
    disableMouse();
  };
  process.once('exit', onProcessExit);

  await new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      if (toastTimer) clearTimeout(toastTimer);
      process.off('exit', onProcessExit);
      process.stdin.off('data', onData);
      process.stdout.off('resize', onResize);
      if (process.stdin.isTTY) process.stdin.setRawMode(prevRaw);
      disableMouse();
      if (!alreadyAlt) exitAltScreen();
      resolve();
    };

    const claimSelected = () => {
      const selected = getFiltered()[state.cursor];
      if (!selected || claiming) return;
      if (!selected.isFree) {
        flash('Only free products can be claimed from the CLI');
        draw();
        return;
      }
      if (!options.onClaim) {
        flash('Sign in to add free products to your library');
        draw();
        return;
      }
      claiming = true;
      flash(`Adding ${selected.title}…`);
      draw();
      void options
        .onClaim(selected)
        .then((res) => {
          flash(res.message);
          draw();
        })
        .catch((error) => {
          flash(error instanceof Error ? error.message : 'Claim failed');
          draw();
        })
        .finally(() => {
          claiming = false;
        });
    };

    const downloadSelected = () => {
      const selected = getFiltered()[state.cursor];
      if (!selected) return;
      if (!selected.isFree) {
        flash(`Paid product (${selected.price || 'paid'}) — press o to view`);
        draw();
        return;
      }
      outcome = { action: 'download', listing: selected };
      finish();
    };

    const onResize = () => {
      syncPage();
      draw();
    };

    const openSelected = () => {
      const selected = getFiltered()[state.cursor];
      if (!selected) return;
      const url = marketplaceUrlForHref(selected.href);
      const opened = openBrowser(url);
      flash(opened ? `Opened ${url}` : `Visit ${url}`);
      draw();
    };

    const copySelected = () => {
      const selected = getFiltered()[state.cursor];
      if (!selected) return;
      const slug = slugFromHref(selected.href);
      const ok = copyToClipboard(slug);
      flash(ok ? `Copied ${slug}` : `Slug: ${slug}`);
      draw();
    };

    const cycleType = (step = 1) => {
      const list: Array<string | null> = [null, ...types.map(([slug]) => slug)];
      const currentIdx = list.indexOf(state.typeFilter);
      const nextIdx = (currentIdx + step + list.length) % list.length;
      state.typeFilter = list[nextIdx] ?? null;
      state.cursor = 0;
      state.page = 0;
      draw();
    };

    const cyclePrice = () => {
      const idx = PRICE_ORDER.indexOf(state.priceFilter);
      state.priceFilter = PRICE_ORDER[(idx + 1) % PRICE_ORDER.length]!;
      state.cursor = 0;
      state.page = 0;
      draw();
    };

    const cycleSort = () => {
      const idx = SORT_ORDER.indexOf(state.sort);
      state.sort = SORT_ORDER[(idx + 1) % SORT_ORDER.length]!;
      state.cursor = 0;
      state.page = 0;
      draw();
    };

    const changePage = (direction: 1 | -1) => {
      const filtered = getFiltered();
      if (filtered.length === 0) return;
      const pageSize = computePageSize(process.stdout.rows ?? 26);
      const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
      const nextPage = (state.page + direction + totalPages) % totalPages;
      state.page = nextPage;
      state.cursor = Math.min(filtered.length - 1, nextPage * pageSize);
      draw();
    };

    const refresh = () => {
      flash('Refreshing marketplace…');
      draw();
      void getCatalogue()
        .then((next) => {
          state.allListings = next;
          syncPage();
          flash(`Refreshed (${next.length} products)`);
          draw();
        })
        .catch(() => {
          flash('Refresh failed');
          draw();
        });
    };

    const handleMouse = (mouse: MouseEvent) => {
      if (mouse.kind === 'wheelUp') {
        const filtered = getFiltered();
        if (filtered.length > 0 && !state.detailOpen) {
          state.cursor = state.cursor > 0 ? state.cursor - 1 : filtered.length - 1;
          syncPage();
          draw();
        }
        return;
      }
      if (mouse.kind === 'wheelDown') {
        const filtered = getFiltered();
        if (filtered.length > 0 && !state.detailOpen) {
          state.cursor = state.cursor < filtered.length - 1 ? state.cursor + 1 : 0;
          syncPage();
          draw();
        }
        return;
      }

      if (state.helpOpen) {
        state.helpOpen = false;
        draw();
        return;
      }

      const action = findHitbox(currentHitboxes, mouse.col, mouse.row);
      if (!action) return;

      if (mouse.kind === 'rightClick') {
        if (action.type === 'pageNext') changePage(-1);
        return;
      }

      switch (action.type) {
        case 'tab':
          state.typeFilter = action.slug;
          state.cursor = 0;
          state.page = 0;
          draw();
          return;
        case 'price':
          cyclePrice();
          return;
        case 'sort':
          cycleSort();
          return;
        case 'pageNext':
          changePage(1);
          return;
        case 'pagePrev':
          changePage(-1);
          return;
        case 'item':
          if (state.cursor === action.index) {
            state.detailOpen = true;
          } else {
            state.cursor = action.index;
            syncPage();
          }
          draw();
          return;
        case 'search':
          state.searchActive = !state.searchActive;
          draw();
          return;
        case 'typeCycle':
          cycleType(1);
          return;
        case 'detail':
          if (getFiltered().length > 0) {
            state.detailOpen = true;
            draw();
          }
          return;
        case 'open':
          openSelected();
          return;
        case 'copy':
          copySelected();
          return;
        case 'claim':
          claimSelected();
          return;
        case 'download':
          downloadSelected();
          return;
        case 'help':
          state.helpOpen = !state.helpOpen;
          draw();
          return;
        case 'back':
          if (state.detailOpen) {
            state.detailOpen = false;
            draw();
          } else if (state.searchActive) {
            state.searchActive = false;
            state.query = '';
            state.cursor = 0;
            state.page = 0;
            draw();
          } else {
            finish();
          }
          return;
      }
    };

    const handleToken = (token: string) => {
      if (token === '\x03') {
        finish();
        return;
      }

      const mouse = parseSgrMouse(token);
      if (mouse) {
        handleMouse(mouse);
        return;
      }
      if (token.startsWith('\x1b[<')) return; // ignore mouse release / motion

      if (state.helpOpen) {
        state.helpOpen = false;
        draw();
        return;
      }

      if (state.detailOpen) {
        if (token === '\x1b' || token === 'q' || token === '\x7f' || token === '\b' || token === '\x1b[D') {
          state.detailOpen = false;
          draw();
          return;
        }
        if (token === '\r' || token === '\n' || token === 'o') {
          openSelected();
          return;
        }
        if (token === 'c') {
          copySelected();
          return;
        }
        if (token === 'g') {
          claimSelected();
          return;
        }
        if (token === 'd') {
          downloadSelected();
        }
        return;
      }

      const filtered = getFiltered();

      if (state.searchActive) {
        if (token === '\x1b') {
          state.searchActive = false;
          state.query = '';
          state.cursor = 0;
          state.page = 0;
          draw();
          return;
        }
        if (token === '\r' || token === '\n') {
          state.searchActive = false;
          draw();
          return;
        }
        if (token === '\x7f' || token === '\b') {
          state.query = state.query.slice(0, -1);
          state.cursor = 0;
          state.page = 0;
          draw();
          return;
        }
        if (token === '\x1b[B') {
          if (filtered.length > 0) {
            state.cursor = Math.min(filtered.length - 1, state.cursor + 1);
            syncPage();
            draw();
          }
          return;
        }
        if (token === '\x1b[A') {
          if (filtered.length > 0) {
            state.cursor = Math.max(0, state.cursor - 1);
            syncPage();
            draw();
          }
          return;
        }
        if (!token.startsWith('\x1b') && token >= ' ') {
          state.query += token;
          state.cursor = 0;
          state.page = 0;
          draw();
        }
        return;
      }

      if (token === 'q' || token === '\x1b') {
        if (state.query && token === '\x1b') {
          state.query = '';
          state.cursor = 0;
          state.page = 0;
          draw();
          return;
        }
        finish();
        return;
      }
      if (token === '\x1b[A' || token === 'k') {
        if (filtered.length > 0) {
          state.cursor = state.cursor > 0 ? state.cursor - 1 : filtered.length - 1;
          syncPage();
          draw();
        }
        return;
      }
      if (token === '\x1b[B' || token === 'j') {
        if (filtered.length > 0) {
          state.cursor = state.cursor < filtered.length - 1 ? state.cursor + 1 : 0;
          syncPage();
          draw();
        }
        return;
      }
      if (token === '\x1b[D' || token === '\x1b[5~' || token === '[') {
        changePage(-1);
        return;
      }
      if (token === '\x1b[C' || token === '\x1b[6~' || token === ']') {
        changePage(1);
        return;
      }
      if (token === 'g') {
        state.cursor = 0;
        syncPage();
        draw();
        return;
      }
      if (token === 'G') {
        state.cursor = Math.max(0, filtered.length - 1);
        syncPage();
        draw();
        return;
      }
      if (token === '/') {
        state.searchActive = true;
        draw();
        return;
      }
      if (token === 't' || token === '\t') {
        cycleType(1);
        return;
      }
      if (token === '\x1b[Z') {
        cycleType(-1);
        return;
      }
      if (token === 'f') {
        cyclePrice();
        return;
      }
      if (token === 's') {
        cycleSort();
        return;
      }
      if (token === 'o') {
        openSelected();
        return;
      }
      if (token === 'c') {
        copySelected();
        return;
      }
      if (token === 'g') {
        claimSelected();
        return;
      }
      if (token === 'd') {
        downloadSelected();
        return;
      }
      if (token === 'r') {
        refresh();
        return;
      }
      if (token === '?') {
        state.helpOpen = true;
        draw();
        return;
      }
      if (token === '\r' || token === '\n') {
        if (filtered.length > 0) {
          state.detailOpen = true;
          draw();
        }
      }
    };

    const onData = (chunk: Buffer) => {
      for (const token of splitInputTokens(chunk.toString('utf8'))) {
        if (done) break;
        handleToken(token);
      }
    };

    process.stdin.on('data', onData);
    process.stdout.on('resize', onResize);
    draw();
  });

  return outcome;
}
