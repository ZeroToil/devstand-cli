import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { configDir } from './auth';

export type ColorMode = 'auto' | 'always' | 'never';

export type CliSettings = {
  version: 1;
  defaultDownloadDir: string | null;
  colorMode: ColorMode;
  clearHistory: boolean;
  checkSessionOnStart: boolean;
};

export const DEFAULT_SETTINGS: CliSettings = {
  version: 1,
  defaultDownloadDir: null,
  colorMode: 'auto',
  clearHistory: true,
  checkSessionOnStart: true,
};

export function settingsFilePath(): string {
  return join(configDir(), 'settings.json');
}

function isColorMode(value: unknown): value is ColorMode {
  return value === 'auto' || value === 'always' || value === 'never';
}

export function parseSettings(raw: unknown): CliSettings {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_SETTINGS };
  const record = raw as Record<string, unknown>;
  const defaultDownloadDir =
    typeof record.defaultDownloadDir === 'string' && record.defaultDownloadDir.trim()
      ? record.defaultDownloadDir.trim()
      : null;

  return {
    version: 1,
    defaultDownloadDir,
    colorMode: isColorMode(record.colorMode) ? record.colorMode : DEFAULT_SETTINGS.colorMode,
    clearHistory:
      typeof record.clearHistory === 'boolean' ? record.clearHistory : DEFAULT_SETTINGS.clearHistory,
    checkSessionOnStart:
      typeof record.checkSessionOnStart === 'boolean'
        ? record.checkSessionOnStart
        : DEFAULT_SETTINGS.checkSessionOnStart,
  };
}

export async function loadSettings(): Promise<CliSettings> {
  let text: string;
  try {
    text = await readFile(settingsFilePath(), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { ...DEFAULT_SETTINGS };
    }
    return { ...DEFAULT_SETTINGS };
  }

  try {
    return parseSettings(JSON.parse(text));
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export async function saveSettings(settings: CliSettings): Promise<CliSettings> {
  const normalized = parseSettings(settings);
  const dir = configDir();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = settingsFilePath();
  const temporary = `${file}.tmp-${process.pid}-${randomBytes(8).toString('hex')}`;
  await writeFile(temporary, `${JSON.stringify(normalized, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, file);
  await chmod(file, 0o600).catch(() => undefined);
  return normalized;
}

export async function updateSettings(patch: Partial<Omit<CliSettings, 'version'>>): Promise<CliSettings> {
  const current = await loadSettings();
  return saveSettings({
    ...current,
    ...patch,
    version: 1,
  });
}

export async function resetSettings(): Promise<CliSettings> {
  await rm(settingsFilePath(), { force: true }).catch(() => undefined);
  return { ...DEFAULT_SETTINGS };
}
