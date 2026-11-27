// png-squeeze-01-run-20261127: squeeze 1280x720 RGBA screenshots into the smallest lossless PNG.
//
// Method (rev3): decode the stored PNG, then screen the lossless forms the contest's own scale
// compressor screens (generator/subject/scale.mjs): a palette form (<=256 colours, by count and by
// luminance) and a channels form (grey / grey+alpha / RGB / RGBA, with a tRNS key when the image
// has one fully transparent value), each with fixed filters, the minimum-sum heuristic, the
// fewest-distinct-pairs heuristic, and per-row brute force (each filter weighed by zlib at level 4
// after the 32 KiB written before it). The screen is weighed by zlib at level 6; the winner is
// re-compressed by the optimal-parse deflate (or zlib level 9 when smaller) for the file. Pure Node built-ins, deterministic:
// no clock, no randomness, no environment reads beyond /input and /output.
//
// Usage: node main.ts  (reads /input/<id>/image.png, writes /output/<id>/image.png;
//   MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR override the directories, as the kit's starter does.)

import { inflateSync, deflateSync, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// --------------------------------------------------------------------------- PNG codec

const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

function pngOf(chunks) {
  const parts = [Uint8Array.from(SIGNATURE)];
  let total = 8;
  const built = chunks.map(([t, d]) => {
    const c = chunk(t, d);
    total += c.length;
    return c;
  });
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of [parts[0], ...built]) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const dv = new DataView(d.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  d[8] = 8; // bit depth
  d[9] = colourType;
  d[10] = 0; // compression
  d[11] = 0; // filter
  d[12] = 0; // interlace
  return d;
}

function paeth(left, above, upLeft) {
  const p = left + above - upLeft;
  const pa = Math.abs(p - left);
  const pb = Math.abs(p - above);
  const pc = Math.abs(p - upLeft);
  if (pa <= pb && pa <= pc) return left;
  if (pb <= pc) return above;
  return upLeft;
}

function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  switch (type) {
    case 0:
      out.set(cur);
      return;
    case 1:
      for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
      return;
    case 2:
      if (prev === null) {
        out.set(cur);
        return;
      }
      for (let i = 0; i < n; i++) out[i] = cur[i] - prev[i];
      return;
    case 3:
      for (let i = 0; i < n; i++) {
        const left = i >= bpp ? cur[i - bpp] : 0;
        const up = prev === null ? 0 : prev[i];
        out[i] = cur[i] - ((left + up) >> 1);
      }
      return;
    case 4:
      for (let i = 0; i < n; i++) {
        const left = i >= bpp ? cur[i - bpp] : 0;
        const up = prev === null ? 0 : prev[i];
        const upLeft = prev === null || i < bpp ? 0 : prev[i - bpp];
        out[i] = cur[i] - paeth(left, up, upLeft);
      }
      return;
  }
}

function unfilterRow(type, row, prev, bpp, out) {
  const n = row.length;
  switch (type) {
    case 0:
      out.set(row);
      return;
    case 1:
      for (let i = 0; i < n; i++) out[i] = row[i] + (i >= bpp ? out[i - bpp] : 0);
      return;
    case 2:
      for (let i = 0; i < n; i++) out[i] = row[i] + (prev === null ? 0 : prev[i]);
      return;
    case 3:
      for (let i = 0; i < n; i++) {
        const left = i >= bpp ? out[i - bpp] : 0;
        const up = prev === null ? 0 : prev[i];
        out[i] = row[i] + ((left + up) >> 1);
      }
      return;
    case 4:
      for (let i = 0; i < n; i++) {
        const left = i >= bpp ? out[i - bpp] : 0;
        const up = prev === null ? 0 : prev[i];
        const upLeft = prev === null || i < bpp ? 0 : prev[i - bpp];
        out[i] = row[i] + paeth(left, up, upLeft);
      }
      return;
  }
  throw new Error('unknown filter ' + type);
}

