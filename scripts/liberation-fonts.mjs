// liberation-fonts.mjs —— 随包 Liberation Sans（SIL OFL 1.1，官方 2.1.5 发布）的唯一字节来源。
// 证据目录只保留官方发布压缩包 liberation-fonts-ttf-2.1.5.tar.gz 与 OFL 许可原文；四个 Sans TTF 不再解包落盘，
// 同步脚本与各门禁一律从压缩包成员读取并逐字节核对 public 副本（archive-member ↔ public-copy）。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { readTarGzip } from './tar-gzip.mjs';

/** pdf.js 按这些文件名加载 Helvetica/Arial 替身字体；只换字节不改名。 */
export const LIBERATION_SANS_FILES = ['LiberationSans-Regular.ttf', 'LiberationSans-Bold.ttf', 'LiberationSans-Italic.ttf', 'LiberationSans-BoldItalic.ttf'];
/** 官方 liberation-fonts 2.1.5 发布归档（来源、散列与许可见 compliance/third-party-sources/LIBERATION-SOURCE.txt） */
export const LIBERATION_SANS_ARCHIVE = 'compliance/third-party-sources/liberation-fonts-ttf-2.1.5.tar.gz';
export const LIBERATION_SANS_ARCHIVE_SHA256 = '7191c669bf38899f73a2094ed00f7b800553364f90e2637010a69c0e268f25d0';
const MEMBER_PREFIX = 'liberation-fonts-ttf-2.1.5/';

/** 从保留的官方发布压缩包读取四个 Sans TTF（Map<文件名, Buffer>）；先核对整包 SHA-256，成员缺失即失败。 */
export function readLiberationSans(root) {
  const archivePath = path.join(root, LIBERATION_SANS_ARCHIVE);
  const archiveSHA256 = crypto.createHash('sha256').update(fs.readFileSync(archivePath)).digest('hex');
  if (archiveSHA256 !== LIBERATION_SANS_ARCHIVE_SHA256) throw new Error('Incorrect Liberation 2.1.5 release archive');
  const members = readTarGzip(archivePath);
  const fonts = new Map();
  for (const name of LIBERATION_SANS_FILES) {
    const bytes = members.get(MEMBER_PREFIX + name);
    if (!bytes) throw new Error(`Liberation Sans member missing from the release archive: ${name}`);
    fonts.set(name, bytes);
  }
  return fonts;
}
