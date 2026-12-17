// tar-gzip.mjs —— 不落盘解包地读取 .tar.gz / .tgz 归档成员（PAX 与 GNU longname 都认，逐头校验 checksum）。
// 供对应源码核验（verify-corresponding-sources）与 Liberation 字体证据（liberation-fonts）共用；判据原样来自前者。
import fs from 'node:fs';
import { gunzipSync } from 'node:zlib';

const requireThat = (condition, message) => { if (!condition) throw new Error(message); };

/** 读取归档里的普通文件：Map<完整路径, Buffer>。目录 / 硬链接 / 符号链接条目跳过；重复条目、非法尺寸、
 *  错误的头部 checksum、以 / 开头或含 .. 的路径一律抛错。 */
export function readTarGzip(filename) {
  const bytes = gunzipSync(fs.readFileSync(filename), { maxOutputLength: 512 * 1024 * 1024 });
  const files = new Map();
  let nextName;
  const field = (at, length) => bytes.subarray(at, at + length).toString('utf8').split('\0')[0];
  for (let at = 0; at + 512 <= bytes.length;) {
    const name = field(at, 100);
    if (!name) break;
    const size = Number.parseInt(field(at + 124, 12).trim(), 8) || 0;
    requireThat(Number.isSafeInteger(size) && size >= 0 && at + 512 + size <= bytes.length, `Invalid tar size in ${filename}`);
    const storedChecksum = Number.parseInt(field(at + 148, 8).trim(), 8);
    let checksum = 0;
    for (let i = 0; i < 512; i++) checksum += i >= 148 && i < 156 ? 32 : bytes[at + i];
    requireThat(checksum === storedChecksum, `Invalid tar header checksum in ${filename}`);
    const type = String.fromCharCode(bytes[at + 156]);
    const contents = bytes.subarray(at + 512, at + 512 + size);
    const prefix = field(at + 345, 155);
    if (type === 'L') {
      nextName = contents.toString('utf8').replace(/\0.*$/s, '');
    } else if (type === 'x' || type === 'g') {
      // PAX records are byte-counted; do not split on spaces inside the value.
      for (let pos = 0; pos < contents.length;) {
        const space = contents.indexOf(32, pos);
        requireThat(space > pos, `Invalid PAX record in ${filename}`);
        const length = Number(contents.subarray(pos, space).toString());
        requireThat(length > space - pos && pos + length <= contents.length, `Invalid PAX length in ${filename}`);
        const record = contents.subarray(space + 1, pos + length - 1).toString('utf8');
        if (record.startsWith('path=')) nextName = record.slice(5);
        pos += length;
      }
    } else {
      const fullName = nextName ?? (prefix ? `${prefix}/${name}` : name);
      nextName = undefined;
      requireThat(!fullName.startsWith('/') && !fullName.split('/').includes('..'), `Unsafe archive path ${fullName}`);
      if (type === '0' || type === '\0') {
        requireThat(!files.has(fullName), `Duplicate tar entry ${fullName}`);
        files.set(fullName, contents);
      }
    }
    at += 512 + Math.ceil(size / 512) * 512;
  }
  requireThat(files.size > 0, `No regular files in ${filename}`);
  return files;
}
