import { describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ansis from 'ansis';
import {
  marketplaceUrlForHref,
  slugFromHref,
  type CatalogueListing,
  type LibraryItem,
  type MarketplaceSearchResult,
  type Release,
} from '../src/api';
import { expandHomePath, suggestOutputPaths } from '../src/interactive';
import {
  DEFAULT_SETTINGS,
  loadSettings,
  parseSettings,
  resetSettings,
  saveSettings,
  settingsFilePath,
  updateSettings,
} from '../src/settings';
import {
  PALETTE,
  formatDuration,
  formatRelativeTime,
  formatSpeed,
  isRichOutput,
  renderBanner,
  renderCard,
  renderCatalogueDetail,
  renderCatalogueView,
  renderChannelBadge,
  renderConfigCard,
  renderDownloadCompleteCard,
  renderHelpScreen,
  renderLibraryView,
  renderProfileCard,
  renderReleasesView,
  renderSearchView,
  renderSettingsView,
  renderStatusBadge,
  renderStyledTable,
  supportsColor,
} from '../src/ui';

const sampleItem: LibraryItem = {
  entitlementId: 'ent-1',
  productId: 42,
  title: 'SkyWars Pro',
  slug: 'skywars-pro',
  iconUrl: null,
  authorName: 'ForgeDev',
  authorHref: '/forgedev',
  isFree: false,
  priceCents: 1999,
  source: 'purchase',
  status: 'active',
  acquiredAt: '2026-01-10T00:00:00.000Z',
  latestRelease: { id: 'rel-2', version: '2.4.0' },
  hasDownload: true,
};

const sampleRelease: Release = {
  id: '018f-release-id',
  version: '2.4.0',
  title: 'Major update',
  channel: 'stable',
  publishedAt: '2026-06-15T12:00:00.000Z',
  files: [{ id: 'f1', filename: 'skywars-pro.jar', sizeBytes: 4 * 1024 * 1024, contentType: 'application/java-archive' }],
};

describe('brand palette and color detection', () => {
  test('uses the uploaded Coal/Paper/Amber/Flame/Ember palette', () => {
    expect(PALETTE.coal).toBe('#1e1a17');
    expect(PALETTE.paper).toBe('#f3f2ee');
    expect(PALETTE.amber).toBe('#ffa61d');
    expect(PALETTE.flame).toBe('#f97f1a');
    expect(PALETTE.ember).toBe('#f03820');
  });

  test('respects NO_COLOR, FORCE_COLOR, TERM=dumb, and CI flags', () => {
    expect(supportsColor({ isTTY: true }, { NO_COLOR: '1' })).toBe(false);
    expect(supportsColor({ isTTY: false }, { FORCE_COLOR: '1' })).toBe(true);
    expect(supportsColor({ isTTY: true }, { FORCE_COLOR: '0' })).toBe(false);
    expect(supportsColor({ isTTY: true }, { TERM: 'dumb' })).toBe(false);
    expect(supportsColor({ isTTY: true }, { TERM: 'dumb' }, 'always')).toBe(true);
    expect(supportsColor({ isTTY: true }, {}, 'never')).toBe(false);
    expect(supportsColor({ isTTY: false }, {}, 'always')).toBe(false);
    expect(supportsColor({ isTTY: false }, {})).toBe(false);
    expect(supportsColor({ isTTY: true }, {})).toBe(true);

    expect(isRichOutput({ isTTY: true }, { CI: 'true' })).toBe(false);
    expect(isRichOutput({ isTTY: true }, { TERM: 'dumb' })).toBe(false);
    expect(isRichOutput({ isTTY: false }, {})).toBe(false);
    expect(isRichOutput({ isTTY: true }, {})).toBe(true);
  });
});

describe('UI formatting helpers', () => {
  test('formats transfer speed', () => {
    expect(formatSpeed(0)).toBe('-');
    expect(formatSpeed(-10)).toBe('-');
    expect(formatSpeed(1024)).toBe('1.00 KiB/s');
    expect(formatSpeed(2 * 1024 * 1024)).toBe('2.00 MiB/s');
  });

  test('formats durations cleanly', () => {
    expect(formatDuration(250)).toBe('250ms');
    expect(formatDuration(3400)).toBe('3.4s');
    expect(formatDuration(125_000)).toBe('2m 5s');
    expect(formatDuration(3_900_000)).toBe('1h 5m');
  });

  test('formats relative token expiry times', () => {
    const now = Date.parse('2026-12-19T22:00:00.000Z');
    expect(formatRelativeTime(now + 20_000, now)).toBe('in <1m');
    expect(formatRelativeTime(now + 45 * 60_000, now)).toBe('in 45m');
    expect(formatRelativeTime(now + 5 * 3600_000, now)).toBe('in 5h');
    expect(formatRelativeTime(now + 10 * 86_400_000, now)).toBe('in 10d');
    expect(formatRelativeTime(now - 2 * 3600_000, now)).toBe('2h ago');
  });
});

describe('visual components', () => {
  test('strips ANSI escapes when color is disabled', () => {
    const plainEnv = { NO_COLOR: '1' };
    const banner = renderBanner('0.2.0', { isTTY: true, env: plainEnv });
    expect(banner).toBe(ansis.strip(banner));
    expect(banner).toContain('v0.2.0');

    const card = renderCard('Hello', { title: 'Note', isTTY: true, env: plainEnv });
    expect(card).toBe(ansis.strip(card));
    expect(card).toContain('Hello');

    const table = renderStyledTable(['ID', 'NAME'], [['1', 'Alpha']], { isTTY: true, env: plainEnv });
    expect(table).toBe(ansis.strip(table));
    expect(table).toContain('Alpha');

    const help = renderHelpScreen('0.2.0', { isTTY: false, env: {} });
    expect(help).toBe(ansis.strip(help));
    expect(help).toContain('shell');
  });

  test('emits ANSI styling when TTY color output is enabled', () => {
    const colorEnv = { FORCE_COLOR: '3' };
    const banner = renderBanner('0.2.0', { isTTY: true, env: colorEnv });
    expect(banner).not.toBe(ansis.strip(banner));
    expect(ansis.strip(banner)).toContain('v0.2.0');

    const help = renderHelpScreen('0.2.0', { isTTY: true, env: colorEnv });
    expect(help).not.toBe(ansis.strip(help));
    expect(ansis.strip(help)).toContain('Download Options');
    expect(ansis.strip(help)).toContain('shell');
  });

  test('renders library, releases, profile, config, and download cards with key data', () => {
    const opts = { isTTY: true, env: { NO_COLOR: '1' } };

    const lib = renderLibraryView([sampleItem], opts);
    expect(lib).toContain('SkyWars Pro');
    expect(lib).toContain('skywars-pro');
    expect(lib).toContain('2.4.0');
    expect(lib).toContain('1 product');

    const rel = renderReleasesView(sampleItem, [sampleRelease], opts);
    expect(rel).toContain('SkyWars Pro');
    expect(rel).toContain('2.4.0');
    expect(rel).toContain('latest');
    expect(rel).toContain('4.00 MiB');

    const profile = renderProfileCard({ id: 'u1', name: 'Adam', email: 'adam@devstand.com', image: null }, opts);
    expect(profile).toContain('Adam');
    expect(profile).toContain('adam@devstand.com');

    const config = renderConfigCard(
      {
        apiUrl: 'https://www.devstand.com/v1',
        authUrl: 'https://www.devstand.com/oauth/authorize',
        clientId: 'ds_test',
        credentialsPath: '/tmp/auth.json',
        signedIn: true,
        accessTokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
        refreshTokenExpiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      },
      opts,
    );
    expect(config).toContain('signed in');
    expect(config).toContain('https://www.devstand.com/v1');

    const complete = renderDownloadCompleteCard(
      {
        filename: 'skywars-pro.jar',
        path: '/tmp/skywars-pro.jar',
        bytes: 4 * 1024 * 1024,
        elapsedMs: 2000,
        releaseVersion: '2.4.0',
      },
      opts,
    );
    expect(complete).toContain('skywars-pro.jar');
    expect(complete).toContain('4.00 MiB');
    expect(complete).toContain('2.00 MiB/s');
  });

  test('keeps library and releases layouts within narrow terminal widths', () => {
    const longItem: LibraryItem = {
      ...sampleItem,
      productId: 1,
      title: 'XenoWorldReset ✨ Advanced Scheduled World Resets',
      slug: 'xenoworldreset',
      authorName: 'BitAspire',
      latestRelease: { id: 'rel-9', version: '2.3.10' },
    };

    const libLines = renderLibraryView([longItem], { isTTY: true, env: { NO_COLOR: '1' }, width: 60 }).split('\n');
    expect(libLines.every((line) => line.length <= 60)).toBe(true);
    expect(libLines.join('\n')).not.toContain('│');
    expect(libLines.join('\n')).toContain('…');

    const relLines = renderReleasesView(longItem, [sampleRelease], { isTTY: true, env: { NO_COLOR: '1' }, width: 54 }).split('\n');
    expect(relLines.every((line) => line.length <= 54)).toBe(true);
    expect(relLines.join('\n')).not.toContain('│');
    expect(relLines.join('\n')).toContain(sampleRelease.id);
  });

  test('renders status and channel badges cleanly', () => {
    const opts = { isTTY: true, env: { NO_COLOR: '1' } };
    expect(renderChannelBadge('stable', opts)).toContain('stable');
    expect(renderChannelBadge('beta', opts)).toContain('beta');
    expect(renderChannelBadge('alpha', opts)).toContain('alpha');
    expect(renderStatusBadge('active', opts)).toContain('active');
    expect(renderStatusBadge('revoked', opts)).toContain('revoked');
  });
});

describe('download path autocomplete', () => {
  test('expands tilde paths against the provided home directory', () => {
    expect(expandHomePath('~', '/Users/test')).toBe('/Users/test');
    expect(expandHomePath('~/Downloads/', '/Users/test')).toBe('/Users/test/Downloads/');
    expect(expandHomePath('./out.jar', '/Users/test')).toBe('./out.jar');
  });

  test('suggests ~/Downloads, matching folders, and custom paths', async () => {
    const root = await mkdtemp(join(tmpdir(), 'devstand-paths-'));
    const home = join(root, 'home');
    const cwd = join(root, 'work');
    try {
      await mkdir(join(home, 'Downloads', 'plugins'), { recursive: true });
      await mkdir(join(cwd, 'downloads-local'), { recursive: true });
      await writeFile(join(cwd, 'notes.txt'), 'hi');

      const empty = suggestOutputPaths('', cwd, home);
      expect(empty[0]?.value).toBe('./');
      expect(empty.some((item) => item.value === '~/Downloads/')).toBe(true);
      expect(empty.some((item) => item.value === 'downloads-local/')).toBe(true);

      const withPreferred = suggestOutputPaths('', cwd, home, '~/Downloads/plugins/');
      expect(withPreferred[0]?.value).toBe('~/Downloads/plugins/');
      expect(withPreferred[0]?.hint).toBe('default folder');

      const typedDown = suggestOutputPaths('Down', cwd, home);
      expect(typedDown.some((item) => item.value === '~/Downloads/')).toBe(true);
      expect(typedDown.some((item) => item.value === 'downloads-local/')).toBe(true);
      expect(typedDown.some((item) => item.value === 'Down')).toBe(true);

      const insideDownloads = suggestOutputPaths('~/Downloads/', cwd, home);
      expect(insideDownloads[0]?.value).toBe('~/Downloads/');
      expect(insideDownloads.some((item) => item.value === '~/Downloads/plugins/')).toBe(true);

      const tilde = suggestOutputPaths('~', cwd, home);
      expect(tilde[0]?.value).toBe('~/');
      expect(tilde.some((item) => item.value === '~/Downloads/')).toBe(true);

      const custom = suggestOutputPaths('brand-new.jar', cwd, home);
      expect(custom).toEqual([{ value: 'brand-new.jar', label: 'brand-new.jar', hint: 'use this path' }]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('marketplace browse and search views', () => {
  const sampleListing: CatalogueListing = {
    href: '/easyplacefix',
    productType: { slug: 'mod', name: 'Mod' },
    title: 'EasyPlaceFix',
    author: 'FabricDev',
    authorHref: '/org/fabricdev',
    authorVerified: true,
    tags: ['fabric', 'utility'],
    categories: ['tools'],
    platforms: 'Fabric',
    compatibility: '26.3 - 26.4',
    release: 'Available',
    price: 'Free',
    priceCents: null,
    isFree: true,
    description: 'A client-side Fabric add-on for Litematica Easy Place.',
    sortDate: '2026-12-19T20:00:00.000Z',
    reviewCount: 4,
    averageRating: 4.8,
  };

  const sampleSearch: MarketplaceSearchResult = {
    products: [
      {
        kind: 'product',
        id: '2',
        title: 'XenoLevels ✨ Advanced Leveling Systems',
        subtitle: 'BitAspire',
        href: '/xenolevels',
        imageUrl: null,
      },
    ],
    organizations: [
      {
        kind: 'organization',
        id: 'org-1',
        title: 'BitAspire',
        subtitle: null,
        href: '/@bitaspire',
        imageUrl: null,
      },
    ],
    users: [],
  };

  test('normalizes marketplace slugs and URLs', () => {
    expect(slugFromHref('/easyplacefix')).toBe('easyplacefix');
    expect(marketplaceUrlForHref('/easyplacefix')).toBe('https://www.devstand.com/easyplacefix');
  });

  test('renders borderless catalogue, detail, and search views within terminal width', () => {
    const opts = { isTTY: true, env: { NO_COLOR: '1' }, width: 64 };
    const catalogue = renderCatalogueView([sampleListing], { ...opts, filterLabel: 'Mod', totalCount: 12 });
    expect(catalogue).toContain('Marketplace');
    expect(catalogue).toContain('Mod');
    expect(catalogue).toContain('1 of 12');
    expect(catalogue).toContain('EasyPlaceFix');
    expect(catalogue).not.toContain('Free');
    expect(catalogue).not.toContain('│');

    const detail = renderCatalogueDetail(sampleListing, opts);
    expect(detail).toContain('Price');
    expect(detail).toContain('Free');
    expect(detail).toContain('https://www.devstand.com/easyplacefix');
    expect(detail).toContain('4.8 / 5');
    expect(detail).toContain('fabric, utility');

    const search = renderSearchView('xeno', sampleSearch, opts);
    expect(search).toContain('XenoLevels');
    expect(search).toContain('xenolevels');
    expect(search).toContain('ORGANIZATIONS');
    expect(search).toContain('@bitaspire');
    expect(search).not.toContain('│');
  });
});

describe('CLI settings persistence and view', () => {
  test('parses settings safely and falls back to defaults for invalid values', () => {
    expect(parseSettings(null)).toEqual(DEFAULT_SETTINGS);
    expect(parseSettings({ colorMode: 'neon', clearHistory: 'yes', defaultDownloadDir: '  ~/Downloads/  ' })).toEqual({
      version: 1,
      defaultDownloadDir: '~/Downloads/',
      colorMode: 'auto',
      clearHistory: true,
      checkSessionOnStart: true,
    });
  });

  test('loads, updates, saves, renders, and resets settings in isolated config dir', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'devstand-settings-'));
    const previous = process.env.DEVSTAND_CONFIG_DIR;
    process.env.DEVSTAND_CONFIG_DIR = dir;
    try {
      expect(await loadSettings()).toEqual(DEFAULT_SETTINGS);
      expect(settingsFilePath()).toBe(join(dir, 'settings.json'));

      const saved = await saveSettings({
        ...DEFAULT_SETTINGS,
        defaultDownloadDir: '~/Downloads/',
        colorMode: 'never',
      });
      expect(saved.defaultDownloadDir).toBe('~/Downloads/');
      expect(saved.colorMode).toBe('never');

      const updated = await updateSettings({ clearHistory: false });
      expect(updated.defaultDownloadDir).toBe('~/Downloads/');
      expect(updated.clearHistory).toBe(false);

      const rendered = renderSettingsView(updated, settingsFilePath(), { isTTY: true, env: { NO_COLOR: '1' }, width: 70 });
      expect(rendered).toContain('Settings');
      expect(rendered).toContain('~/Downloads/');
      expect(rendered).toContain('never');
      expect(rendered).not.toContain('│');

      expect(await resetSettings()).toEqual(DEFAULT_SETTINGS);
      expect(await loadSettings()).toEqual(DEFAULT_SETTINGS);
    } finally {
      if (previous === undefined) delete process.env.DEVSTAND_CONFIG_DIR;
      else process.env.DEVSTAND_CONFIG_DIR = previous;
      await rm(dir, { recursive: true, force: true });
    }
  });
});
