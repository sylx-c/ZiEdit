// @vitest-environment jsdom
// 幻灯片媒体 MIME 判定回归：包内媒体按实际字节头判定，jpeg 不再误标为 png。
import { describe, expect, it } from 'vitest';
import { sniffMediaMime } from './view';

const b64 = (bytes: Array<number>) => btoa(String.fromCharCode(...bytes));

describe('sniffMediaMime', () => {
  it('JPEG 字节头得到 image/jpeg', () => {
    expect(sniffMediaMime(b64([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46]))).toBe('image/jpeg');
  });

  it('PNG / GIF / WebP / BMP / EMF 字节头各得对应 MIME', () => {
    const riff = [0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50];
    expect(sniffMediaMime(b64([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe('image/png');
    expect(sniffMediaMime(b64([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]))).toBe('image/gif');
    expect(sniffMediaMime(b64(riff))).toBe('image/webp');
    expect(sniffMediaMime(b64([0x42, 0x4d, 0, 0]))).toBe('image/bmp');
    const emf = new Array<number>(44).fill(0);
    emf[0] = 0x01; emf[40] = 0x20; emf[41] = 0x45; emf[42] = 0x4d; emf[43] = 0x46;
    expect(sniffMediaMime(b64(emf))).toBe('image/emf');
  });

  it('未知字节返回 null（由调用方回退到缺失占位）', () => {
    expect(sniffMediaMime(b64([0x00, 0x01, 0x02, 0x03]))).toBeNull();
    expect(sniffMediaMime('')).toBeNull();
    expect(sniffMediaMime('!!!not-base64!!!')).toBeNull();
  });
});
