import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { parsePaperAccount, type PaperAccountState } from './paper-trading.ts';

/** Local account file. Override with TREND_PAPER_ACCOUNT in tests. */
export function defaultPaperAccountPath() {
  if (process.env.TREND_PAPER_ACCOUNT) return process.env.TREND_PAPER_ACCOUNT;
  const base = process.platform === 'win32'
    ? (process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'))
    : process.platform === 'darwin'
      ? join(homedir(), 'Library', 'Application Support')
      : (process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'));
  return join(base, 'TrendWorkbench', 'paper-account.json');
}

export async function savePaperAccount(path: string, state: PaperAccountState) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify(state));
  await rename(temporary, path);
}

/** Missing file returns null. Unreadable or invalid JSON is moved aside and returns null. */
export async function readPaperAccount(path: string): Promise<PaperAccountState | null> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const parsed = parsePaperAccount(text);
  if (parsed) return parsed;
  await rename(path, `${path}.corrupt-${Date.now()}`).catch(() => undefined);
  return null;
}
