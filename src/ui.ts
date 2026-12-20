import ansis, { Ansis } from 'ansis';
import boxen from 'boxen';
import cliProgress from 'cli-progress';
import Table from 'cli-table3';
import gradient from 'gradient-string';
import ora from 'ora';
import stringWidth from 'string-width';
import type { CliSettings, ColorMode } from './settings';
import {
  marketplaceUrlForHref,
  slugFromHref,
  type CatalogueListing,
  type LibraryItem,
  type MarketplaceSearchResult,
  type Profile,
  type Release,
} from './api';

export const PALETTE = {
  coal: '#1e1a17',
  paper: '#f3f2ee',
  amber: '#ffa61d',
  flame: '#f97f1a',
  ember: '#f03820',
  border: '#5f564f',
  muted: '#8f857c',
  success: '#34d399',
} as const;

export type Tone = 'brand' | 'amber' | 'flame' | 'ember' | 'success' | 'muted';

export type ColorOptions = {
  isTTY?: boolean;
  env?: NodeJS.ProcessEnv;
  width?: number;
};

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

function resolveViewWidth(options: ColorOptions = {}): number {
  const raw = options.width ?? process.stdout.columns ?? 80;
  return Math.max(48, Math.min(raw, 96));
}

function visibleWidth(text: string): number {
  return stringWidth(text);
}

function padRight(text: string, width: number): string {
  const gap = Math.max(0, width - visibleWidth(text));
  return `${text}${' '.repeat(gap)}`;
}

function padLeft(text: string, width: number): string {
  const gap = Math.max(0, width - visibleWidth(text));
  return `${' '.repeat(gap)}${text}`;
}

function truncatePlain(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return '';
  if (visibleWidth(text) <= maxWidth) return text;
  const ellipsis = '…';
  if (maxWidth === 1) return ellipsis;
  let result = '';
  let used = 0;
  for (const { segment } of segmenter.segment(text)) {
    const segWidth = visibleWidth(segment);
    if (used + segWidth > maxWidth - 1) break;
    result += segment;
    used += segWidth;
  }
  return `${result.trimEnd()}${ellipsis}`;
}

function renderRule(width: number, options: ColorOptions = {}): string {
  const s = createStyler(options);
  const ch = supportsUnicode(options.env) ? '─' : '-';
  return s.hex(PALETTE.border)(ch.repeat(Math.max(12, width)));
}

function layoutColumns(left: string, right: string, totalWidth: number, minGap = 2): string {
  const rightW = visibleWidth(right);
  const leftW = visibleWidth(left);
  if (leftW + minGap + rightW <= totalWidth) {
    return `${left}${' '.repeat(totalWidth - leftW - rightW)}${right}`;
  }
  return `${left}${' '.repeat(minGap)}${right}`;
}

const brandGradientFn = gradient([PALETTE.amber, PALETTE.flame, PALETTE.ember]);
const barGradientPalette = [PALETTE.amber, PALETTE.flame, PALETTE.ember];

function interpolateRgb(hexA: string, hexB: string, t: number): [number, number, number] {
  const a = Number.parseInt(hexA.slice(1), 16);
  const b = Number.parseInt(hexB.slice(1), 16);
  const r = Math.round(((a >> 16) & 0xff) + (((b >> 16) & 0xff) - ((a >> 16) & 0xff)) * t);
  const g = Math.round(((a >> 8) & 0xff) + (((b >> 8) & 0xff) - ((a >> 8) & 0xff)) * t);
  const bl = Math.round((a & 0xff) + ((b & 0xff) - (a & 0xff)) * t);
  return [r, g, bl];
}

function gradientHexAt(ratio: number): [number, number, number] {
  const clamped = Math.max(0, Math.min(1, ratio));
  if (clamped <= 0.5) {
    return interpolateRgb(barGradientPalette[0]!, barGradientPalette[1]!, clamped * 2);
  }
  return interpolateRgb(barGradientPalette[1]!, barGradientPalette[2]!, (clamped - 0.5) * 2);
}

let colorModePreference: ColorMode = 'auto';

export function setColorModePreference(mode: ColorMode): void {
  colorModePreference = mode;
}

export function supportsColor(
  stream: { isTTY?: boolean } = process.stdout,
  env: NodeJS.ProcessEnv = process.env,
  mode: ColorMode = colorModePreference,
): boolean {
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') return false;
  if (env.FORCE_COLOR === '0' || env.FORCE_COLOR === 'false') return false;
  if (env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== '') return true;
  if (mode === 'never') return false;
  if (mode === 'always') return stream.isTTY === true;
  if (env.TERM === 'dumb') return false;
  return stream.isTTY === true;
}

export function isRichOutput(stream: { isTTY?: boolean } = process.stdout, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.CI && env.CI !== '0' && env.CI !== 'false') return false;
  if (env.TERM === 'dumb') return false;
  return stream.isTTY === true;
}

export function isInteractiveTerminal(): boolean {
  return process.stdin.isTTY === true && process.stdout.isTTY === true && !isCIEnv();
}

let inAltScreen = false;

export function isAltScreenActive(): boolean {
  return inAltScreen;
}

export function clearScreen(stream: NodeJS.WritableStream & { isTTY?: boolean } = process.stdout): void {
  if (stream.isTTY !== true) return;
  stream.write('\x1b[2J\x1b[H');
}

export function enterAltScreen(stream: NodeJS.WritableStream & { isTTY?: boolean } = process.stdout): void {
  if (stream.isTTY !== true || inAltScreen) return;
  inAltScreen = true;
  stream.write('\x1b[?1049h\x1b[2J\x1b[H');
}

export function exitAltScreen(stream: NodeJS.WritableStream & { isTTY?: boolean } = process.stdout): void {
  if (!inAltScreen) return;
  inAltScreen = false;
  if (stream.isTTY === true) {
    stream.write('\x1b[?25h\x1b[?1049l');
  }
}

function isCIEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.CI && env.CI !== '0' && env.CI !== 'false');
}

export function supportsUnicode(env: NodeJS.ProcessEnv = process.env): boolean {
  if (process.platform !== 'win32') return env.TERM !== 'linux';
  return Boolean(
    env.CI ||
      env.WT_SESSION ||
      env.TERMINUS_SUBLIME ||
      env.ConEmuTask === '{cmd::Cmder}' ||
      env.TERM_PROGRAM === 'Terminus-Sublime' ||
      env.TERM_PROGRAM === 'vscode' ||
      env.TERM === 'xterm-256color' ||
      env.TERM === 'alacritty',
  );
}

