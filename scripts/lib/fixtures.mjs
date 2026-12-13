/**
 * Fixtures for the live scripts (probe-live.mjs, battery-live.mjs): a minimal
 * RGBA PNG encoder and the scene / overlay / mask images both scripts edit,
 * so neither needs fixture files on disk. Not shipped.
 */

import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { deflateSync } from 'node:zlib';

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
/** Encode a width x height RGBA image whose pixel colour is pixel(x, y) → [r,g,b,a] */
export function png(width, height, pixel) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 6, 0, 0, 0], 8); // 8-bit RGBA
  const raw = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y++) {
    const row = y * (1 + width * 4);
    for (let x = 0; x < width; x++) raw.set(pixel(x, y), row + 1 + x * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

export const SIDE = 1024;

/**
 * Write the shared fixtures into dir: a blue square on grey, an overlay that
 * circles it in red (markup), and a mask that clears the same region.
 *
 * @returns Paths of the three files and a data URL of a plain grey scene
 */
export function writeFixtures(dir) {
  const sceneFile = path.join(dir, 'scene.png');
  const overlayFile = path.join(dir, 'overlay.png');
  const maskFile = path.join(dir, 'mask.png');
  writeFileSync(
    sceneFile,
    png(SIDE, SIDE, (x, y) => (x > 384 && x < 640 && y > 384 && y < 640 ? [40, 80, 200, 255] : [200, 200, 200, 255]))
  );
  const ring = (x, y) => Math.abs(Math.hypot(x - 512, y - 512) - 200) < 8;
  writeFileSync(
    overlayFile,
    png(SIDE, SIDE, (x, y) => (ring(x, y) ? [255, 0, 0, 255] : [0, 0, 0, 0]))
  );
  writeFileSync(
    maskFile,
    png(SIDE, SIDE, (x, y) => (Math.hypot(x - 512, y - 512) < 200 ? [0, 0, 0, 0] : [0, 0, 0, 255]))
  );
  const sceneDataUrl = `data:image/png;base64,${png(SIDE, SIDE, () => [200, 200, 200, 255]).toString('base64')}`;
  return { sceneFile, overlayFile, maskFile, sceneDataUrl };
}
