export interface SaveLocationInput {
  mode: 'current' | 'custom' | 'fixed' | 'system';
  customDir: string | null;
  activePath: string | null;
  treeRoot: string | null;
  docsDir: string | null;
  homeDir: string | null;
}

export type SaveDirSource = 'system' | 'custom' | 'active' | 'tree' | 'docs' | 'home';

export interface ResolvedSaveDir {
  dir: string | null;
  source: SaveDirSource;
  fallbackFrom?: 'custom';
  reason?: string;
}

export interface DirProbe {
  isUsableDir(path: string): Promise<boolean>;
}

function parentDir(path: string): string | null {
  const cut = path.replace(/[\\/][^\\/]+$/, '');
  if (!cut || cut === path) return null;
  return /:$/.test(cut) ? cut + '\\' : cut;
}

async function usable(probe: DirProbe, path: string | null): Promise<boolean> {
  if (!path) return false;
  try {
    return await probe.isUsableDir(path);
  } catch {
    return false;
  }
}

/** 新建文档默认保存目录。探测失败按目录不可用继续，不抛错。 */
export async function resolveNewDocSaveDir(input: SaveLocationInput, probe: DirProbe): Promise<ResolvedSaveDir> {
  if (input.mode === 'system') return { dir: null, source: 'system' };
  let fallbackFrom: 'custom' | undefined;
  let reason: string | undefined;
  if (input.mode === 'custom' || input.mode === 'fixed') {
    if (await usable(probe, input.customDir)) return { dir: input.customDir, source: 'custom' };
    fallbackFrom = 'custom';
    reason = input.customDir ? 'custom-unavailable' : 'custom-missing';
  }
  const active = input.activePath && !input.activePath.includes('://') ? parentDir(input.activePath) : null;
  if (await usable(probe, active)) return { dir: active, source: 'active', fallbackFrom, reason };
  if (await usable(probe, input.treeRoot)) return { dir: input.treeRoot, source: 'tree', fallbackFrom, reason };
  if (await usable(probe, input.docsDir)) return { dir: input.docsDir, source: 'docs', fallbackFrom, reason };
  if (await usable(probe, input.homeDir)) return { dir: input.homeDir, source: 'home', fallbackFrom, reason };
  return { dir: null, source: 'home', fallbackFrom, reason: reason ?? 'probe-failed' };
}