export function createStyler(options: ColorOptions = {}): Ansis {
  const env = options.env ?? process.env;
  const enabled = supportsColor({ isTTY: options.isTTY ?? process.stdout.isTTY === true }, env);
  return enabled ? new Ansis(3) : new Ansis(0);
}

export function style(): Ansis {
  return supportsColor(process.stdout) ? ansis : createStyler({ isTTY: false });
}

export function brandGradient(text: string, options: ColorOptions = {}): string {
  const env = options.env ?? process.env;
  const enabled = supportsColor({ isTTY: options.isTTY ?? process.stdout.isTTY === true }, env);
  if (!enabled) return text;
  return brandGradientFn(text);
}

export function brandGradientMultiline(text: string, options: ColorOptions = {}): string {
  const env = options.env ?? process.env;
  const enabled = supportsColor({ isTTY: options.isTTY ?? process.stdout.isTTY === true }, env);
  if (!enabled) return text;
  return brandGradientFn.multiline(text);
}

export function symbols(env: NodeJS.ProcessEnv = process.env) {
  const unicode = supportsUnicode(env);
  return {
    success: unicode ? '✔' : '+',
    error: unicode ? '✖' : 'x',
    warning: unicode ? '▲' : '!',
    info: unicode ? '◆' : '*',
    pointer: unicode ? '▸' : '>',
    dot: unicode ? '·' : '|',
    dash: '-',
    circleFilled: unicode ? '●' : '*',
    circleHalf: unicode ? '◐' : 'o',
    circleRing: unicode ? '◌' : 'o',
    circleQuarter: unicode ? '◔' : 'o',
    circleEmpty: unicode ? '○' : '-',
    barFill: unicode ? '━' : '=',
    barEmpty: unicode ? '─' : '-',
  };
}

export function toneHex(tone: Tone): string {
  switch (tone) {
    case 'brand':
    case 'flame':
      return PALETTE.flame;
    case 'amber':
      return PALETTE.amber;
    case 'ember':
      return PALETTE.ember;
    case 'success':
      return PALETTE.success;
    case 'muted':
    default:
      return PALETTE.border;
  }
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '-';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KiB', 'MiB', 'GiB'];
  let value = bytes;
  let unit = -1;
  do {
    value /= 1024;
    unit += 1;
  } while (value >= 1024 && unit < units.length - 1);
  return `${value >= 100 ? value.toFixed(0) : value >= 10 ? value.toFixed(1) : value.toFixed(2)} ${units[unit]}`;
}

