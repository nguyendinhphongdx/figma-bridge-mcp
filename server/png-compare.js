// Minimal PNG decoder + image comparison, so snapshots can be compared without
// adding a dependency to the npm package. It reads what Figma exports: 8-bit,
// non-interlaced greyscale / RGB / RGBA (with or without alpha). Anything else
// is refused with a clear message rather than decoded wrongly.
import zlib from "node:zlib";

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CHANNELS = { 0: 1, 2: 3, 4: 2, 6: 4 };

/** @returns {{ width: number, height: number, data: Uint8Array }} RGBA, 4 bytes per pixel. */
export function decodePng(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 33 || !buf.subarray(0, 8).equals(SIGNATURE)) {
    throw new Error("not a PNG file");
  }
  let pos = 8, width = 0, height = 0, depth = 0, colorType = -1, interlace = 0;
  const idat = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString("latin1", pos + 4, pos + 8);
    const body = buf.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") {
      width = body.readUInt32BE(0); height = body.readUInt32BE(4);
      depth = body[8]; colorType = body[9]; interlace = body[12];
    } else if (type === "IDAT") idat.push(body);
    else if (type === "IEND") break;
    pos += 12 + len;
  }
  if (!width || !height) throw new Error("PNG has no IHDR");
  if (depth !== 8 || !(colorType in CHANNELS) || interlace !== 0) {
    throw new Error("unsupported PNG (need 8-bit, non-interlaced greyscale/RGB/RGBA; got depth " + depth + ", colour type " + colorType + ", interlace " + interlace + ")");
  }
  const ch = CHANNELS[colorType];
  const stride = width * ch;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  if (raw.length < (stride + 1) * height) throw new Error("PNG pixel data is truncated");

  const px = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1, dst = y * stride;
    for (let i = 0; i < stride; i++) {
      const a = i >= ch ? px[dst + i - ch] : 0;
      const b = y > 0 ? px[dst - stride + i] : 0;
      const c = i >= ch && y > 0 ? px[dst - stride + i - ch] : 0;
      let v = raw[src + i];
      if (f === 1) v += a;
      else if (f === 2) v += b;
      else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) {
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      } else if (f !== 0) throw new Error("PNG has an invalid filter type " + f);
      px[dst + i] = v & 255;
    }
  }

  const data = new Uint8Array(width * height * 4);
  for (let i = 0, n = width * height; i < n; i++) {
    const s = i * ch, d = i * 4;
    if (ch === 4) { data[d] = px[s]; data[d + 1] = px[s + 1]; data[d + 2] = px[s + 2]; data[d + 3] = px[s + 3]; }
    else if (ch === 3) { data[d] = px[s]; data[d + 1] = px[s + 1]; data[d + 2] = px[s + 2]; data[d + 3] = 255; }
    else if (ch === 2) { data[d] = data[d + 1] = data[d + 2] = px[s]; data[d + 3] = px[s + 1]; }
    else { data[d] = data[d + 1] = data[d + 2] = px[s]; data[d + 3] = 255; }
  }
  return { width, height, data };
}

/** Encode RGBA to PNG (used by tests and by cropping tools that want to write a cell back out). */
export function encodePng(width, height, data) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    Buffer.from(data.buffer, data.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }
  const chunk = (type, body) => {
    const out = Buffer.alloc(12 + body.length);
    out.writeUInt32BE(body.length, 0);
    out.write(type, 4, "latin1");
    body.copy(out, 8);
    out.writeInt32BE(crc32(Buffer.concat([Buffer.from(type, "latin1"), body])), 8 + body.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([SIGNATURE, chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

let CRC_TABLE = null;
function crc32(buf) {
  if (!CRC_TABLE) {
    CRC_TABLE = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[n] = c;
    }
  }
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 255] ^ (c >>> 8);
  return (c ^ -1) | 0;
}

/** Cut a rectangle out of a decoded image. Out-of-range parts are clamped. */
export function crop(img, x, y, w, h) {
  const x0 = Math.max(0, Math.round(x)), y0 = Math.max(0, Math.round(y));
  const x1 = Math.min(img.width, Math.round(x + w)), y1 = Math.min(img.height, Math.round(y + h));
  const cw = Math.max(0, x1 - x0), ch = Math.max(0, y1 - y0);
  const data = new Uint8Array(cw * ch * 4);
  for (let row = 0; row < ch; row++) {
    const s = ((y0 + row) * img.width + x0) * 4;
    data.set(img.data.subarray(s, s + cw * 4), row * cw * 4);
  }
  return { width: cw, height: ch, data };
}

/**
 * Compare two decoded images.
 * `channelTolerance` absorbs anti-aliasing noise: a pixel only counts as different
 * when some channel differs by more than it (0-255). `diffRatio` is the share of
 * differing pixels. Different sizes are reported, not compared.
 */
export function compareImages(a, b, { channelTolerance = 8 } = {}) {
  if (a.width !== b.width || a.height !== b.height) {
    return { sameSize: false, a: [a.width, a.height], b: [b.width, b.height], diffRatio: 1, diffPixels: null, total: null };
  }
  const total = a.width * a.height;
  let diff = 0;
  for (let i = 0; i < total; i++) {
    const p = i * 4;
    // Fully transparent pixels are equal whatever their (invisible) colour is.
    if (a.data[p + 3] === 0 && b.data[p + 3] === 0) continue;
    if (Math.abs(a.data[p] - b.data[p]) > channelTolerance ||
        Math.abs(a.data[p + 1] - b.data[p + 1]) > channelTolerance ||
        Math.abs(a.data[p + 2] - b.data[p + 2]) > channelTolerance ||
        Math.abs(a.data[p + 3] - b.data[p + 3]) > channelTolerance) diff++;
  }
  return { sameSize: true, diffPixels: diff, total, diffRatio: total ? diff / total : 0 };
}
