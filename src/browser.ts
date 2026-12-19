import { spawnSync } from 'node:child_process';
import { emitKeypressEvents, type Key } from 'node:readline';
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

export function computePageSize(rows: number): number {
  // Reserve: 1 header + 1 rule + 1 tabs + 1 spacer + 1 rule + 3 inspector + 1 blank + 1 keybar = ~11 rows
  // Each item renders 2 lines + 1 blank line (3 rows), except last item uses 2 rows.
  const available = Math.max(6, rows - 12);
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

function renderPaginationDots(page: number, totalPages: number, options: ColorOptions): string {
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

export function renderBrowserFrame(
  state: BrowserState,
  dims: { width?: number; height?: number } = {},
  options: ColorOptions = {},
): string {
  const s = createStyler(options);
  const sym = symbols(options.env);
  const isColor = supportsColor({ isTTY: options.isTTY ?? process.stdout.isTTY === true }, options.env);
  const ruleChar = supportsUnicode(options.env) ? '─' : '-';
  const width = Math.max(54, Math.min(dims.width ?? process.stdout.columns ?? 80, 108));
  const height = dims.height ?? process.stdout.rows ?? 26;
  const pageSize = computePageSize(height);

  const filtered = filterAndSortListings(state.allListings, {
    query: state.query,
    type: state.typeFilter,
    price: state.priceFilter,
    sort: state.sort,
  });

  if (state.detailOpen) {
    const selected = filtered[Math.max(0, Math.min(filtered.length - 1, state.cursor))];
    if (selected) {
      const keyHints = state.toast
        ? s.hex(PALETTE.success)(state.toast)
        : s.hex(PALETTE.muted)('Enter / o open on devstand.com   c copy slug   q / Esc / ← back');
      return [
        '',
        renderCatalogueDetail(selected, { ...options, width }),
        '',
        s.hex(PALETTE.border)(ruleChar.repeat(width)),
        `  ${keyHints}`,
      ].join('\n');
    }
  }

  const pageSlice = paginateListings(filtered, state.page, pageSize);
  const clampedCursor = filtered.length === 0 ? 0 : Math.max(0, Math.min(filtered.length - 1, state.cursor));
  const types = extractTypes(state.allListings);

  // Header
  const brand = isColor
    ? s.bgHex(PALETTE.flame).hex(PALETTE.coal).bold(' DEVSTAND ')
    : 'DEVSTAND';
  const headerLeft = `${brand}  ${s.bold('Marketplace')}`;
  const countText = `${s.hex(PALETTE.amber)(String(filtered.length))} ${s.hex(PALETTE.muted)(filtered.length === 1 ? 'product' : 'products')}`;
  const pageText = renderPaginationDots(pageSlice.page, pageSlice.totalPages, options);
  const headerRight = `${countText}  ${s.hex(PALETTE.border)(sym.dot)}  ${pageText}`;

  // Filter tabs + right chips (search or price/sort)
  let filterBar: string;
  if (state.searchActive) {
    const cursorGlyph = isColor ? s.hex(PALETTE.flame)('▏') : '_';
    filterBar =
      `  ${s.hex(PALETTE.amber).bold('/')} ${state.query}${cursorGlyph}` +
      `  ${s.hex(PALETTE.muted)(filtered.length === 0 ? 'no matches' : `${filtered.length} found`)}` +
      `  ${s.hex(PALETTE.border)('·')}  ${s.hex(PALETTE.muted)('Enter keep · Esc clear')}`;
  } else {
    const tabEntries: Array<{ slug: string | null; label: string }> = [
      { slug: null, label: 'All' },
      ...types.map(([slug, name]) => ({ slug, label: name })),
    ];
    let tabsPlainWidth = 0;
    const renderedTabs: string[] = [];
    for (const tab of tabEntries) {
      const active = tab.slug === state.typeFilter;
      const plainLabel = active ? `[${tab.label}]` : tab.label;
      if (tabsPlainWidth + vis(plainLabel) + 2 > width - 28 && renderedTabs.length > 0 && !active) {
        if (!renderedTabs[renderedTabs.length - 1]?.includes('…')) {
          renderedTabs.push(s.hex(PALETTE.muted)('…'));
        }
        continue;
      }
      tabsPlainWidth += vis(plainLabel) + 2;
      renderedTabs.push(
        active
          ? isColor
            ? s.bgHex(PALETTE.amber).hex(PALETTE.coal).bold(` ${tab.label} `)
            : `[${tab.label}]`
          : s.hex(PALETTE.muted)(tab.label),
      );
    }
    const rightChips = [
      state.query ? s.hex(PALETTE.amber)(`/${trunc(state.query, 12)}`) : '',
      state.priceFilter === 'all'
        ? ''
        : state.priceFilter === 'free'
          ? s.hex(PALETTE.success)('free')
          : s.hex(PALETTE.flame)('paid'),
      s.hex(PALETTE.muted)(SORT_LABELS[state.sort]),
    ]
      .filter(Boolean)
      .join(` ${s.hex(PALETTE.border)(sym.dot)} `);

    filterBar = rowPair(`  ${renderedTabs.join('  ')}`, rightChips, width);
  }

  const lines: string[] = [
    rowPair(headerLeft, headerRight, width),
    s.hex(PALETTE.border)(ruleChar.repeat(width)),
    filterBar,
    '',
  ];

  // Item list
  if (filtered.length === 0) {
    lines.push(`  ${s.hex(PALETTE.muted)('No products match the current filters.')}`);
    lines.push(`  ${s.hex(PALETTE.muted)('Press Esc or f/t to reset filters.')}`);
    const expectedRows = pageSize * 3 - 1;
    for (let i = 2; i < expectedRows; i += 1) lines.push('');
  } else {
    for (let i = 0; i < pageSlice.items.length; i += 1) {
      const listing = pageSlice.items[i]!;
      const globalIndex = pageSlice.startIndex + i;
      const isSelected = globalIndex === clampedCursor;
      const pointer = isSelected ? s.hex(PALETTE.flame).bold(sym.pointer) : ' ';
      const pricePlain = listing.price || (listing.isFree ? 'Free' : '-');
      const priceStyled = listing.isFree
        ? s.hex(PALETTE.success).bold(pricePlain)
        : s.hex(PALETTE.flame).bold(pricePlain);

      const maxTitleW = Math.max(16, width - 4 - vis(pricePlain) - 2);
      const titlePlain = trunc(listing.title, maxTitleW);
      const titleStyled = isSelected
        ? isColor
          ? s.hex(PALETTE.paper).bold(titlePlain)
          : s.bold(titlePlain)
        : s.bold(titlePlain);

      lines.push(rowPair(`${pointer} ${titleStyled}`, priceStyled, width));

      const slug = slugFromHref(listing.href);
      const metaTail: string[] = [];
      if (listing.productType?.name) metaTail.push(listing.productType.name);
      if (listing.author) {
        metaTail.push(listing.authorVerified ? `${listing.author} ${sym.success}` : listing.author);
      }
      if (listing.platforms && listing.platforms !== '-') metaTail.push(listing.platforms);
      const maxMetaTail = Math.max(0, width - 4 - vis(slug) - 3);
      const tailPlain = trunc(metaTail.join(` ${sym.dot} `), maxMetaTail);
      const slugStyled = isSelected ? s.hex(PALETTE.amber).bold(slug) : s.hex(PALETTE.amber)(slug);
      lines.push(`  ${slugStyled}${tailPlain ? s.hex(PALETTE.muted)(` ${sym.dot} ${tailPlain}`) : ''}`);

      if (i < pageSlice.items.length - 1) lines.push('');
    }
    const usedRows = pageSlice.items.length * 3 - 1;
    const expectedRows = pageSize * 3 - 1;
    for (let i = usedRows; i < expectedRows; i += 1) lines.push('');
  }

  // Live inspector strip for highlighted product (always exactly 3 rows so keybar never jumps)
  lines.push(s.hex(PALETTE.border)(ruleChar.repeat(width)));
  const selected = filtered[clampedCursor];
  if (selected) {
    const descLines = wrapPlain(selected.description ?? '', width - 4, 2);
    if (descLines.length === 0) {
      lines.push(`  ${s.hex(PALETTE.muted)('No description provided.')}`);
      lines.push('');
    } else if (descLines.length === 1) {
      lines.push(`  ${descLines[0]}`);
      lines.push('');
    } else {
      lines.push(`  ${descLines[0]}`);
      lines.push(`  ${descLines[1]}`);
    }
    const facts: string[] = [];
    if (selected.compatibility && selected.compatibility !== '-') facts.push(`MC ${trunc(selected.compatibility, 28)}`);
    if (selected.tags.length > 0) facts.push(selected.tags.slice(0, 4).join(', '));
    if (selected.averageRating !== null && selected.reviewCount > 0) {
      facts.push(`${selected.averageRating.toFixed(1)}/5 (${selected.reviewCount})`);
    }
    facts.push(`devstand.com${selected.href}`);
    lines.push(`  ${s.hex(PALETTE.muted)(trunc(facts.join(`  ${sym.dot}  `), width - 4))}`);
  } else {
    lines.push('');
    lines.push('');
    lines.push('');
  }

  // Keybar / inline toast
  lines.push('');
  if (state.toast) {
    lines.push(`  ${s.hex(PALETTE.success)(`${sym.success} ${state.toast}`)}`);
  } else {
    const k = (key: string, label: string) => `${s.hex(PALETTE.amber)(key)} ${s.hex(PALETTE.muted)(label)}`;
    const hints = state.searchActive
      ? [k('type', 'filter'), k('↑↓', 'select'), k('Enter', 'apply'), k('Esc', 'clear')]
      : [
          k('↑↓', 'move'),
          k('←→', 'page'),
          k('/', 'find'),
          k('t', 'type'),
          k('f', 'price'),
          k('s', 'sort'),
          k('↵', 'view'),
          k('o', 'web'),
          k('c', 'copy'),
          k('q', 'back'),
        ];
    lines.push(`  ${trunc(hints.join('  '), width - 2)}`);
  }

  return lines.join('\n');
}

function copyToClipboard(text: string): boolean {
  try {
    if (process.platform === 'darwin') {
      const res = spawnSync('pbcopy', { input: text });
      return res.status === 0;
    }
    if (process.platform === 'win32') {
      const res = spawnSync('clip', { input: text });
      return res.status === 0;
    }
    const wl = spawnSync('wl-copy', { input: text });
    if (wl.status === 0) return true;
    const xclip = spawnSync('xclip', ['-selection', 'clipboard'], { input: text });
    return xclip.status === 0;
  } catch {
    return false;
  }
}

export async function runMarketplaceBrowser(initialListings: CatalogueListing[]): Promise<void> {
  const alreadyAlt = isAltScreenActive();
  if (!alreadyAlt) enterAltScreen();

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
  };

  let toastTimer: ReturnType<typeof setTimeout> | null = null;
  const flash = (message: string) => {
    state.toast = message;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      state.toast = null;
      draw();
    }, 1800);
  };

  const syncPage = () => {
    const filtered = filterAndSortListings(state.allListings, {
      query: state.query,
      type: state.typeFilter,
      price: state.priceFilter,
      sort: state.sort,
    });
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
    const frame = renderBrowserFrame(state);
    const cleared = frame
      .split('\n')
      .map((line) => `${line}\x1b[K`)
      .join('\n');
    process.stdout.write(`\x1b[?25l\x1b[H${cleared}\x1b[J`);
  };

  process.stdout.write('\x1b[2J\x1b[H');

  emitKeypressEvents(process.stdin);
  const prevRaw = process.stdin.isRaw ?? false;
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  process.stdin.resume();

  await new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      if (toastTimer) clearTimeout(toastTimer);
      process.stdin.off('keypress', onKeypress);
      process.stdout.off('resize', onResize);
      if (process.stdin.isTTY) process.stdin.setRawMode(prevRaw);
      process.stdout.write('\x1b[?25h');
      if (!alreadyAlt) exitAltScreen();
      resolve();
    };

    const onResize = () => {
      syncPage();
      draw();
    };

    const openSelected = () => {
      const filtered = filterAndSortListings(state.allListings, {
        query: state.query,
        type: state.typeFilter,
        price: state.priceFilter,
        sort: state.sort,
      });
      const selected = filtered[state.cursor];
      if (!selected) return;
      const url = marketplaceUrlForHref(selected.href);
      const opened = openBrowser(url);
      flash(opened ? `Opened ${url}` : `Visit ${url}`);
      draw();
    };

    const copySelected = () => {
      const filtered = filterAndSortListings(state.allListings, {
        query: state.query,
        type: state.typeFilter,
        price: state.priceFilter,
        sort: state.sort,
      });
      const selected = filtered[state.cursor];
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

    const onKeypress = (str: string | undefined, key: Key | undefined) => {
      if (key?.ctrl && key.name === 'c') {
        finish();
        return;
      }

      if (state.detailOpen) {
        if (key?.name === 'escape' || key?.name === 'q' || key?.name === 'backspace' || key?.name === 'left') {
          state.detailOpen = false;
          draw();
          return;
        }
        if (key?.name === 'return' || key?.name === 'enter' || str === 'o') {
          openSelected();
          return;
        }
        if (str === 'c') {
          copySelected();
          return;
        }
        return;
      }

      const filtered = filterAndSortListings(state.allListings, {
        query: state.query,
        type: state.typeFilter,
        price: state.priceFilter,
        sort: state.sort,
      });
      const pageSize = computePageSize(process.stdout.rows ?? 26);

      if (state.searchActive) {
        if (key?.name === 'escape') {
          state.searchActive = false;
          state.query = '';
          state.cursor = 0;
          state.page = 0;
          draw();
          return;
        }
        if (key?.name === 'return' || key?.name === 'enter') {
          state.searchActive = false;
          draw();
          return;
        }
        if (key?.name === 'backspace') {
          state.query = state.query.slice(0, -1);
          state.cursor = 0;
          state.page = 0;
          draw();
          return;
        }
        if (key?.name === 'down') {
          if (filtered.length > 0) {
            state.cursor = Math.min(filtered.length - 1, state.cursor + 1);
            syncPage();
            draw();
          }
          return;
        }
        if (key?.name === 'up') {
          if (filtered.length > 0) {
            state.cursor = Math.max(0, state.cursor - 1);
            syncPage();
            draw();
          }
          return;
        }
        if (str && !key?.ctrl && !key?.meta && str.length === 1 && str >= ' ') {
          state.query += str;
          state.cursor = 0;
          state.page = 0;
          draw();
        }
        return;
      }

      if (key?.name === 'q' || key?.name === 'escape') {
        if (state.query && key?.name === 'escape') {
          state.query = '';
          state.cursor = 0;
          state.page = 0;
          draw();
          return;
        }
        finish();
        return;
      }

      if (key?.name === 'up' || str === 'k') {
        if (filtered.length > 0) {
          state.cursor = state.cursor > 0 ? state.cursor - 1 : filtered.length - 1;
          syncPage();
          draw();
        }
        return;
      }
      if (key?.name === 'down' || str === 'j') {
        if (filtered.length > 0) {
          state.cursor = state.cursor < filtered.length - 1 ? state.cursor + 1 : 0;
          syncPage();
          draw();
        }
        return;
      }
      if (key?.name === 'left' || key?.name === 'pageup' || str === '[') {
        if (filtered.length > 0) {
          state.cursor = Math.max(0, state.cursor - pageSize);
          syncPage();
          draw();
        }
        return;
      }
      if (key?.name === 'right' || key?.name === 'pagedown' || str === ']') {
        if (filtered.length > 0) {
          state.cursor = Math.min(filtered.length - 1, state.cursor + pageSize);
          syncPage();
          draw();
        }
        return;
      }
      if (str === 'g') {
        state.cursor = 0;
        syncPage();
        draw();
        return;
      }
      if (str === 'G') {
        state.cursor = Math.max(0, filtered.length - 1);
        syncPage();
        draw();
        return;
      }
      if (str === '/') {
        state.searchActive = true;
        draw();
        return;
      }
      if (str === 't' || key?.name === 'tab') {
        cycleType(key?.shift ? -1 : 1);
        return;
      }
      if (str === 'f') {
        const idx = PRICE_ORDER.indexOf(state.priceFilter);
        state.priceFilter = PRICE_ORDER[(idx + 1) % PRICE_ORDER.length]!;
        state.cursor = 0;
        state.page = 0;
        draw();
        return;
      }
      if (str === 's') {
        const idx = SORT_ORDER.indexOf(state.sort);
        state.sort = SORT_ORDER[(idx + 1) % SORT_ORDER.length]!;
        state.cursor = 0;
        state.page = 0;
        draw();
        return;
      }
      if (str === 'o') {
        openSelected();
        return;
      }
      if (str === 'c') {
        copySelected();
        return;
      }
      if (str === 'r') {
        refresh();
        return;
      }
      if (key?.name === 'return' || key?.name === 'enter') {
        if (filtered.length > 0) {
          state.detailOpen = true;
          draw();
        }
      }
    };

    process.stdin.on('keypress', onKeypress);
    process.stdout.on('resize', onResize);
    draw();
  });
}