export function formatSpeed(bytesPerSecond: number): string {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return '-';
  return `${formatBytes(Math.round(bytesPerSecond))}/s`;
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '-';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 60) return `${(ms / 1000).toFixed(1)}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return `${minutes}m ${seconds}s`;
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return `${hours}h ${remainingMinutes}m`;
}

export function formatRelativeTime(timestampMs: number, nowMs = Date.now()): string {
  if (!Number.isFinite(timestampMs)) return '-';
  const diffMs = timestampMs - nowMs;
  const past = diffMs < 0;
  const absSeconds = Math.round(Math.abs(diffMs) / 1000);
  if (absSeconds < 60) return past ? 'just now' : 'in <1m';
  const absMinutes = Math.round(absSeconds / 60);
  if (absMinutes < 60) return past ? `${absMinutes}m ago` : `in ${absMinutes}m`;
  const absHours = Math.round(absMinutes / 60);
  if (absHours < 48) return past ? `${absHours}h ago` : `in ${absHours}h`;
  const absDays = Math.round(absHours / 24);
  return past ? `${absDays}d ago` : `in ${absDays}d`;
}

export function formatDate(value: string | null): string {
  return value ? value.slice(0, 10) : '-';
}

export function renderBrandBadge(label = 'DEVSTAND', options: ColorOptions = {}): string {
  const s = createStyler(options);
  return s.bgHex(PALETTE.flame).hex(PALETTE.coal).bold(` ${label} `);
}

export function renderVersionBadge(version: string, options: ColorOptions = {}): string {
  const s = createStyler(options);
  return s.bgHex(PALETTE.coal).hex(PALETTE.paper)(` v${version} `);
}

export function renderBanner(version: string, options: ColorOptions & { subtitle?: string } = {}): string {
  const env = options.env ?? process.env;
  const isColor = supportsColor({ isTTY: options.isTTY ?? process.stdout.isTTY === true }, env);
  const s = createStyler({ isTTY: options.isTTY, env });
  const sym = symbols(env);
  const subtitle = options.subtitle?.trim();
  const columns = process.stdout.columns ?? 80;

  const badge = isColor
    ? s.bgHex(PALETTE.amber).hex(PALETTE.coal).bold(` v${version} `)
    : `v${version}`;
  const metaText = subtitle ? `${subtitle}  ${sym.dot}  devstand.com` : 'devstand.com';
  const metaLine = `${badge}  ${s.hex(PALETTE.muted)(metaText)}`;

  if (!supportsUnicode(env) || columns < 66) {
    return `${renderBrandBadge('DEVSTAND', { isTTY: options.isTTY, env })} ${metaLine}`;
  }

  const artLines = [
    '█████▄  ██████  ██  ██  ▄█████  ██████  ▄████▄  ███  ██  █████▄',
    '██  ██  ██      ██  ██  ██        ██    ██  ██  ████ ██  ██  ██',
    '██  ██  █████   ██  ██  ▀████▄    ██    ██████  ██ ████  ██  ██',
    '██  ██  ██       ████       ██    ██    ██  ██  ██  ███  ██  ██',
    '█████▀  ██████    ██    █████▀    ██    ██  ██  ██   ██  █████▀',
  ];
  const coloredArt = isColor
    ? brandGradientMultiline(artLines.join('\n'), { isTTY: true, env })
    : artLines.join('\n');

  return `${coloredArt}\n\n${metaLine}`;
}

export function renderChannelBadge(channel: string, options: ColorOptions = {}): string {
  const s = createStyler(options);
  const sym = symbols(options.env);
  const normalized = channel.toLowerCase();
  if (normalized === 'stable' || normalized === 'release') {
    return s.hex(PALETTE.success)(`${sym.circleFilled} ${channel}`);
  }
  if (normalized === 'beta' || normalized === 'rc' || normalized === 'preview') {
    return s.hex(PALETTE.amber)(`${sym.circleHalf} ${channel}`);
  }
  if (normalized === 'alpha' || normalized === 'nightly' || normalized === 'canary') {
    return s.hex(PALETTE.ember)(`${sym.circleRing} ${channel}`);
  }
  return s.hex(PALETTE.muted)(`${sym.circleEmpty} ${channel}`);
}

export function renderStatusBadge(status: string, options: ColorOptions = {}): string {
  const s = createStyler(options);
  const sym = symbols(options.env);
  const normalized = status.toLowerCase();
  if (normalized === 'active') {
    return s.hex(PALETTE.success)(`${sym.circleFilled} ${status}`);
  }
  if (normalized === 'revoked' || normalized === 'expired' || normalized === 'suspended' || normalized === 'refunded') {
    return s.hex(PALETTE.ember)(`${sym.error} ${status}`);
  }
  return s.hex(PALETTE.amber)(`${sym.circleEmpty} ${status}`);
}

export function renderDownloadBadge(hasDownload: boolean, options: ColorOptions = {}): string {
  const s = createStyler(options);
  const sym = symbols(options.env);
  return hasDownload
    ? s.hex(PALETTE.success)(`${sym.success} ready`)
    : s.hex(PALETTE.muted)(`${sym.dash} none`);
}

export type CardOptions = ColorOptions & {
  title?: string;
  footer?: string;
  tone?: Tone;
  paddingX?: number;
  paddingY?: number;
};

export function renderCard(content: string, options: CardOptions = {}): string {
  const env = options.env ?? process.env;
  const isColor = supportsColor({ isTTY: options.isTTY ?? process.stdout.isTTY === true }, env);
  const s = createStyler({ isTTY: options.isTTY, env });
  const unicode = supportsUnicode(env);
  const borderHex = toneHex(options.tone ?? 'muted');

  const styledTitle = options.title
    ? isColor
      ? s.hex(options.tone === 'muted' ? PALETTE.amber : borderHex).bold(options.title)
      : options.title
    : undefined;

  const styledFooter = options.footer
    ? isColor
      ? s.hex(PALETTE.muted)(options.footer)
      : options.footer
    : undefined;

  if (!isColor && !unicode) {
    const lines = [options.title ? `[${options.title}]` : null, content, options.footer ?? null].filter(Boolean);
    return lines.join('\n');
  }

  return boxen(content, {
    borderStyle: unicode ? 'round' : 'single',
    borderColor: isColor ? borderHex : undefined,
    dimBorder: !isColor,
    title: styledTitle,
    titleAlignment: 'left',
    footer: styledFooter,
    footerAlignment: 'left',
    padding: {
      top: options.paddingY ?? 0,
      bottom: options.paddingY ?? 0,
      left: options.paddingX ?? 2,
      right: options.paddingX ?? 2,
    },
  });
}

export function renderKeyValueRows(
  rows: Array<[string, string]>,
  options: ColorOptions = {},
): string {
  const s = createStyler(options);
  const labelWidth = Math.max(0, ...rows.map(([label]) => label.length));
  return rows
    .map(([label, value]) => `${s.hex(PALETTE.muted)(label.padEnd(labelWidth))}  ${value}`)
    .join('\n');
}

export type StyledTableOptions = ColorOptions & {
  colAligns?: Array<'left' | 'center' | 'right'>;
};

export function renderStyledTable(
  headers: string[],
  rows: string[][],
  options: StyledTableOptions = {},
): string {
  const env = options.env ?? process.env;
  const isColor = supportsColor({ isTTY: options.isTTY ?? process.stdout.isTTY === true }, env);
  const s = createStyler({ isTTY: options.isTTY, env });
  const unicode = supportsUnicode(env);
  const border = (ch: string) => (isColor ? s.hex(PALETTE.border)(ch) : ch);

  const table = new Table({
    head: headers.map((header) => (isColor ? s.hex(PALETTE.amber).bold(header) : header)),
    colAligns: options.colAligns ?? headers.map(() => 'left'),
    style: {
      head: [],
      border: [],
      'padding-left': 1,
      'padding-right': 1,
    },
    chars: unicode
      ? {
          top: border('─'),
          'top-mid': border('┬'),
          'top-left': border('╭'),
          'top-right': border('╮'),
          bottom: border('─'),
          'bottom-mid': border('┴'),
          'bottom-left': border('╰'),
          'bottom-right': border('╯'),
          left: border('│'),
          'left-mid': border('├'),
          mid: border('─'),
          'mid-mid': border('┼'),
          right: border('│'),
          'right-mid': border('┤'),
          middle: border('│'),
        }
      : undefined,
  });

  for (const row of rows) {
    table.push(row);
  }
  return table.toString();
}

export function renderLibraryView(items: LibraryItem[], options: ColorOptions = {}): string {
  const s = createStyler(options);
  const sym = symbols(options.env);
  const width = resolveViewWidth(options);

  if (items.length === 0) {
    return [
      s.bold('Library'),
      renderRule(width, options),
      s.hex(PALETTE.muted)('No products in your buyer library yet.'),
    ].join('\n');
  }

  const downloadable = items.filter((item) => item.hasDownload).length;
  const headerLeft = s.bold('Library');
  const headerRight =
    `${s.hex(PALETTE.amber)(String(items.length))} ${s.hex(PALETTE.muted)(items.length === 1 ? 'product' : 'products')}` +
    ` ${s.hex(PALETTE.border)(sym.dot)} ` +
    `${s.hex(PALETTE.success)(String(downloadable))} ${s.hex(PALETTE.muted)('ready')}`;

  const idLabels = items.map((item) => `#${item.productId}`);
  const idColWidth = Math.max(...idLabels.map((label) => visibleWidth(label)));
  const indent = ' '.repeat(idColWidth + 2);

  const blocks = items.map((item, index) => {
    const idText = s.hex(PALETTE.muted)(padRight(idLabels[index]!, idColWidth));
    const versionPlain = item.latestRelease?.version ? `v${item.latestRelease.version}` : '-';
    const versionText = item.latestRelease?.version
      ? s.hex(PALETTE.flame).bold(versionPlain)
      : s.hex(PALETTE.muted)(versionPlain);

    const maxTitleWidth = Math.max(16, width - idColWidth - 2 - visibleWidth(versionPlain) - 2);
    const titleText = s.bold(truncatePlain(item.title, maxTitleWidth));
    const topLine = layoutColumns(`${idText}  ${titleText}`, versionText, width);

    const statusBadge =
      item.status.toLowerCase() === 'active'
        ? ''
        : ` ${sym.dot} ${renderStatusBadge(item.status, options)}`;
    const statusPlain = item.status.toLowerCase() === 'active' ? '' : ` ${sym.dot} ${item.status}`;
    const fileRight = item.hasDownload
      ? s.hex(PALETTE.success)(`${sym.circleFilled} ready`)
      : s.hex(PALETTE.muted)(`${sym.dash} no file`);
    const fileRightWidth = visibleWidth(item.hasDownload ? `${sym.circleFilled} ready` : `${sym.dash} no file`);

    const maxMetaWidth = Math.max(16, width - (idColWidth + 2) - fileRightWidth - 2);
    const slugPlain = item.slug;
    const authorPart = ` ${sym.dot} ${item.authorName}`;
    const remainingForAuthor = Math.max(0, maxMetaWidth - visibleWidth(slugPlain) - visibleWidth(statusPlain));
    const authorPlain =
      remainingForAuthor > 4 ? truncatePlain(authorPart, remainingForAuthor) : '';
    const metaLeft =
      `${indent}${s.hex(PALETTE.amber)(truncatePlain(slugPlain, maxMetaWidth))}` +
      `${s.hex(PALETTE.muted)(authorPlain)}${statusBadge}`;
    const bottomLine = layoutColumns(metaLeft, fileRight, width);

    return `${topLine}\n${bottomLine}`;
  });

  return [layoutColumns(headerLeft, headerRight, width), renderRule(width, options), '', blocks.join('\n\n')].join('\n');
}

