import { describe, expect, it } from 'vitest';
import { parseError } from './errors';

describe('IPC 错误边界', () => {
  it.each([
    'EXISTS',
    'NOT_FOUND',
    'TOO_LARGE',
    'INDEXING',
    'EXTERNAL_CHANGED: file changed',
    'UNMAPPABLE:GBK',
    'PROTECTION_CONSENT_REQUIRED',
    'PREVIEW_EXPIRED',
    'REVERT_CONFLICT_REVIEW_REQUIRED: disk modified',
    'S3_FORBIDDEN_PRIVATE_IP: 127.0.0.1',
    'KEYCHAIN_LOCKED',
    'INVALID_FILENAME_PREFIX: ../escape',
    'SYMLINK_TARGET_REJECTED: link.txt',
  ])('兼容行首协议码 %s', value => {
    const expectedCode = value.split(':')[0];
    expect(parseError(value)).toMatchObject({ code: expectedCode, message: value, diagnostic: value });
  });

  it('解析方括号行首结构化错误码与详情', () => {
    expect(parseError('[PROTECTION_CONSENT_REQUIRED] backup disabled')).toMatchObject({
      code: 'PROTECTION_CONSENT_REQUIRED',
      detail: 'backup disabled',
    });
    expect(parseError('[E6001] invalid bucket')).toMatchObject({
      code: 'E6001',
      detail: 'invalid bucket',
    });
  });

  it('路径或正文包含 INDEXING/EXISTS/NOT_FOUND/TOO_LARGE 时不误判错误码', () => {
    expect(parseError('Cannot read C:/EXISTS.txt').code).toBe('UNKNOWN');
    expect(parseError('Permission denied: D:\\INDEXING\\denied.log').code).toBe('UNKNOWN');
    expect(parseError('Read failed: /tmp/NOT_FOUND/TOO_LARGE.csv').code).toBe('UNKNOWN');
    expect(parseError('EXISTS_OTHER').code).toBe('UNKNOWN');
  });

  it('保留未知错误、Error 与结构化信息', () => {
    const error = new Error('磁盘已满');
    expect(parseError(error)).toEqual({ code: 'UNKNOWN', message: '磁盘已满', diagnostic: error });
    expect(parseError({ code: 'DENIED', message: '拒绝访问', detail: 'acl', path: 'D:/a.txt' })).toMatchObject({
      code: 'DENIED',
      message: '拒绝访问',
      detail: 'acl',
      path: 'D:/a.txt',
    });
    expect(parseError({ detail: 'bad' }).message).toBe('{"detail":"bad"}');
    expect(parseError(null).message).toBe('null');
    expect(parseError('E6001:bucket')).toMatchObject({ code: 'E6001', detail: 'bucket' });
  });
});
