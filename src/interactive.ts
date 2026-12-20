import { readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve as resolvePath } from 'node:path';
import {
  autocomplete,
  confirm,
  intro,
  isCancel,
  log,
  note,
  select,
  spinner,
  text,
} from '@clack/prompts';
import {
  claimProduct,
  downloadProduct,
  getCatalogue,
  getLibrary,
  getProfile,
  getReleases,
  marketplaceUrlForHref,
  resolveProductIdFromListing,
  searchMarketplace,
  slugFromHref,
  type CatalogueListing,
  type LibraryItem,
  type Profile,
  type Release,
} from './api';
import {
  CliError,
  DEFAULT_API_URL,
  DEFAULT_AUTH_URL,
  DEFAULT_CLIENT_ID,
  authFilePath,
  loadStoredAuth,
  loginWithBrowser,
  logoutStoredAuth,
  openBrowser,
  resolveConfig,
} from './auth';
import { runMarketplaceBrowser } from './browser';
import {
  loadSettings,
  resetSettings,
  settingsFilePath,
  updateSettings,
  type CliSettings,
  type ColorMode,
} from './settings';
import {
  PALETTE,
  clearScreen,
  createDownloadReporter,
  createStyler,
  enterAltScreen,
  exitAltScreen,
  formatBytes,
  formatDate,
  renderBanner,
  renderBrandBadge,
  renderConfigCard,
  renderDownloadCompleteCard,
  renderLibraryView,
  renderProfileCard,
  renderReleasesView,
  renderSearchView,
  renderSettingsView,
  setColorModePreference,
  style,
  symbols,
} from './ui';
import {
  availabilityFromCache,
  primeUpdateCheck,
  readUpdateCache,
  renderUpdateBanner,
  runSelfUpdate,
  type UpdateAvailability,
} from './update';

type LandingAction =
  | 'update'
  | 'library'
  | 'marketplace'
  | 'account'
  | 'settings'
  | 'login'
  | 'shell'
  | 'exit';

export type MenuExitReason = 'exit' | 'shell';