export function renderReleasesView(item: LibraryItem, releases: Release[], options: ColorOptions = {}): string {
  const s = createStyler(options);
  const sym = symbols(options.env);
  const width = resolveViewWidth(options);

  const titleLine = s.bold(truncatePlain(item.title, width));
  const statusPart =
    item.status.toLowerCase() === 'active'
      ? s.hex(PALETTE.success)(`${sym.circleFilled} active`)
      : renderStatusBadge(item.status, options);
  const metaLine =
    `${s.hex(PALETTE.muted)(`#${item.productId}`)}  ${s.hex(PALETTE.border)(sym.dot)}  ` +
    `${s.hex(PALETTE.amber)(item.slug)}  ${s.hex(PALETTE.border)(sym.dot)}  ` +
    `${s.hex(PALETTE.muted)(item.authorName)}  ${s.hex(PALETTE.border)(sym.dot)}  ${statusPart}`;

  if (releases.length === 0) {
    return [
      titleLine,
      metaLine,
      renderRule(width, options),
      s.hex(PALETTE.muted)('No published downloadable releases were found.'),
    ].join('\n');
  }

  const versionLabels = releases.map((release, index) =>
    index === 0 ? `${release.version}  latest` : release.version,
  );
  const channelLabels = releases.map((release) => `${sym.circleFilled} ${release.channel}`);
  const sizeLabels = releases.map((release) =>
    formatBytes(release.files.reduce((sum, file) => sum + file.sizeBytes, 0)),
  );
  const fileLabels = releases.map((release) => String(release.files.length));

  const versionW = Math.max(visibleWidth('VERSION'), ...versionLabels.map((value) => visibleWidth(value)));
  const channelW = Math.max(visibleWidth('CHANNEL'), ...channelLabels.map((value) => visibleWidth(value)));
  const publishedW = 10;
  const filesW = Math.max(visibleWidth('FILES'), ...fileLabels.map((value) => visibleWidth(value)));
  const sizeW = Math.max(visibleWidth('SIZE'), ...sizeLabels.map((value) => visibleWidth(value)));
  const compact = 2 + versionW + 2 + channelW + 2 + publishedW + 2 + filesW + 2 + sizeW > width;

  const lines: string[] = [titleLine, metaLine, renderRule(width, options), ''];

  if (compact) {
    for (let index = 0; index < releases.length; index += 1) {
      const release = releases[index]!;
      const versionStyled =
        index === 0
          ? `${s.hex(PALETTE.flame).bold(release.version)}  ${s.hex(PALETTE.muted)('latest')}`
          : s.hex(PALETTE.amber)(release.version);
      const sizeText = s.bold(sizeLabels[index]!);
      lines.push(layoutColumns(`  ${versionStyled}`, sizeText, width));
      const detail =
        `    ${renderChannelBadge(release.channel, options)}` +
        `  ${s.hex(PALETTE.border)(sym.dot)}  ${s.hex(PALETTE.muted)(formatDate(release.publishedAt))}` +
        `  ${s.hex(PALETTE.border)(sym.dot)}  ${s.hex(PALETTE.muted)(`${release.files.length} ${release.files.length === 1 ? 'file' : 'files'}`)}`;
      lines.push(detail);
      lines.push(`    ${s.hex(PALETTE.muted)(release.id)}`);
      if (index < releases.length - 1) lines.push('');
    }
  } else {
    const header =
      `  ${s.hex(PALETTE.muted)(padRight('VERSION', versionW))}` +
      `  ${s.hex(PALETTE.muted)(padRight('CHANNEL', channelW))}` +
      `  ${s.hex(PALETTE.muted)(padRight('PUBLISHED', publishedW))}` +
      `  ${s.hex(PALETTE.muted)(padLeft('FILES', filesW))}` +
      `  ${s.hex(PALETTE.muted)(padLeft('SIZE', sizeW))}`;
    lines.push(header);

    for (let index = 0; index < releases.length; index += 1) {
      const release = releases[index]!;
      const rawVersion = versionLabels[index]!;
      const versionStyled =
        index === 0
          ? `${s.hex(PALETTE.flame).bold(release.version)}  ${s.hex(PALETTE.muted)('latest')}${' '.repeat(Math.max(0, versionW - visibleWidth(rawVersion)))}`
          : padRight(s.hex(PALETTE.amber)(release.version), versionW);
      const channelStyled = padRight(renderChannelBadge(release.channel, options), channelW);
      const dateStyled = s.hex(PALETTE.muted)(padRight(formatDate(release.publishedAt), publishedW));
      const filesStyled = s.hex(PALETTE.muted)(padLeft(fileLabels[index]!, filesW));
      const sizeStyled = padLeft(sizeLabels[index]!, sizeW);

      lines.push(`  ${versionStyled}  ${channelStyled}  ${dateStyled}  ${filesStyled}  ${sizeStyled}`);
      lines.push(`    ${s.hex(PALETTE.muted)(release.id)}`);
    }
  }

  lines.push('');
  lines.push(
    `${s.hex(PALETTE.amber)(String(releases.length))} ${s.hex(PALETTE.muted)(releases.length === 1 ? 'release' : 'releases')}` +
      `  ${s.hex(PALETTE.border)(sym.dot)}  ` +
      `${s.hex(PALETTE.muted)(`devstand download ${item.slug}`)}`,
  );

  return lines.join('\n');
}