function decodePng(bytes) {
  for (let i = 0; i < 8; i++) if (bytes[i] !== SIGNATURE[i]) throw new Error('bad PNG signature');
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = 6;
  let bitDepth = 8;
  let interlace = 0;
  let plte = null;
  let trns = null;
  const idat = [];
  while (at + 8 <= bytes.length) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset + at, 8);
    const len = dv.getUint32(0);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      const d = new DataView(data.buffer, data.byteOffset, data.length);
      width = d.getUint32(0);
      height = d.getUint32(4);
      bitDepth = data[8];
      colourType = data[9];
      interlace = data[12];
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    at += 12 + len;
  }
  if (bitDepth !== 8 || interlace !== 0) throw new Error('unsupported PNG (bit depth / interlace)');
  const ch = CHANNELS[colourType];
  if (ch === undefined) throw new Error('unsupported colour type ' + colourType);
  const total = idat.reduce((a, b) => a + b.length, 0);
  const z = new Uint8Array(total);
  let p = 0;
  for (const part of idat) {
    z.set(part, p);
    p += part.length;
  }
  const raw = inflateSync(z);
  const stride = width * ch;
  const samples = new Uint8Array(height * stride);
  let prev = null;
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    const type = raw[rowStart];
    const out = samples.subarray(y * stride, (y + 1) * stride);
    unfilterRow(type, raw.subarray(rowStart + 1, rowStart + 1 + stride), prev, ch, out);
    prev = out;
  }
  // Expand to RGBA.
  const rgba = new Uint8Array(width * height * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    for (let i = 0, s = 0, d = 0; i < width * height; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = 255;
    }
  } else if (colourType === 0) {
    for (let i = 0, d = 0; i < width * height; i++, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[i];
      rgba[d + 3] = 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < width * height; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else if (colourType === 3) {
    if (plte === null) throw new Error('palette PNG without PLTE');
    for (let i = 0, d = 0; i < width * height; i++, d += 4) {
      const idx = samples[i] * 3;
      rgba[d] = plte[idx];
      rgba[d + 1] = plte[idx + 1];
      rgba[d + 2] = plte[idx + 2];
      rgba[d + 3] = trns && idx / 3 < trns.length ? trns[idx / 3] : 255;
    }
  }
  return { width, height, rgba };
}

// --------------------------------------------------------------------------- image analysis

function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}

function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many
    ? null
    : [...counts.keys()].map((c) => {
        const b = new Uint8Array(Uint32Array.of(c).buffer);
        return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
      });
  return { opaque, grey, colours };
}

function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// Greedy nearest-neighbour path through the colours in RGB space (transparent entries
// first, as in paletteOrder): adjacent pixels of similar colour then get nearby indices,
// which the Sub filter and the deflate matcher both compress better than count order.
function greedyOrder(colours) {
  const dist2 = (a, b) => {
    const dr = a.rgba[0] - b.rgba[0];
    const dg = a.rgba[1] - b.rgba[1];
    const db = a.rgba[2] - b.rgba[2];
    return 299 * dr * dr + 587 * dg * dg + 114 * db * db;
  };
  const groups = [[], []];
  for (const c of colours) groups[c.rgba[3] === 255 ? 1 : 0].push(c);
  const out = [];
  for (const group of groups) {
    const rest = [...group].sort((a, b) => b.count - a.count || a.word - b.word);
    if (rest.length === 0) continue;
    out.push(rest.shift()); // most frequent colour of the group first
    while (rest.length > 0) {
      const last = out[out.length - 1];
      let bi = 0;
      let bd = Infinity;
      for (let i = 0; i < rest.length; i++) {
        const d = dist2(last, rest[i]);
        if (d < bd) {
          bd = d;
          bi = i;
        }
      }
      out.push(rest.splice(bi, 1)[0]);
    }
  }
  return out;
}

function paletteOrder(colours, order) {
  if (order === 'greedy') return greedyOrder(colours);
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

// --------------------------------------------------------------------------- filtering

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else
        cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// --------------------------------------------------------------------------- screening

const SCREEN = Object.freeze({ level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY });
const FILTERS = Object.freeze({
  palette: Object.freeze([0]),
  paletteByLuminance: Object.freeze([0, 'minsum', 'brute']),
  channels: Object.freeze([0, 1, 2, 4, 'minsum', 'pairs', 'brute']),
});

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', FILTERS.palette],
      ['luminance', FILTERS.paletteByLuminance],
      ['greedy', FILTERS.paletteByLuminance],
    ]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: FILTERS.channels });
  return forms;
}

const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

function screen(rgba, width, height) {
  let best = null;
  for (const form of formsOf(rgba)) {
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        best = { form, choice, data, bytes };
      }
    }
  }
  return best;
}


// initial lengths only when asked. Exports: deflateDP(data) -> Uint8Array (raw deflate).

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const LEN_BOUND = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];

