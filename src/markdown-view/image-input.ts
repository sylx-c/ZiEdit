/** 扩展名 → MIME（右键本地图片引用上传：磁盘读字节无 File.type，按扩展名定 MIME）。
 *  与 MIME_EXT 同一份名单：BMP 不在名单内，按路径上传时即被拒绝。 */
const EXT_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
};

/** 路径扩展名 → MIME；不支持的非图片扩展返回 null（触发③上传前拒绝） */
export function mimeOfPath(p: string): string | null {
  const base = p.split(/[\\/]/).pop() ?? '';
  const m = /\.([a-z0-9]+)$/i.exec(base);
  return m ? EXT_MIME[m[1].toLowerCase()] ?? null : null;
}

// ── 触发动作判决（单一函数 imageIngestPlan，三形态共用） ──

export type IngestPlan = 'upload' | 'local' | 'ask' | 'none';

/**
 * 触发①②（贴图/拖入）智能判决：未启用图床直接本地保存，启用后默认上传。
 * 显式 'upload'/'local' 直连；旧 'ask' 值保留兼容，行为并入智能，不再产生询问。
 * 触发③（右键改写）是显式上传意图，不经本判决。
 */
export function imageIngestPlan(opts: { enabled: boolean; pasteAction?: 'auto' | 'ask' | 'upload' | 'local' }): IngestPlan {
  if (!opts.enabled) return 'local';
  return opts.pasteAction === 'local' ? 'local' : 'upload';
}

// ── 粘贴/拖入源读取（触发①②） ──

/** 剪贴板 DataTransfer 里的首张图片（image/* 非 文件路径文本）；无则 null */
export function clipboardImageOf(dt: DataTransfer): File | null {
  for (const item of Array.from(dt.items)) {
    if (item.kind === 'file' && item.type.startsWith('image/')) {
      const f = item.getAsFile();
      if (f) return f;
    }
  }
  return null;
}

/** DataTransfer 全为图片文件判定（拖入拦截口径：全图才拦，混合拖放走原打开逻辑） */
export function allItemsImages(dt: DataTransfer): boolean {
  const files = Array.from(dt.files);
  return files.length > 0 && files.every(f => f.type.startsWith('image/'));
}