export function renderCatalogueView(
  listings: CatalogueListing[],
  options: ColorOptions & { filterLabel?: string; totalCount?: number } = {},
): string {
  const s = createStyler(options);
  const sym = symbols(options.env);
  const width = resolveViewWidth(options);
  const heading = options.filterLabel ? `Marketplace ${sym.dot} ${options.filterLabel}` : 'Marketplace';

  if (listings.length === 0) {
    return [
      s.bold(heading),
      renderRule(width, options),
      s.hex(PALETTE.muted)('No published products match this filter.'),
    ].join('\n');
  }

  const total = options.totalCount ?? listings.length;
  const countLabel =
    total > listings.length
      ? `${s.hex(PALETTE.amber)(String(listings.length))} ${s.hex(PALETTE.muted)(`of ${total}`)}`
      : `${s.hex(PALETTE.amber)(String(listings.length))} ${s.hex(PALETTE.muted)(listings.length === 1 ? 'product' : 'products')}`;

  const blocks = listings.map((listing) => {
    const paidPrice = !listing.isFree && listing.price ? listing.price : null;
    const priceSuffixPlain = paidPrice ? `  ${paidPrice}` : '';
    const maxTitleWidth = Math.max(16, width - visibleWidth(priceSuffixPlain));
    const priceStyled = paidPrice ? `  ${s.hex(PALETTE.flame).bold(paidPrice)}` : '';
    const titleLine = `${s.bold(truncatePlain(listing.title, maxTitleWidth))}${priceStyled}`;

    const slug = slugFromHref(listing.href);
    const metaParts: string[] = [slug];
    if (listing.productType?.name) metaParts.push(listing.productType.name);
    if (listing.author) metaParts.push(listing.authorVerified ? `${listing.author} ${sym.success}` : listing.author);
    if (listing.platforms && listing.platforms !== '-') metaParts.push(listing.platforms);
    if (listing.averageRating !== null && listing.reviewCount > 0) {
      metaParts.push(`${listing.averageRating.toFixed(1)}/5 (${listing.reviewCount})`);
    }
    const metaPlain = truncatePlain(metaParts.slice(1).join(` ${sym.dot} `), Math.max(0, width - visibleWidth(slug) - 3));
    const metaLine = `${s.hex(PALETTE.amber)(slug)}${metaPlain ? s.hex(PALETTE.muted)(` ${sym.dot} ${metaPlain}`) : ''}`;

    const description = listing.description?.replace(/\s+/g, ' ').trim();
    if (!description) return `${titleLine}\n${metaLine}`;
    const descLine = s.hex(PALETTE.muted)(truncatePlain(description, width));
    return `${titleLine}\n${metaLine}\n${descLine}`;
  });

  return [layoutColumns(s.bold(heading), countLabel, width), renderRule(width, options), '', blocks.join('\n\n')].join('\n');
}

export function renderCatalogueDetail(listing: CatalogueListing, options: ColorOptions = {}): string {
  const s = createStyler(options);
  const sym = symbols(options.env);
  const width = resolveViewWidth(options);
  const url = marketplaceUrlForHref(listing.href);

  const lines = [
    `${s.bold(truncatePlain(listing.title, width))}${listing.isFree || !listing.price ? '' : `  ${s.hex(PALETTE.flame).bold(listing.price)}`}`,
    renderRule(width, options),
  ];

  const rows: Array<[string, string]> = [
    ['Slug', s.hex(PALETTE.amber)(slugFromHref(listing.href))],
    ['Type', listing.productType?.name ?? '-'],
    ['Price', listing.isFree ? s.hex(PALETTE.success)(listing.price || 'Free') : s.hex(PALETTE.flame)(listing.price)],
    ['Author', listing.authorVerified ? `${listing.author} ${s.hex(PALETTE.success)(sym.success)}` : listing.author],
    ['Status', listing.release || '-'],
  ];
  if (listing.platforms && listing.platforms !== '-') rows.push(['Platforms', listing.platforms]);
  if (listing.compatibility && listing.compatibility !== '-') rows.push(['Versions', listing.compatibility]);
  if (listing.averageRating !== null && listing.reviewCount > 0) {
    rows.push(['Rating', `${listing.averageRating.toFixed(1)} / 5 (${listing.reviewCount} reviews)`]);
  }
  if (listing.tags.length > 0) rows.push(['Tags', listing.tags.join(', ')]);
  rows.push(['URL', s.hex(PALETTE.muted)(url)]);

  lines.push(renderKeyValueRows(rows, options));

  const description = listing.description?.replace(/\s+/g, ' ').trim();
  if (description) {
    lines.push('');
    lines.push(description);
  }
  return lines.join('\n');
}

export function renderSearchView(
  query: string,
  result: MarketplaceSearchResult,
  options: ColorOptions = {},
): string {
  const s = createStyler(options);
  const sym = symbols(options.env);
  const width = resolveViewWidth(options);
  const totalCount = result.products.length + result.organizations.length;

  const headerLeft = `${s.bold('Search')}  ${s.hex(PALETTE.amber)(`"${query}"`)}`;
  const headerRight = `${s.hex(PALETTE.amber)(String(totalCount))} ${s.hex(PALETTE.muted)(totalCount === 1 ? 'result' : 'results')}`;

  if (totalCount === 0) {
    return [
      layoutColumns(headerLeft, headerRight, width),
      renderRule(width, options),
      s.hex(PALETTE.muted)(`No marketplace results found for "${query}".`),
    ].join('\n');
  }

  const sections: string[] = [layoutColumns(headerLeft, headerRight, width), renderRule(width, options)];

  if (result.products.length > 0) {
    const idLabels = result.products.map((hit) => `#${hit.id}`);
    const idColWidth = Math.max(...idLabels.map((label) => visibleWidth(label)));
    const indent = ' '.repeat(idColWidth + 2);

    const productBlocks = result.products.map((hit, index) => {
      const idText = s.hex(PALETTE.muted)(padRight(idLabels[index]!, idColWidth));
      const slug = slugFromHref(hit.href);
      const maxTitleWidth = Math.max(16, width - idColWidth - 2);
      const titleLine = `${idText}  ${s.bold(truncatePlain(hit.title, maxTitleWidth))}`;
      const authorPart = hit.subtitle ? ` ${sym.dot} ${hit.subtitle}` : '';
      const metaMax = Math.max(16, width - (idColWidth + 2));
      const metaLine = `${indent}${s.hex(PALETTE.amber)(slug)}${s.hex(PALETTE.muted)(truncatePlain(authorPart, Math.max(0, metaMax - visibleWidth(slug))))}`;
      return `${titleLine}\n${metaLine}`;
    });
    sections.push('', productBlocks.join('\n\n'));
  }

  if (result.organizations.length > 0) {
    sections.push('', s.hex(PALETTE.muted).bold('ORGANIZATIONS'));
    for (const org of result.organizations) {
      const handle = org.href.replace(/^\/+/, '');
      const line = `  ${s.bold(org.title)}  ${s.hex(PALETTE.muted)(handle)}`;
      sections.push(line);
    }
  }

  return sections.join('\n');
}