const LEN_SYM = new Int8Array(259);
for (let l = 3; l <= 258; l++) {
  let s = 28;
  while (s > 0 && LEN_BASE[s] > l) s--;
  LEN_SYM[l] = s;
}
const DIST_SYM = new Int8Array(32769);
for (let d = 1; d <= 32768; d++) {
  let s = 29;
  while (s > 0 && DIST_BASE[s] > d) s--;
  DIST_SYM[d] = s;
}

function codeLengths(freq, maxBits) {
  const n = freq.length;
  const lengths = new Array(n).fill(0);
  const syms = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return lengths;
  if (syms.length === 1) {
    lengths[syms[0]] = 1;
    return lengths;
  }
  const heap = [];
  const push = (item) => {
    heap.push(item);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heap[p][0] < heap[i][0] || (heap[p][0] === heap[i][0] && heap[p][1] <= heap[i][1])) break;
      [heap[p], heap[i]] = [heap[i], heap[p]];
      i = p;
    }
  };
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < heap.length && (heap[l][0] < heap[m][0] || (heap[l][0] === heap[m][0] && heap[l][1] < heap[m][1]))) m = l;
        if (r < heap.length && (heap[r][0] < heap[m][0] || (heap[r][0] === heap[m][0] && heap[r][1] < heap[m][1]))) m = r;
        if (m === i) break;
        [heap[m], heap[i]] = [heap[i], heap[m]];
        i = m;
      }
    }
    return top;
  };
  const left = [];
  const right = [];
  let nodeCount = n;
  for (const s of syms) push([freq[s], s, s]);
  while (heap.length > 1) {
    const a = pop();
    const b = pop();
    const id = nodeCount++;
    left[id] = a[2];
    right[id] = b[2];
    push([a[0] + b[0], Math.min(a[1], b[1]), id]);
  }
  const root = heap[0][2];
  const depth = new Array(nodeCount).fill(0);
  const stack = [root];
  const dstack = [0];
  while (stack.length) {
    const id = stack.pop();
    const d = dstack.pop();
    depth[id] = d;
    if (id >= n) {
      stack.push(left[id]);
      dstack.push(d + 1);
      stack.push(right[id]);
      dstack.push(d + 1);
    }
  }
  const blCount = new Array(maxBits + 1).fill(0);
  for (const s of syms) {
    const d = depth[s];
    if (d > maxBits) blCount[maxBits]++;
    else blCount[d]++;
  }
  let excess = 0;
  for (let l = 1; l <= maxBits; l++) excess += blCount[l] * (1 << (maxBits - l));
  excess -= 1 << maxBits;
  while (excess > 0) {
    let bits = maxBits - 1;
    while (bits > 0 && blCount[bits] === 0) bits--;
    if (bits === 0) break;
    blCount[bits]--;
    blCount[bits + 1] += 2;
    blCount[maxBits]--;
    excess--;
  }
  const order = [...syms].sort((a, b) => freq[b] - freq[a] || a - b);
  let oi = 0;
  for (let len = 1; len <= maxBits; len++) {
    for (let k = 0; k < blCount[len]; k++) lengths[order[oi++]] = len;
  }
  return lengths;
}

