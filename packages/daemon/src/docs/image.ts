import fs from 'node:fs';
import path from 'node:path';

/** An image read for a document or slide: its bytes, type and size in pixels. */
export interface LoadedImage {
  data: Buffer;
  mime: string;
  ext: 'png' | 'jpeg' | 'gif';
  w: number;
  h: number;
}

const TYPES: Record<string, LoadedImage['ext']> = { '.png': 'png', '.jpg': 'jpeg', '.jpeg': 'jpeg', '.gif': 'gif' };

/** Width and height of a PNG, JPEG or GIF, read from its header, to place it without stretching. */
export function imageSize(buf: Buffer): { w: number; h: number } | null {
  if (buf.length > 24 && buf.readUInt32BE(0) === 0x89504e47) return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
  if (buf.length > 10 && buf.toString('ascii', 0, 3) === 'GIF') return { w: buf.readUInt16LE(6), h: buf.readUInt16LE(8) };
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) return null;
      const marker = buf[i + 1]!;
      const len = buf.readUInt16BE(i + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return { w: buf.readUInt16BE(i + 7), h: buf.readUInt16BE(i + 5) };
      i += 2 + len;
    }
  }
  return null;
}

/** Read an image file (already checked to be one Clara may read). Null when it isn't a PNG, JPEG or GIF it can size. */
export function loadImage(file: string): LoadedImage | null {
  const ext = TYPES[path.extname(file).toLowerCase()];
  if (!ext) return null;
  const data = fs.readFileSync(file);
  const size = imageSize(data);
  if (!size || size.w <= 0 || size.h <= 0) return null;
  return { data, mime: `image/${ext}`, ext, ...size };
}