export function renderProfileCard(profile: Profile, options: ColorOptions = {}): string {
  const s = createStyler(options);
  return renderCard(
    renderKeyValueRows(
      [
        ['Name', s.bold(profile.name)],
        ['Email', s.hex(PALETTE.amber)(profile.email)],
        ['ID', s.hex(PALETTE.muted)(profile.id)],
      ],
      options,
    ),
    {
      ...options,
      title: 'Signed in',
      tone: 'success',
      footer: 'devstand.com',
    },
  );
}

export type ConfigSummary = {
  apiUrl: string;
  authUrl: string;
  clientId: string;
  credentialsPath: string;
  settingsPath?: string;
  signedIn: boolean;
  accessTokenExpiresAt: string | null;
  refreshTokenExpiresAt: string | null;
};

export function renderSettingsView(
  settings: CliSettings,
  settingsPath: string,
  options: ColorOptions = {},
): string {
  const s = createStyler(options);
  const sym = symbols(options.env);
  const width = resolveViewWidth(options);

  const onOff = (enabled: boolean) =>
    enabled
      ? s.hex(PALETTE.success)(`${sym.circleFilled} on`)
      : s.hex(PALETTE.muted)(`${sym.circleEmpty} off`);

  const rows: Array<[string, string]> = [
    [
      'Default download folder',
      settings.defaultDownloadDir
        ? s.hex(PALETTE.amber)(settings.defaultDownloadDir)
        : s.hex(PALETTE.muted)('Ask each time (./)'),
    ],
    [
      'Color mode',
      settings.colorMode === 'auto'
        ? s.hex(PALETTE.amber)('auto (TTY)')
        : settings.colorMode === 'always'
          ? s.hex(PALETTE.flame)('always')
          : s.hex(PALETTE.muted)('never'),
    ],
    ['Clear history on exit', onOff(settings.clearHistory)],
    ['Verify session on start', onOff(settings.checkSessionOnStart)],
    ['File', s.hex(PALETTE.muted)(settingsPath)],
  ];

  return [
    s.bold('Settings'),
    renderRule(width, options),
    '',
    renderKeyValueRows(rows, options),
  ].join('\n');
}

export function renderConfigCard(config: ConfigSummary, options: ColorOptions = {}): string {
  const s = createStyler(options);
  const sym = symbols(options.env);
  const statusText = config.signedIn
    ? s.hex(PALETTE.success)(`${sym.circleFilled} signed in`)
    : s.hex(PALETTE.muted)(`${sym.circleEmpty} signed out`);

  const formatExpiry = (iso: string | null): string => {
    if (!iso) return s.hex(PALETTE.muted)('-');
    const ms = Date.parse(iso);
    const relative = formatRelativeTime(ms);
    const expired = ms <= Date.now();
    const relStyled = expired ? s.hex(PALETTE.ember)(relative) : s.hex(PALETTE.amber)(relative);
    return `${iso.replace('T', ' ').slice(0, 19)}Z  ${s.hex(PALETTE.muted)('(')}${relStyled}${s.hex(PALETTE.muted)(')')}`;
  };

  return renderCard(
    renderKeyValueRows(
      [
        ['Status', statusText],
        ['API URL', s.hex(PALETTE.amber)(config.apiUrl)],
        ['Auth URL', config.authUrl],
        ['Client ID', s.hex(PALETTE.muted)(config.clientId)],
        ['Credentials', config.credentialsPath],
        ...(config.settingsPath ? ([['Settings', config.settingsPath]] as Array<[string, string]>) : []),
        ['Access token', formatExpiry(config.accessTokenExpiresAt)],
        ['Refresh token', formatExpiry(config.refreshTokenExpiresAt)],
      ],
      options,
    ),
    {
      ...options,
      title: 'Configuration',
      tone: 'flame',
    },
  );
}

export function renderDownloadCompleteCard(
  input: {
    filename: string;
    path: string;
    bytes: number;
    elapsedMs: number;
    releaseVersion?: string | null;
  },
  options: ColorOptions = {},
): string {
  const s = createStyler(options);
  const avgSpeed = input.elapsedMs > 0 ? formatSpeed((input.bytes / input.elapsedMs) * 1000) : '-';
  const rows: Array<[string, string]> = [
    ['File', s.bold(input.filename)],
    ...(input.releaseVersion ? ([['Release', s.hex(PALETTE.amber)(input.releaseVersion)]] as Array<[string, string]>) : []),
    ['Size', s.hex(PALETTE.flame)(formatBytes(input.bytes))],
    ['Time', `${formatDuration(input.elapsedMs)}  ${s.hex(PALETTE.muted)(`(${avgSpeed})`)}`],
    ['Saved to', s.hex(PALETTE.muted)(input.path)],
  ];
  return renderCard(renderKeyValueRows(rows, options), {
    ...options,
    title: 'Download complete',
    tone: 'success',
  });
}

export function renderErrorCard(message: string, hint?: string, options: ColorOptions = {}): string {
  const s = createStyler({ isTTY: options.isTTY ?? process.stderr.isTTY === true, env: options.env });
  const sym = symbols(options.env);
  const body = hint ? `${message}\n  ${s.hex(PALETTE.muted)(hint)}` : message;
  if (!isRichOutput({ isTTY: options.isTTY ?? process.stderr.isTTY === true }, options.env)) {
    return `error: ${message}`;
  }
  return renderCard(`${s.hex(PALETTE.ember).bold(sym.error)} ${body}`, {
    ...options,
    isTTY: options.isTTY ?? process.stderr.isTTY === true,
    title: 'Error',
    tone: 'ember',
  });
}