function canonicalCodes(lengths) {
  const n = lengths.length;
  const blCount = new Array(16).fill(0);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Array(16).fill(0);
  let code = 0;
  for (let bits = 1; bits <= 15; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Array(n).fill(0);
  for (let i = 0; i < n; i++) {
    const l = lengths[i];
    if (l > 0) codes[i] = nextCode[l]++;
  }
  return codes;
}

const FIXED_LIT_LEN = new Array(288);
for (let i = 0; i < 288; i++) FIXED_LIT_LEN[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
const FIXED_DIST_LEN = new Array(30).fill(5);

class BitWriter {
  constructor() {
    this.bytes = [];
    this.bitBuf = 0;
    this.bitCnt = 0;
  }
  writeBits(value, count) {
    this.bitBuf |= value << this.bitCnt;
    this.bitCnt += count;
    while (this.bitCnt >= 8) {
      this.bytes.push(this.bitBuf & 0xff);
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }
  writeCode(code, len) {
    let rev = 0;
    for (let i = 0; i < len; i++) rev = (rev << 1) | ((code >> i) & 1);
    this.writeBits(rev, len);
  }
  finish() {
    if (this.bitCnt > 0) this.bytes.push(this.bitBuf & 0xff);
    return Uint8Array.from(this.bytes);
  }
}

// Longest match per position (hash chains, each position inserted once).
function findMatches(data, maxChain) {
  const n = data.length;
  const HASH_BITS = 15;
  const HASH_SIZE = 1 << HASH_BITS;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const bestLen = new Uint16Array(n);
  const bestDist = new Uint16Array(n);
  const hashAt = (p) => (((data[p] * 256 + data[p + 1]) * 256 + data[p + 2]) * 2654435761 >>> (32 - HASH_BITS)) & (HASH_SIZE - 1);
  let inserted = -1;
  const ensure = (upto) => {
    while (inserted < upto) {
      inserted++;
      const p = inserted;
      if (p + 2 >= n) continue;
      const h = hashAt(p);
      prev[p] = head[h];
      head[h] = p;
    }
  };
  ensure(0);
  for (let p = 0; p < n; p++) {
    if (p + 2 < n) {
      const h = hashAt(p);
      let cand = prev[p];
      let bl = 0;
      let bd = 0;
      let chain = 0;
      const maxLen = Math.min(258, n - p);
      while (cand >= 0 && p - cand <= 32768 && chain++ < maxChain) {
        if (data[cand + bl] === data[p + bl] && data[cand] === data[p]) {
          let len = 0;
          while (len < maxLen && data[cand + len] === data[p + len]) len++;
          if (len > bl) {
            bl = len;
            bd = p - cand;
            if (len >= maxLen) break;
          }
        }
        cand = prev[cand];
      }
      if (bl >= 3) {
        bestLen[p] = bl;
        bestDist[p] = bd;
      }
    }
    if (p + 1 < n) ensure(p + 1);
  }
  return { bestLen, bestDist };
}

// Shortest-path DP over one block [bs, be). lengths: {lit, dist} code lengths.
// Returns tokens as {type, a, b} arrays (type 0 literal, 1 match).
function dpBlock(data, bs, be, bestLen, bestDist, litLen, distLen) {
  const m = be - bs;
  const litCost = new Float64Array(256);
  for (let i = 0; i < 256; i++) litCost[i] = litLen[i] === 0 ? 15 : litLen[i];
  const lenCost = new Float64Array(259);
  for (let l = 3; l <= 258; l++) {
    const s = LEN_SYM[l];
    const base = litLen[257 + s] === 0 ? 15 : litLen[257 + s];
    lenCost[l] = base + LEN_EXTRA[s];
  }
  const distCostOf = (d) => {
    const ds = DIST_SYM[d];
    return (distLen[ds] === 0 ? 15 : distLen[ds]) + DIST_EXTRA[ds];
  };
  const cost = new Float64Array(m + 1).fill(Infinity);
  const from = new Int32Array(m + 1).fill(-1);
  const tokLen = new Int16Array(m + 1).fill(0);
  cost[0] = 0;
  for (let i = 0; i < m; i++) {
    const base = cost[i];
    if (base === Infinity) continue;
    const p = bs + i;
    // Literal.
    const nc = base + litCost[data[p]];
    if (nc < cost[i + 1]) {
      cost[i + 1] = nc;
      from[i + 1] = i;
      tokLen[i + 1] = 1;
    }
    // Matches: lengths at symbol boundaries up to the longest (capped at block end).
    let L = bestLen[p];
    if (L >= 3) {
      const rem = m - i;
      if (L > rem) L = rem;
      const d = bestDist[p];
      const dcost = distCostOf(d);
      for (let bi = 0; bi < LEN_BOUND.length; bi++) {
        const l = LEN_BOUND[bi];
        if (l > L) break;
        const n2 = base + lenCost[l] + dcost;
        if (n2 < cost[i + l]) {
          cost[i + l] = n2;
          from[i + l] = i;
          tokLen[i + l] = l;
        }
      }
      if (L > 3 && LEN_BOUND.indexOf(L) < 0) {
        const n2 = base + lenCost[L] + dcost;
        if (n2 < cost[i + L]) {
          cost[i + L] = n2;
          from[i + L] = i;
          tokLen[i + L] = L;
        }
      }
    }
  }
  // Reconstruct tokens backwards.
  const type = [];
  const a = [];
  const b = [];
  let i = m;
  while (i > 0) {
    const f = from[i];
    const l = tokLen[i];
    if (l === 1) {
      type.push(0);
      a.push(data[bs + f]);
      b.push(0);
    } else {
      type.push(1);
      a.push(l);
      b.push(bestDist[bs + f]);
    }
    i = f;
  }
  type.reverse();
  a.reverse();
  b.reverse();
  return { type, a, b };
}

function freqsOf(tokens) {
  const litFreq = new Array(286).fill(0);
  const distFreq = new Array(30).fill(0);
  for (let k = 0; k < tokens.type.length; k++) {
    if (tokens.type[k] === 0) litFreq[tokens.a[k]]++;
    else {
      litFreq[257 + LEN_SYM[tokens.a[k]]]++;
      distFreq[DIST_SYM[tokens.b[k]]]++;
    }
  }
  litFreq[256]++;
  if (distFreq.every((x) => x === 0)) distFreq[0] = 1;
  return { litFreq, distFreq };
}

// Encode one block of tokens (dynamic Huffman when smaller, else fixed).
function writeBlock(w, tokens, last) {
  const { litFreq, distFreq } = freqsOf(tokens);
  const litLen = codeLengths(litFreq, 15);
  const distLen = codeLengths(distFreq, 15);
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const seq = [...litLen.slice(0, hlit), ...distLen.slice(0, hdist)];
  const clFreq = new Array(19).fill(0);
  const ops = [];
  {
    let i = 0;
    while (i < seq.length) {
      const v = seq[i];
      let run = 1;
      while (i + run < seq.length && seq[i + run] === v) run++;
      if (v === 0) {
        let r = run;
        while (r >= 11) {
          const take = Math.min(r, 138);
          ops.push([18, take - 11, 7]);
          clFreq[18]++;
          r -= take;
        }
        if (r >= 3) {
          ops.push([17, r - 3, 3]);
          clFreq[17]++;
          r = 0;
        }
        while (r > 0) {
          ops.push([0, 0, 0]);
          clFreq[0]++;
          r--;
        }
      } else {
        ops.push([v, 0, 0]);
        clFreq[v]++;
        let r = run - 1;
        while (r >= 3) {
          const take = Math.min(r, 6);
          ops.push([16, take - 3, 2]);
          clFreq[16]++;
          r -= take;
        }
        while (r > 0) {
          ops.push([v, 0, 0]);
          clFreq[v]++;
          r--;
        }
      }
      i += run;
    }
  }
  if (clFreq.filter((x) => x > 0).length < 2) {
    const dummy = clFreq[0] === 0 ? 0 : 1;
    clFreq[dummy] = 1;
  }
  const clLen = codeLengths(clFreq, 7);
  const clCode = canonicalCodes(clLen);
  const order = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  let hclen = 19;
  while (hclen > 4 && clLen[order[hclen - 1]] === 0) hclen--;
  let dynBits = 3 + 5 + 5 + 4 + hclen * 3;
  for (const [s, , eb] of ops) dynBits += clLen[s] + eb;
  for (let k = 0; k < tokens.type.length; k++) {
    if (tokens.type[k] === 0) dynBits += litLen[tokens.a[k]];
    else {
      const ls = LEN_SYM[tokens.a[k]];
      const ds = DIST_SYM[tokens.b[k]];
      dynBits += litLen[257 + ls] + LEN_EXTRA[ls] + distLen[ds] + DIST_EXTRA[ds];
    }
  }
  dynBits += litLen[256];
  let fixBits = 3;
  for (let k = 0; k < tokens.type.length; k++) {
    if (tokens.type[k] === 0) fixBits += FIXED_LIT_LEN[tokens.a[k]];
    else {
      const ls = LEN_SYM[tokens.a[k]];
      const ds = DIST_SYM[tokens.b[k]];
      fixBits += FIXED_LIT_LEN[257 + ls] + LEN_EXTRA[ls] + 5 + DIST_EXTRA[ds];
    }
  }
  fixBits += FIXED_LIT_LEN[256];
  const useDynamic = dynBits < fixBits;
  w.writeBits(last ? 1 : 0, 1);
  if (useDynamic) {
    w.writeBits(2, 2);
    w.writeBits(hlit - 257, 5);
    w.writeBits(hdist - 1, 5);
    w.writeBits(hclen - 4, 4);
    for (let i = 0; i < hclen; i++) w.writeBits(clLen[order[i]], 3);
    for (const [s, ev, eb] of ops) {
      w.writeCode(clCode[s], clLen[s]);
      if (eb > 0) w.writeBits(ev, eb);
    }
    const litCode = canonicalCodes(litLen);
    const distCode = canonicalCodes(distLen);
    for (let k = 0; k < tokens.type.length; k++) {
      if (tokens.type[k] === 0) {
        w.writeCode(litCode[tokens.a[k]], litLen[tokens.a[k]]);
      } else {
        const ls = LEN_SYM[tokens.a[k]];
        const ds = DIST_SYM[tokens.b[k]];
        w.writeCode(litCode[257 + ls], litLen[257 + ls]);
        if (LEN_EXTRA[ls]) w.writeBits(tokens.a[k] - LEN_BASE[ls], LEN_EXTRA[ls]);
        w.writeCode(distCode[ds], distLen[ds]);
        if (DIST_EXTRA[ds]) w.writeBits(tokens.b[k] - DIST_BASE[ds], DIST_EXTRA[ds]);
      }
    }
    w.writeCode(litCode[256], litLen[256]);
  } else {
    w.writeBits(1, 2);
    const litCode = canonicalCodes(FIXED_LIT_LEN);
    const distCode = canonicalCodes(FIXED_DIST_LEN);
    for (let k = 0; k < tokens.type.length; k++) {
      if (tokens.type[k] === 0) {
        w.writeCode(litCode[tokens.a[k]], FIXED_LIT_LEN[tokens.a[k]]);
      } else {
        const ls = LEN_SYM[tokens.a[k]];
        const ds = DIST_SYM[tokens.b[k]];
        w.writeCode(litCode[257 + ls], FIXED_LIT_LEN[257 + ls]);
        if (LEN_EXTRA[ls]) w.writeBits(tokens.a[k] - LEN_BASE[ls], LEN_EXTRA[ls]);
        w.writeCode(distCode[ds], 5);
        if (DIST_EXTRA[ds]) w.writeBits(tokens.b[k] - DIST_BASE[ds], DIST_EXTRA[ds]);
      }
    }
    w.writeCode(litCode[256], FIXED_LIT_LEN[256]);
  }
}

const BLOCK_BYTES = 262144;
const ITERATIONS = 2;
const DP_CHAIN = 64;

function deflateDP(data, maxChain = DP_CHAIN) {
  const { bestLen, bestDist } = findMatches(data, maxChain);
  const blocks = [];
  for (let bs = 0; bs < data.length; bs += BLOCK_BYTES) blocks.push([bs, Math.min(data.length, bs + BLOCK_BYTES)]);
  const blockTokens = blocks.map(() => null);
  const blockLitLen = blocks.map(() => FIXED_LIT_LEN.slice());
  const blockDistLen = blocks.map(() => FIXED_DIST_LEN.slice());
  let bestBytes = null;
  for (let it = 0; it < ITERATIONS; it++) {
    const w = new BitWriter();
    for (let bi = 0; bi < blocks.length; bi++) {
      const [bs, be] = blocks[bi];
      const tokens = dpBlock(data, bs, be, bestLen, bestDist, blockLitLen[bi], blockDistLen[bi]);
      blockTokens[bi] = tokens;
      const { litFreq, distFreq } = freqsOf(tokens);
      blockLitLen[bi] = codeLengths(litFreq, 15);
      blockDistLen[bi] = codeLengths(distFreq, 15);
      writeBlock(w, tokens, bi === blocks.length - 1);
    }
    const bytes = w.finish();
    if (bestBytes === null || bytes.length < bestBytes.length) bestBytes = bytes;
  }
  return bestBytes;
}


function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// The final deflate of the winning filtered data (rev3): shortest-path optimal-parse
// deflate (all-position hash-chain matches, DP over token costs, iterated with
// re-estimated Huffman lengths) against zlib level 9, keeping the smaller stream.
// Deterministic: both are pure functions of the input bytes; the work is bounded
// by the input size, never by the clock.
function finalDeflate(data) {
  const z9 = deflateSync(data, { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY });
  const opt = deflateDP(data);
  // Wrap the raw deflate stream in a zlib stream: 0x78DA header + Adler-32 trailer.
  const optStream = new Uint8Array(opt.length + 6);
  optStream[0] = 0x78;
  optStream[1] = 0xda;
  optStream.set(opt, 2);
  new DataView(optStream.buffer).setUint32(2 + opt.length, adler32(data));
  return optStream.length < z9.length ? optStream : z9;
}

function adler32(data) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length; i++) {
    a = (a + data[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// --------------------------------------------------------------------------- main

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  const { form, choice, data } = screen(image.rgba, image.width, image.height);
  const idat = finalDeflate(data);
  const png = pngOfForm(image.width, image.height, form, new Uint8Array(idat));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), png);
  console.error(`${id}: type=${form.colourType} filters=${String(choice)} bytes=${png.length}`);
}