function makeSpinner() {
  const s = style();
  return spinner({
    styleFrame: (frame) => s.hex(PALETTE.flame).bold(frame),
  });
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function pickProduct(items: LibraryItem[], message: string): Promise<LibraryItem | null> {
  if (items.length === 0) {
    log.warn('Your Devstand library is empty.');
    return null;
  }

  const options = items.map((item) => {
    const versionPart = item.latestRelease?.version ? `v${item.latestRelease.version}` : 'no releases';
    const readyPart = item.hasDownload ? 'ready' : 'unavailable';
    return {
      value: item.productId,
      label: `${item.title} (${item.slug})`,
      hint: `${item.authorName} · ${versionPart} · ${readyPart}`,
    };
  });

  const selectedId =
    items.length > 5
      ? await autocomplete({
          message,
          placeholder: 'Type a title, slug, author, or ID...',
          maxItems: 8,
          options,
          filter(search, option) {
            const needle = search.trim().toLowerCase();
            if (!needle) return true;
            return (
              option.label?.toLowerCase().includes(needle) ||
              option.hint?.toLowerCase().includes(needle) ||
              String(option.value).includes(needle)
            );
          },
        })
      : await select({
          message,
          maxItems: 8,
          options,
        });

  if (isCancel(selectedId)) return null;
  return items.find((item) => item.productId === selectedId) ?? null;
}

async function pickRelease(releases: Release[], item: LibraryItem): Promise<{ releaseId?: string; version?: string } | null> {
  if (releases.length === 0) {
    log.warn(`No published downloadable releases were found for ${item.title}.`);
    return null;
  }

  const options: Array<{ value: string; label: string; hint?: string }> = [
    {
      value: '__latest__',
      label: `Latest release (${releases[0]!.version})`,
      hint: `${releases[0]!.channel} · ${formatDate(releases[0]!.publishedAt)}`,
    },
    ...releases.map((release) => {
      const totalSize = release.files.reduce((sum, file) => sum + file.sizeBytes, 0);
      return {
        value: release.id,
        label: `${release.version} [${release.channel}]`,
        hint: `${formatDate(release.publishedAt)} · ${release.files.length} file${release.files.length === 1 ? '' : 's'} · ${formatBytes(totalSize)}`,
      };
    }),
  ];

  const chosen = await select({
    message: `Select a release for ${item.title}`,
    maxItems: 8,
    options,
  });
  if (isCancel(chosen)) return null;
  if (chosen === '__latest__') {
    return { releaseId: undefined, version: releases[0]!.version };
  }
  const match = releases.find((release) => release.id === chosen);
  return { releaseId: chosen, version: match?.version };
}

function renderHeader(version: string, profile: Profile | null, signedIn: boolean): void {
  const s = createStyler();
  clearScreen();
  console.log();
  console.log(renderBanner(version));
  console.log();
  const statusSuffix = profile
    ? `${s.bold(profile.name)} ${s.hex(PALETTE.muted)(`<${profile.email}>`)}`
    : signedIn
      ? s.hex(PALETTE.muted)('Signed in')
      : s.hex(PALETTE.muted)('Not signed in');
  intro(`${renderBrandBadge('WORKSPACE')}  ${statusSuffix}`);
}

async function pauseToMenu(): Promise<void> {
  await select({
    message: 'Done',
    showInstructions: false,
    options: [{ value: 'back', label: 'Back to menu', hint: 'Enter' }],
  });
}

export type PathSuggestion = {
  value: string;
  label: string;
  hint?: string;
};

export function expandHomePath(input: string, home = homedir()): string {
  if (input === '~') return home;
  if (input.startsWith('~/') || input.startsWith('~\\')) {
    return join(home, input.slice(2));
  }
  return input;
}

function isExistingDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export function suggestOutputPaths(
  rawInput: string,
  cwd = process.cwd(),
  home = homedir(),
  preferredDir?: string | null,
): PathSuggestion[] {
  const input = rawInput.trim();
  const suggestions: PathSuggestion[] = [];
  const seen = new Set<string>();
  const add = (suggestion: PathSuggestion) => {
    if (seen.has(suggestion.value)) return;
    seen.add(suggestion.value);
    suggestions.push(suggestion);
  };

  const downloadsDir = join(home, 'Downloads');
  const hasDownloads = isExistingDir(downloadsDir);

  if (!input || input === '~') {
    if (!input && preferredDir?.trim()) {
      add({ value: preferredDir.trim(), label: preferredDir.trim(), hint: 'default folder' });
    }
    if (!input) add({ value: './', label: './', hint: 'current directory' });
    else add({ value: '~/', label: '~/', hint: 'home directory' });
    if (hasDownloads) {
      add({ value: '~/Downloads/', label: '~/Downloads/', hint: 'downloads folder' });
    }
    const listRoot = input === '~' ? home : cwd;
    const prefix = input === '~' ? '~/' : '';
    try {
      const entries = readdirSync(listRoot)
        .filter((name) => !name.startsWith('.') && isExistingDir(join(listRoot, name)))
        .sort((a, b) => a.localeCompare(b))
        .slice(0, 12);
      for (const name of entries) {
        add({ value: `${prefix}${name}/`, label: `${prefix}${name}/`, hint: 'folder' });
      }
    } catch {
      // ignore unreadable directory
    }
    return suggestions;
  }

  const slashIndex = Math.max(input.lastIndexOf('/'), input.lastIndexOf('\\'));
  const displayDir = slashIndex === -1 ? '' : input.slice(0, slashIndex + 1);
  const typedName = slashIndex === -1 ? input : input.slice(slashIndex + 1);
  const lowerQuery = typedName.toLowerCase();
  const showHidden = typedName.startsWith('.');

  const searchDir = displayDir
    ? resolvePath(cwd, expandHomePath(displayDir, home))
    : cwd;

  if (slashIndex === -1 && hasDownloads && 'downloads'.includes(lowerQuery)) {
    add({ value: '~/Downloads/', label: '~/Downloads/', hint: 'downloads folder' });
  }

  if (displayDir && isExistingDir(searchDir) && typedName === '') {
    add({ value: displayDir, label: displayDir, hint: 'save here' });
  }

  try {
    const entries = readdirSync(searchDir)
      .filter((name) => (showHidden ? true : !name.startsWith('.')))
      .map((name) => ({ name, isDir: isExistingDir(join(searchDir, name)) }));

    const matches = entries
      .filter((entry) => !lowerQuery || entry.name.toLowerCase().includes(lowerQuery))
      .sort((a, b) => {
        const aStarts = lowerQuery ? a.name.toLowerCase().startsWith(lowerQuery) : false;
        const bStarts = lowerQuery ? b.name.toLowerCase().startsWith(lowerQuery) : false;
        if (aStarts !== bStarts) return aStarts ? -1 : 1;
        if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
        return a.name.localeCompare(b.name);
      })
      .slice(0, 12);

    for (const entry of matches) {
      const value = `${displayDir}${entry.name}${entry.isDir ? '/' : ''}`;
      add({ value, label: value, hint: entry.isDir ? 'folder' : 'file' });
    }
  } catch {
    // ignore unreadable directory or non-existent parent
  }

  if (!seen.has(input)) {
    const looksLikeDir = input.endsWith('/') || input.endsWith('\\');
    add({
      value: input,
      label: input,
      hint: looksLikeDir ? 'create & save in folder' : 'use this path',
    });
  }

  return suggestions;
}

async function runInteractiveDownload(
  item: LibraryItem,
  chosenRelease?: { releaseId?: string; version?: string },
  onDownloaded?: (summary: string) => void,
  defaultDownloadDir?: string | null,
): Promise<void> {
  const s = style();
  let releaseChoice = chosenRelease;

  if (!releaseChoice) {
    const spin = makeSpinner();
    spin.start(`Loading releases for ${item.title}...`);
    let releases: Release[];
    try {
      releases = await getReleases(item.productId);
      spin.stop(`Loaded ${releases.length} ${releases.length === 1 ? 'release' : 'releases'}.`);
    } catch (error) {
      spin.error('Failed to load releases.');
      log.error(formatError(error));
      return;
    }
    const picked = await pickRelease(releases, item);
    if (!picked) return;
    releaseChoice = picked;
  }

  const fallbackOutput = defaultDownloadDir?.trim() || './';
  const outputInput = await autocomplete<string>({
    message: 'Output file or directory',
    placeholder: defaultDownloadDir
      ? `Default: ${defaultDownloadDir} (Tab to complete)`
      : 'Type a path (Tab to complete), e.g. ~/Downloads/',
    maxItems: 8,
    completeOnTab: true,
    filter: () => true,
    options() {
      return suggestOutputPaths(this.userInput, process.cwd(), homedir(), defaultDownloadDir);
    },
  });
  if (isCancel(outputInput)) return;
  const output = expandHomePath(outputInput.trim() || fallbackOutput);

  const attemptDownload = async (force: boolean) => {
    const reporter = createDownloadReporter({ label: item.slug });
    try {
      const result = await downloadProduct({
        productId: item.productId,
        releaseId: releaseChoice!.releaseId,
        output,
        force,
        onProgress: reporter.onProgress,
      });
      reporter.stop();
      console.log(
        renderDownloadCompleteCard({
          filename: result.filename,
          path: result.path,
          bytes: result.bytes,
          elapsedMs: result.elapsedMs,
          releaseVersion: releaseChoice!.version ?? null,
        }),
      );
      onDownloaded?.(`Downloaded ${result.filename} (${formatBytes(result.bytes)}) -> ${result.path}`);
      return true;
    } catch (error) {
      reporter.stop();
      if (!force && error instanceof CliError && error.message.startsWith('File already exists:')) {
        const overwrite = await confirm({
          message: `${s.hex(PALETTE.amber)('File already exists.')} Overwrite it?`,
          initialValue: false,
        });
        if (isCancel(overwrite) || !overwrite) {
          log.warn('Download cancelled.');
          return true;
        }
        return attemptDownload(true);
      }
      log.error(formatError(error));
      return false;
    }
  };

  await attemptDownload(false);
}

async function runInteractiveReleases(
  item?: LibraryItem,
  onDownloaded?: (summary: string) => void,
  defaultDownloadDir?: string | null,
): Promise<void> {
  let target = item;
  if (!target) {
    const spin = makeSpinner();
    spin.start('Loading your Devstand library...');
    let items: LibraryItem[];
    try {
      items = await getLibrary();
      spin.stop(`Loaded ${items.length} ${items.length === 1 ? 'product' : 'products'}.`);
    } catch (error) {
      spin.error('Failed to load library.');
      log.error(formatError(error));
      await pauseToMenu();
      return;
    }
    const picked = await pickProduct(items, 'Select a product to inspect releases');
    if (!picked) return;
    target = picked;
  }

  const spin = makeSpinner();
  spin.start(`Loading releases for ${target.title}...`);
  let releases: Release[];
  try {
    releases = await getReleases(target.productId);
    spin.stop(`Loaded ${releases.length} ${releases.length === 1 ? 'release' : 'releases'}.`);
  } catch (error) {
    spin.error('Failed to load releases.');
    log.error(formatError(error));
    await pauseToMenu();
    return;
  }

  clearScreen();
  console.log();
  console.log(renderReleasesView(target, releases));
  console.log();
  if (releases.length === 0) {
    await pauseToMenu();
    return;
  }

  const shouldDownload = await confirm({
    message: `Download a release of ${target.title}?`,
    initialValue: true,
  });
  if (isCancel(shouldDownload) || !shouldDownload) return;

  const picked = await pickRelease(releases, target);
  if (!picked) return;
  await runInteractiveDownload(target, picked, onDownloaded, defaultDownloadDir);
  await pauseToMenu();
}

async function runInteractiveLibrary(
  onDownloaded?: (summary: string) => void,
  defaultDownloadDir?: string | null,
): Promise<void> {
  const spin = makeSpinner();
  spin.start('Loading your Devstand library...');
  let items: LibraryItem[];
  try {
    items = await getLibrary();
    spin.stop(`Loaded ${items.length} ${items.length === 1 ? 'product' : 'products'}.`);
  } catch (error) {
    spin.error('Failed to load library.');
    log.error(formatError(error));
    await pauseToMenu();
    return;
  }

  clearScreen();
  console.log();
  console.log(renderLibraryView(items));
  console.log();
  if (items.length === 0) {
    await pauseToMenu();
    return;
  }

  const nextAction = await select<'releases' | 'download' | 'back'>({
    message: 'What would you like to do next?',
    options: [
      { value: 'releases', label: 'Inspect releases', hint: 'Browse versions & files for a product' },
      { value: 'download', label: 'Download a product', hint: 'Jump straight to downloading' },
      { value: 'back', label: 'Back to menu' },
    ],
  });
  if (isCancel(nextAction) || nextAction === 'back') return;

  const picked = await pickProduct(
    items,
    nextAction === 'releases' ? 'Select a product to inspect' : 'Select a product to download',
  );
  if (!picked) return;

  if (nextAction === 'releases') {
    await runInteractiveReleases(picked, onDownloaded, defaultDownloadDir);
  } else {
    await runInteractiveDownload(picked, undefined, onDownloaded, defaultDownloadDir);
    await pauseToMenu();
  }
}

async function runInteractiveLogin(): Promise<Profile | null> {
  const s = style();
  const stored = await loadStoredAuth().catch(() => null);
  const config = resolveConfig({}, stored);
  const startSpin = makeSpinner();
  let waitSpin: ReturnType<typeof makeSpinner> | null = null;

  startSpin.start('Starting browser sign-in...');
  try {
    await loginWithBrowser(config, {
      onAuthorizationUrl(url, opened) {
        startSpin.stop(opened ? 'Opened sign-in page in your browser.' : 'Ready to sign in.');
        note(url, 'If the page does not open, visit', {
          format: (line) => s.hex(PALETTE.amber)(line),
        });
        waitSpin = makeSpinner();
        waitSpin.start('Waiting for authorization...');
      },
    });
    if (waitSpin) (waitSpin as ReturnType<typeof makeSpinner>).stop('Authorization received.');
    else startSpin.stop('Authorization received.');
  } catch (error) {
    if (waitSpin) (waitSpin as ReturnType<typeof makeSpinner>).error('Sign-in failed.');
    else startSpin.error('Sign-in failed.');
    log.error(formatError(error));
    return null;
  }

  try {
    const profile = await getProfile();
    console.log(renderProfileCard(profile));
    return profile;
  } catch {
    log.success('Signed in. Run whoami to verify your profile.');
    return null;
  }
}

async function runInteractiveLogout(): Promise<boolean> {
  const confirmed = await confirm({
    message: 'Sign out and remove local credentials?',
    initialValue: false,
  });
  if (isCancel(confirmed) || !confirmed) {
    log.info('Kept existing session.');
    return false;
  }

  const spin = makeSpinner();
  spin.start('Revoking session...');
  try {
    const result = await logoutStoredAuth();
    if (result.revoked) {
      spin.stop('Signed out and revoked the refresh token.');
    } else {
      spin.stop('Removed local credentials (remote revocation was not confirmed).');
    }
    return true;
  } catch (error) {
    spin.error('Sign-out encountered an error.');
    log.error(formatError(error));
    return false;
  }
}

async function runInteractiveWhoami(): Promise<Profile | null> {
  const spin = makeSpinner();
  spin.start('Fetching account profile...');
  try {
    const profile = await getProfile();
    spin.stop('Profile loaded.');
    console.log(renderProfileCard(profile));
    return profile;
  } catch (error) {
    spin.error('Failed to load profile.');
    log.error(formatError(error));
    return null;
  }
}

async function runInteractiveBrowse(
  version: string,
  state: { profile: Profile | null; signedIn: boolean },
  settings: CliSettings,
  onDownloaded: (summary: string) => void,
): Promise<void> {
  renderHeader(version, state.profile, state.signedIn);
  const spin = makeSpinner();
  spin.start('Loading Devstand marketplace...');
  let allListings;
  try {
    allListings = await getCatalogue();
    spin.stop(`Loaded ${allListings.length} ${allListings.length === 1 ? 'product' : 'products'}.`);
  } catch (error) {
    spin.error('Failed to load marketplace.');
    log.error(formatError(error));
    await pauseToMenu();
    return;
  }

  const ensureSignedIn = async (): Promise<boolean> => {
    if (state.signedIn) return true;
    renderHeader(version, state.profile, state.signedIn);
    const shouldLogin = await confirm({
      message: 'Sign in with your browser to add & download free products?',
      active: 'Yes, sign in',
      inactive: 'Cancel',
      initialValue: true,
    });
    if (isCancel(shouldLogin) || !shouldLogin) return false;
    const loaded = await runInteractiveLogin();
    const stored = await loadStoredAuth().catch(() => null);
    state.signedIn = Boolean(stored);
    if (loaded) state.profile = loaded;
    return state.signedIn;
  };

  while (true) {
    const result = await runMarketplaceBrowser(allListings, {
      onClaim: async (listing: CatalogueListing) => {
        if (!state.signedIn) {
          return { ok: false, message: 'Sign in first to add free products' };
        }
        const productId = await resolveProductIdFromListing(listing);
        const claimed = await claimProduct(productId);
        return {
          ok: true,
          message: claimed.alreadyOwned
            ? `${listing.title} is already in your library`
            : `Added ${listing.title} to your library`,
        };
      },
    });

    if (!result || result.action !== 'download') return;

    const listing = result.listing;
    if (!(await ensureSignedIn())) continue;

    renderHeader(version, state.profile, state.signedIn);
    const claimSpin = makeSpinner();
    claimSpin.start(`Preparing ${listing.title}...`);
    let productId: number;
    let item: LibraryItem;
    try {
      productId = await resolveProductIdFromListing(listing);
      const claimRes = await claimProduct(productId);
      const library = await getLibrary();
      const found = library.find((entry) => entry.productId === productId);
      item = found ?? {
        entitlementId: '',
        productId,
        title: listing.title,
        slug: slugFromHref(listing.href),
        iconUrl: listing.iconUrl ?? null,
        authorName: listing.author,
        authorHref: listing.authorHref,
        isFree: true,
        priceCents: 0,
        source: 'free_claim',
        status: 'active',
        acquiredAt: new Date().toISOString(),
        latestRelease: null,
        hasDownload: true,
      };
      claimSpin.stop(
        claimRes.alreadyOwned
          ? `${listing.title} is already in your library.`
          : `Added ${listing.title} to your library.`,
      );
    } catch (error) {
      claimSpin.error('Could not add product to your library.');
      log.error(formatError(error));
      await pauseToMenu();
      continue;
    }

    await runInteractiveDownload(item, undefined, onDownloaded, settings.defaultDownloadDir);
    await pauseToMenu();
  }
}

async function runInteractiveSearch(version: string, profile: Profile | null, signedIn: boolean): Promise<void> {
  while (true) {
    renderHeader(version, profile, signedIn);
    const queryInput = await text({
      message: 'Search Devstand marketplace',
      placeholder: 'e.g. XenoLevels, skywars, fabric...',
      validate(value) {
        const trimmed = value?.trim() ?? '';
        if (!trimmed) return 'Enter a search query.';
        if (trimmed.length > 80) return 'Query must be 80 characters or shorter.';
        return undefined;
      },
    });
    if (isCancel(queryInput)) return;
    const query = queryInput.trim();

    const spin = makeSpinner();
    spin.start(`Searching for "${query}"...`);
    let result;
    try {
      result = await searchMarketplace(query);
      const total = result.products.length + result.organizations.length;
      spin.stop(`Found ${total} ${total === 1 ? 'result' : 'results'}.`);
    } catch (error) {
      spin.error('Search failed.');
      log.error(formatError(error));
      await pauseToMenu();
      return;
    }

    renderHeader(version, profile, signedIn);
    console.log();
    console.log(renderSearchView(query, result));
    console.log();

    const options: Array<{ value: 'open' | 'again' | 'back'; label: string }> = [];
    if (result.products.length > 0) {
      options.push({ value: 'open', label: 'Open a product in browser' });
    }
    options.push({ value: 'again', label: 'Search again' });
    options.push({ value: 'back', label: 'Back to menu' });

    const next = await select<'open' | 'again' | 'back'>({
      message: 'Next step',
      options,
    });
    if (isCancel(next) || next === 'back') return;
    if (next === 'again') continue;

    const selectedHref = await select<string>({
      message: 'Choose a product to open',
      maxItems: 8,
      options: result.products.map((hit) => ({
        value: hit.href,
        label: hit.title,
        hint: [slugFromHref(hit.href), hit.subtitle].filter(Boolean).join(' · '),
      })),
    });
    if (isCancel(selectedHref)) continue;

    const url = marketplaceUrlForHref(selectedHref);
    const opened = openBrowser(url);
    if (!opened) {
      log.info(`Visit: ${url}`);
      await pauseToMenu();
    }
  }
}

async function runInteractiveConfig(): Promise<void> {
  const stored = await loadStoredAuth().catch(() => null);
  const config = stored
    ? resolveConfig({}, stored)
    : {
        apiUrl: DEFAULT_API_URL,
        authUrl: DEFAULT_AUTH_URL,
        clientId: DEFAULT_CLIENT_ID,
      };
  console.log(
    renderConfigCard({
      apiUrl: config.apiUrl,
      authUrl: config.authUrl,
      clientId: config.clientId,
      credentialsPath: authFilePath(),
      settingsPath: settingsFilePath(),
      signedIn: Boolean(stored),
      accessTokenExpiresAt: stored ? new Date(stored.accessTokenExpiresAt).toISOString() : null,
      refreshTokenExpiresAt: stored ? new Date(stored.refreshTokenExpiresAt).toISOString() : null,
    }),
  );
}

function isAuthFailure(error: unknown): boolean {
  if (!(error instanceof CliError)) return false;
  return /rejected|expired|no longer valid|not signed in|invalid_grant|invalid_client|401/i.test(error.message);
}

async function runLibraryHub(
  version: string,
  profile: Profile | null,
  signedIn: boolean,
  settings: CliSettings,
  onDownloaded: (summary: string) => void,
): Promise<void> {
  const s = createStyler();
  while (true) {
    renderHeader(version, profile, signedIn);
    const choice = await select<'browse' | 'releases' | 'download' | 'back'>({
      message: s.hex(PALETTE.flame).bold('Library'),
      options: [
        { value: 'browse', label: 'Browse library', hint: 'View owned products & details' },
        { value: 'releases', label: 'Inspect releases', hint: 'Pick a product and view versions' },
        { value: 'download', label: 'Download a release', hint: 'Live progress bar & path autocomplete' },
        { value: 'back', label: 'Back' },
      ],
    });
    if (isCancel(choice) || choice === 'back') return;

    if (choice === 'browse') {
      renderHeader(version, profile, signedIn);
      await runInteractiveLibrary(onDownloaded, settings.defaultDownloadDir);
    } else if (choice === 'releases') {
      renderHeader(version, profile, signedIn);
      await runInteractiveReleases(undefined, onDownloaded, settings.defaultDownloadDir);
    } else {
      renderHeader(version, profile, signedIn);
      const spin = makeSpinner();
      spin.start('Loading your Devstand library...');
      let items: LibraryItem[];
      try {
        items = await getLibrary();
        spin.stop(`Loaded ${items.length} ${items.length === 1 ? 'product' : 'products'}.`);
      } catch (error) {
        spin.error('Failed to load library.');
        log.error(formatError(error));
        await pauseToMenu();
        continue;
      }
      const picked = await pickProduct(items, 'Select a product to download');
      if (picked) {
        await runInteractiveDownload(picked, undefined, onDownloaded, settings.defaultDownloadDir);
        await pauseToMenu();
      }
    }
  }
}

async function runMarketplaceHub(
  version: string,
  state: { profile: Profile | null; signedIn: boolean },
  settings: CliSettings,
  onDownloaded: (summary: string) => void,
): Promise<void> {
  const s = createStyler();
  while (true) {
    renderHeader(version, state.profile, state.signedIn);
    const choice = await select<'browse' | 'search' | 'back'>({
      message: s.hex(PALETTE.flame).bold('Marketplace'),
      options: [
        { value: 'browse', label: 'Browse catalog', hint: 'Filter, claim free & open products' },
        { value: 'search', label: 'Search products', hint: 'Find products & studios across Devstand' },
        { value: 'back', label: 'Back' },
      ],
    });
    if (isCancel(choice) || choice === 'back') return;
    if (choice === 'browse') await runInteractiveBrowse(version, state, settings, onDownloaded);
    else await runInteractiveSearch(version, state.profile, state.signedIn);
  }
}

async function runAccountHub(
  version: string,
  state: { profile: Profile | null; signedIn: boolean },
): Promise<void> {
  const s = createStyler();
  while (state.signedIn) {
    renderHeader(version, state.profile, state.signedIn);
    const choice = await select<'profile' | 'login' | 'logout' | 'back'>({
      message: s.hex(PALETTE.flame).bold('Account'),
      options: [
        { value: 'profile', label: 'View profile', hint: state.profile ? state.profile.email : 'Signed-in user details' },
        { value: 'login', label: 'Re-authenticate', hint: 'Sign in again via browser' },
        { value: 'logout', label: 'Sign out', hint: 'Revoke & remove local credentials' },
        { value: 'back', label: 'Back' },
      ],
    });
    if (isCancel(choice) || choice === 'back') return;

    renderHeader(version, state.profile, state.signedIn);
    if (choice === 'profile') {
      const loaded = await runInteractiveWhoami();
      if (loaded) state.profile = loaded;
      await pauseToMenu();
    } else if (choice === 'login') {
      const loaded = await runInteractiveLogin();
      const stored = await loadStoredAuth().catch(() => null);
      state.signedIn = Boolean(stored);
      if (loaded) state.profile = loaded;
      await pauseToMenu();
    } else {
      const signedOut = await runInteractiveLogout();
      if (signedOut) {
        state.signedIn = false;
        state.profile = null;
        await pauseToMenu();
        return;
      }
      await pauseToMenu();
    }
  }
}

async function runSettingsHub(
  version: string,
  profile: Profile | null,
  signedIn: boolean,
  settings: CliSettings,
): Promise<CliSettings> {
  let current = settings;
  while (true) {
    const s = createStyler();
    renderHeader(version, profile, signedIn);
    console.log();
    console.log(renderSettingsView(current, settingsFilePath()));
    console.log();

    const choice = await select<'downloadDir' | 'colorMode' | 'clearHistory' | 'checkSession' | 'endpoints' | 'reset' | 'back'>({
      message: s.hex(PALETTE.flame).bold('Settings'),
      options: [
        {
          value: 'downloadDir',
          label: 'Default download folder',
          hint: current.defaultDownloadDir ?? 'Ask each time',
        },
        {
          value: 'colorMode',
          label: 'Color mode',
          hint: current.colorMode,
        },
        {
          value: 'clearHistory',
          label: 'Clear history on exit',
          hint: current.clearHistory ? 'on' : 'off',
        },
        {
          value: 'checkSession',
          label: 'Verify session on start',
          hint: current.checkSessionOnStart ? 'on' : 'off',
        },
        {
          value: 'endpoints',
          label: 'View endpoints & paths',
          hint: 'API URL, OAuth client & token expiry',
        },
        {
          value: 'reset',
          label: 'Reset to defaults',
        },
        {
          value: 'back',
          label: 'Back',
        },
      ],
    });

    if (isCancel(choice) || choice === 'back') return current;

    if (choice === 'downloadDir') {
      const picked = await autocomplete<string>({
        message: 'Default download folder',
        placeholder: 'Pick a folder, or choose Ask each time',
        maxItems: 8,
        completeOnTab: true,
        filter: () => true,
        options() {
          const base = suggestOutputPaths(this.userInput, process.cwd(), homedir(), current.defaultDownloadDir);
          if (!this.userInput.trim()) {
            return [{ value: '__ask__', label: 'Ask each time (./)', hint: 'clear default' }, ...base];
          }
          return base;
        },
      });
      if (!isCancel(picked)) {
        const nextDir = picked === '__ask__' ? null : picked.trim() || null;
        current = await updateSettings({ defaultDownloadDir: nextDir });
      }
      continue;
    }

    if (choice === 'colorMode') {
      const nextMode = await select<ColorMode>({
        message: 'Color mode',
        initialValue: current.colorMode,
        options: [
          { value: 'auto', label: 'Auto (TTY)', hint: 'Colors only in interactive terminals' },
          { value: 'always', label: 'Always', hint: 'Enable colors even with TERM=dumb' },
          { value: 'never', label: 'Never', hint: 'Plain monochrome output' },
        ],
      });
      if (!isCancel(nextMode)) {
        current = await updateSettings({ colorMode: nextMode });
        setColorModePreference(current.colorMode);
      }
      continue;
    }

    if (choice === 'clearHistory') {
      current = await updateSettings({ clearHistory: !current.clearHistory });
      if (current.clearHistory) enterAltScreen();
      else exitAltScreen();
      continue;
    }

    if (choice === 'checkSession') {
      current = await updateSettings({ checkSessionOnStart: !current.checkSessionOnStart });
      continue;
    }

    if (choice === 'endpoints') {
      renderHeader(version, profile, signedIn);
      await runInteractiveConfig();
      await pauseToMenu();
      continue;
    }

    if (choice === 'reset') {
      const confirmed = await confirm({
        message: 'Reset all settings to defaults?',
        initialValue: false,
      });
      if (!isCancel(confirmed) && confirmed) {
        current = await resetSettings();
        setColorModePreference(current.colorMode);
        if (current.clearHistory) enterAltScreen();
        else exitAltScreen();
      }
    }
  }
}

export async function runInteractiveMenu(version: string): Promise<MenuExitReason> {
  const sym = symbols();
  const downloadedSummaries: string[] = [];
  const onExit = () => exitAltScreen();

  let settings = await loadSettings();
  setColorModePreference(settings.colorMode);

  if (settings.clearHistory) {
    enterAltScreen();
  }
  process.once('exit', onExit);

  try {
    let stored = await loadStoredAuth().catch(() => null);
    const state: { profile: Profile | null; signedIn: boolean } = {
      profile: null,
      signedIn: Boolean(stored),
    };
    let promptLoginMessage: string | null = null;

    renderHeader(version, state.profile, state.signedIn);

    if (stored) {
      if (settings.checkSessionOnStart) {
        const s = createStyler();
        const spin = makeSpinner();
        spin.start('Checking session...');
        try {
          state.profile = await getProfile();
          spin.stop(`Signed in as ${s.bold(state.profile.name)} ${s.hex(PALETTE.muted)(`<${state.profile.email}>`)}`);
        } catch (error) {
          if (isAuthFailure(error)) {
            state.signedIn = false;
            spin.stop(s.hex(PALETTE.amber)(`${sym.warning} Your stored session is expired or invalid.`));
            promptLoginMessage = 'Sign in again with your browser now?';
          } else {
            spin.stop(s.hex(PALETTE.amber)(`${sym.warning} Could not reach the API to verify your session.`));
          }
        }
      }
    } else {
      const s = createStyler();
      log.info(`Welcome to ${s.hex(PALETTE.amber).bold('Devstand CLI')}! Sign in to access your buyer library and downloads.`);
      promptLoginMessage = 'Sign in with your browser now?';
    }

    if (promptLoginMessage) {
      const shouldSignIn = await confirm({
        message: promptLoginMessage,
        active: 'Yes, sign in',
        inactive: 'Not now',
        initialValue: true,
      });
      if (isCancel(shouldSignIn)) {
        return 'exit';
      }
      if (shouldSignIn) {
        const loaded = await runInteractiveLogin();
        stored = await loadStoredAuth().catch(() => null);
        state.signedIn = Boolean(stored);
        if (loaded) state.profile = loaded;
        else await pauseToMenu();
      }
    }

    let updateAvailability: UpdateAvailability | null = await primeUpdateCheck(version, {
      command: null,
      json: false,
    });

    while (true) {
      const s = createStyler();
      renderHeader(version, state.profile, state.signedIn);

      const cache = await readUpdateCache();
      if (cache) {
        updateAvailability = availabilityFromCache(version, cache);
      }

      if (updateAvailability?.updateAvailable) {
        console.log(renderUpdateBanner(updateAvailability.currentVersion, updateAvailability.latestVersion));
        console.log();
      }

      const updateOption: Array<{ value: LandingAction; label: string; hint?: string }> =
        updateAvailability?.updateAvailable
          ? [
              {
                value: 'update',
                label: `Update to v${updateAvailability.latestVersion}`,
                hint: `From v${updateAvailability.currentVersion}`,
              },
            ]
          : [];

      const options: Array<{ value: LandingAction; label: string; hint?: string }> = state.signedIn
        ? [
            ...updateOption,
            { value: 'library', label: 'Library', hint: 'Owned products, releases & downloads' },
            { value: 'marketplace', label: 'Marketplace', hint: 'Browse & search all Devstand products' },
            { value: 'account', label: 'Account', hint: state.profile ? state.profile.email : 'Profile & session' },
            { value: 'settings', label: 'Settings', hint: 'Download folder, colors & preferences' },
            { value: 'shell', label: 'Shell', hint: 'Classic devstand> REPL' },
            { value: 'exit', label: 'Exit' },
          ]
        : [
            ...updateOption,
            { value: 'login', label: 'Sign in', hint: 'Authenticate via browser (OAuth PKCE)' },
            { value: 'marketplace', label: 'Marketplace', hint: 'Browse & search all Devstand products' },
            { value: 'settings', label: 'Settings', hint: 'Download folder, colors & preferences' },
            { value: 'shell', label: 'Shell', hint: 'Classic devstand> REPL' },
            { value: 'exit', label: 'Exit' },
          ];

      const action = await select<LandingAction>({
        message: s.hex(PALETTE.flame).bold('Devstand'),
        options,
      });

      if (isCancel(action) || action === 'exit') {
        return 'exit';
      }

      switch (action) {
        case 'update': {
          renderHeader(version, state.profile, state.signedIn);
          try {
            await runSelfUpdate(version);
            const refreshed = await readUpdateCache();
            updateAvailability = availabilityFromCache(version, refreshed);
          } catch (error) {
            log.error(formatError(error));
          }
          await pauseToMenu();
          break;
        }
        case 'library':
          await runLibraryHub(
            version,
            state.profile,
            state.signedIn,
            settings,
            (summary) => downloadedSummaries.push(summary),
          );
          break;
        case 'marketplace':
          await runMarketplaceHub(version, state, settings, (summary) => downloadedSummaries.push(summary));
          break;
        case 'account':
          await runAccountHub(version, state);
          break;
        case 'settings':
          settings = await runSettingsHub(version, state.profile, state.signedIn, settings);
          break;
        case 'login': {
          renderHeader(version, state.profile, state.signedIn);
          const loaded = await runInteractiveLogin();
          stored = await loadStoredAuth().catch(() => null);
          state.signedIn = Boolean(stored);
          if (loaded) state.profile = loaded;
          await pauseToMenu();
          break;
        }
        case 'shell':
          return 'shell';
      }
    }
  } finally {
    process.off('exit', onExit);
    exitAltScreen();
    for (const summary of downloadedSummaries) {
      console.log(summary);
    }
  }
}