export function renderHelpScreen(version: string, options: ColorOptions = {}): string {
  const env = options.env ?? process.env;
  const s = createStyler({ isTTY: options.isTTY ?? process.stdout.isTTY === true, env });
  const unicode = supportsUnicode(env);

  if (!supportsColor({ isTTY: options.isTTY ?? process.stdout.isTTY === true }, env)) {
    return `Devstand CLI ${version}

Usage:
  devstand <command> [options]

Commands:
  login                 Sign in through your browser
  logout                Revoke and remove local credentials
  whoami                Show the signed-in profile
  library               List products in your buyer library
  releases <product>    List published releases for a product
  download <product>    Download the latest or selected release (auto-claims free products)
  claim <product>       Add a free product to your buyer library
  browse                Browse published products on Devstand
  search <query>        Search products across the Devstand marketplace
  config                Show CLI endpoint and credential configuration
  update                Install the latest published devstand-cli release
  shell                 Open the interactive command shell
  help                  Show this help
  version               Show the CLI version

Run \`devstand\` with no arguments to open the interactive menu.

Product can be a numeric product ID, exact slug, or unique partial slug/title.

Browse options:
  --type <slug>           Filter marketplace listings by product type
  --sort <mode>           Sort: newest, rating, price-asc, price-desc, name
  --free                  Show only free products
  --paid                  Show only paid products
  --page <number>         Page number (1-based)
  --limit <count>         Items per page / displayed listings

Download options:
  --release <id|version>  Download a specific release
  --output, -o <path>     Output file or directory
  --force, -f             Overwrite an existing file

Login options:
  --client-id <id>        Public OAuth client ID override (or DEVSTAND_CLIENT_ID)
  --api-url <url>         API base URL for login (default: https://www.devstand.com/v1)
  --auth-url <url>        Authorize URL for login (default: https://www.devstand.com/oauth/authorize)
  --no-open               Print the sign-in URL instead of opening a browser

After login, API commands use the API origin stored with the credentials.

Other options:
  --json                  Print machine-readable JSON
  --help, -h              Show help
  --version               Show version

Local API example:
  devstand login --api-url http://localhost:4000/v1 --auth-url http://localhost:3000/oauth/authorize --client-id <id>
`;
  }

  const section = (title: string) => s.hex(PALETTE.flame).bold(title);
  const cmd = (name: string) => s.hex(PALETTE.amber).bold(name);
  const flag = (name: string) => s.hex(PALETTE.amber)(name);
  const muted = (text: string) => s.hex(PALETTE.muted)(text);
  const line = (label: string, description: string, width = 24) =>
    `  ${label}${' '.repeat(Math.max(2, width - ansis.strip(label).length))}${description}`;

  const banner = renderBanner(version, { isTTY: options.isTTY, env });
  const divider = unicode ? s.hex(PALETTE.border)('─'.repeat(56)) : '-'.repeat(56);

  return [
    banner,
    '',
    `${section('Usage')}`,
    `  ${cmd('devstand')}                      ${muted('Open the interactive arrow-key menu')}`,
    `  ${cmd('devstand')} ${muted('<command> [options]')}  ${muted('Run a command directly')}`,
    '',
    section('Commands'),
    line(cmd('login'), 'Sign in through your browser'),
    line(cmd('logout'), 'Revoke and remove local credentials'),
    line(cmd('whoami'), 'Show the signed-in profile'),
    line(cmd('library'), 'List products in your buyer library'),
    line(`${cmd('releases')} ${muted('<product>')}`, 'List published releases for a product'),
    line(`${cmd('download')} ${muted('<product>')}`, 'Download release (auto-claims free products)'),
    line(`${cmd('claim')} ${muted('<product>')}`, 'Add a free product to your buyer library'),
    line(cmd('browse'), 'Browse published products on Devstand'),
    line(`${cmd('search')} ${muted('<query>')}`, 'Search products across the Devstand marketplace'),
    line(cmd('config'), 'Show CLI endpoint and credential configuration'),
    line(cmd('update'), 'Install the latest published devstand-cli release'),
    line(cmd('shell'), 'Open the interactive command shell'),
    line(cmd('help'), 'Show this help'),
    line(cmd('version'), 'Show the CLI version'),
    '',
    muted('  <product> accepts a numeric ID, exact slug, or unique partial slug/title.'),
    '',
    section('Browse Options'),
    line(flag('--type <slug>'), 'Filter listings by product type (plugin, mod, ...)', 26),
    line(flag('--sort <mode>'), 'newest | rating | price-asc | price-desc | name', 26),
    line(flag('--free / --paid'), 'Filter by free or paid products', 26),
    line(flag('--page <n> --limit <n>'), 'Paginate marketplace listings', 26),
    '',
    section('Download Options'),
    line(flag('--release <id|version>'), 'Download a specific release', 26),
    line(flag('--output, -o <path>'), 'Output file or directory', 26),
    line(flag('--force, -f'), 'Overwrite an existing file', 26),
    '',
    section('Login Options'),
    line(flag('--client-id <id>'), 'OAuth client ID override (or DEVSTAND_CLIENT_ID)', 26),
    line(flag('--api-url <url>'), `API base URL ${muted('(default: www.devstand.com/v1)')}`, 26),
    line(flag('--auth-url <url>'), `Authorize URL ${muted('(default: devstand.com/oauth/authorize)')}`, 26),
    line(flag('--no-open'), 'Print the sign-in URL instead of opening a browser', 26),
    '',
    section('Global Options'),
    line(flag('--json'), 'Print machine-readable JSON output', 26),
    line(flag('--help, -h'), 'Show help', 26),
    line(flag('--version'), 'Show version', 26),
    '',
    divider,
    muted('  Local API example:'),
    `  ${s.hex(PALETTE.flame)('devstand login')} ${muted('--api-url http://localhost:4000/v1 --auth-url http://localhost:3000/oauth/authorize --client-id <id>')}`,
    '',
  ].join('\n');
}

function flameSpinnerDefinition() {
  const frames = supportsUnicode()
    ? ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
    : ['-', '\\', '|', '/'];
  const colored = supportsColor(process.stderr)
    ? frames.map((frame, index) => {
        const [r, g, b] = gradientHexAt(index / Math.max(1, frames.length - 1));
        return ansis.rgb(r, g, b).bold(frame);
      })
    : frames;
  return {
    interval: 80,
    frames: colored,
  };
}

export function createSpinner(text: string, options: { silent?: boolean } = {}): { stop: () => void } {
  if (options.silent || !isRichOutput(process.stderr)) {
    return { stop: () => undefined };
  }
  const s = createStyler({ isTTY: process.stderr.isTTY === true });
  const spin = ora({
    text: s.hex(PALETTE.muted)(text),
    spinner: flameSpinnerDefinition(),
    color: false,
    stream: process.stderr,
    discardStdin: false,
  }).start();
  return {
    stop: () => {
      spin.stop();
    },
  };
}

export async function withSpinner<T>(
  text: string,
  task: () => Promise<T>,
  options: {
    silent?: boolean;
    successText?: string | ((result: T) => string);
    failText?: string;
    clearOnSuccess?: boolean;
  } = {},
): Promise<T> {
  if (options.silent || !isRichOutput(process.stderr)) {
    return task();
  }

  const s = createStyler({ isTTY: true });
  const sym = symbols();
  const spin = ora({
    text: s.hex(PALETTE.muted)(text),
    spinner: flameSpinnerDefinition(),
    color: false,
    stream: process.stderr,
    discardStdin: false,
  }).start();

  try {
    const result = await task();
    if (options.clearOnSuccess) {
      spin.stop();
    } else if (options.successText !== undefined) {
      const resolved = typeof options.successText === 'function' ? options.successText(result) : options.successText;
      spin.stopAndPersist({
        symbol: s.hex(PALETTE.success)(sym.success),
        text: resolved,
      });
    } else {
      spin.stop();
    }
    return result;
  } catch (error) {
    if (options.failText) {
      spin.stopAndPersist({
        symbol: s.hex(PALETTE.ember)(sym.error),
        text: options.failText,
      });
    } else {
      spin.stop();
    }
    throw error;
  }
}

export function renderGradientBar(completeChars: number, barSize: number): string {
  const safeSize = Math.max(1, barSize);
  const clamped = Math.max(0, Math.min(safeSize, completeChars));
  const sym = symbols();
  const isColor = supportsColor(process.stderr);

  if (!isColor) {
    return sym.barFill.repeat(clamped) + sym.barEmpty.repeat(safeSize - clamped);
  }

  let filled = '';
  for (let i = 0; i < clamped; i += 1) {
    const [r, g, b] = gradientHexAt(safeSize === 1 ? 0.5 : i / (safeSize - 1));
    filled += ansis.rgb(r, g, b)(sym.barFill);
  }
  const empty = ansis.hex(PALETTE.border)(sym.barEmpty.repeat(safeSize - clamped));
  return filled + empty;
}

export type DownloadReporter = {
  onProgress: (progress: { downloadedBytes: number; totalBytes: number | null; filename: string; elapsedMs: number }) => void;
  stop: () => void;
};

export function createDownloadReporter(options: { label?: string; silent?: boolean } = {}): DownloadReporter {
  if (options.silent || !isRichOutput(process.stderr)) {
    return {
      onProgress: () => undefined,
      stop: () => undefined,
    };
  }

  const s = createStyler({ isTTY: process.stderr.isTTY === true });
  const cols = process.stderr.columns ?? 80;
  const barSize = Math.max(14, Math.min(34, cols - 48));
  let bar: cliProgress.SingleBar | null = null;
  let fallbackSpinner: ReturnType<typeof ora> | null = null;
  let activeLabel = options.label ?? 'Downloading';
  let initialized = false;
  let maxTotal = 0;

  const ensureBar = (totalBytes: number, filename: string) => {
    activeLabel = options.label ?? filename;
    maxTotal = totalBytes;
    bar = new cliProgress.SingleBar({
      stream: process.stderr,
      hideCursor: true,
      clearOnComplete: true,
      stopOnComplete: false,
      barsize: barSize,
      fps: 15,
      gracefulExit: true,
      format: (opts, params, payload: { transferred?: string; totalLabel?: string; speed?: string; name?: string }) => {
        const size = opts.barsize ?? barSize;
        const completeLength = Math.round(params.progress * size);
        const renderedBar = renderGradientBar(completeLength, size);
        const pct = `${Math.round(params.progress * 100)}%`.padStart(4);
        const name = payload.name ? s.bold(payload.name) : s.bold('Downloading');
        const counts = `${payload.transferred ?? '0 B'} / ${payload.totalLabel ?? '?'}`;
        const speed = payload.speed ? s.hex(PALETTE.muted)(payload.speed) : '';
        const eta =
          params.eta > 0 && Number.isFinite(params.eta)
            ? s.hex(PALETTE.muted)(`ETA ${formatDuration(params.eta * 1000)}`)
            : '';
        return `  ${name}  ${renderedBar}  ${s.hex(PALETTE.amber).bold(pct)}  ${counts}${speed ? `  ${speed}` : ''}${eta ? `  ${eta}` : ''}`;
      },
    });
    bar.start(totalBytes, 0, {
      name: activeLabel,
      transferred: '0 B',
      totalLabel: formatBytes(totalBytes),
      speed: '',
    });
  };

  const ensureSpinner = (filename: string) => {
    activeLabel = options.label ?? filename;
    fallbackSpinner = ora({
      text: s.hex(PALETTE.muted)(`Downloading ${activeLabel}...`),
      spinner: flameSpinnerDefinition(),
      color: false,
      stream: process.stderr,
      discardStdin: false,
    }).start();
  };

  return {
    onProgress({ downloadedBytes, totalBytes, filename, elapsedMs }) {
      const speedBps = elapsedMs > 0 ? (downloadedBytes / elapsedMs) * 1000 : 0;
      if (!initialized) {
        initialized = true;
        if (totalBytes && totalBytes > 0) {
          ensureBar(totalBytes, filename);
        } else {
          ensureSpinner(filename);
        }
      }

      if (bar) {
        const effectiveTotal = Math.max(maxTotal, totalBytes ?? 0, downloadedBytes);
        if (effectiveTotal !== maxTotal) {
          maxTotal = effectiveTotal;
          bar.setTotal(effectiveTotal);
        }
        bar.update(downloadedBytes, {
          name: activeLabel,
          transferred: formatBytes(downloadedBytes),
          totalLabel: formatBytes(maxTotal),
          speed: speedBps > 0 ? formatSpeed(speedBps) : '',
        });
      } else if (fallbackSpinner) {
        fallbackSpinner.text = `${s.bold(activeLabel)}  ${s.hex(PALETTE.amber)(formatBytes(downloadedBytes))}  ${s.hex(PALETTE.muted)(formatSpeed(speedBps))}`;
      }
    },
    stop() {
      if (bar) {
        bar.stop();
        bar = null;
      }
      if (fallbackSpinner) {
        fallbackSpinner.stop();
        fallbackSpinner = null;
      }
    },
  };
}
