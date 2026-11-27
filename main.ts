// png-squeeze: lossless PNG recompressor. Reads each /input/<id>/image.png, analyses its pixels,
// picks the cheapest lossless colour form (palette / grey / grey+alpha / RGB / RGBA, tRNS keying
// when a single transparent value allows it), filters every row with the best of several fixed and
// adaptive strategies, and deflates with the strongest stream it can build in a fixed work budget:
// zlib level 9 in several strategies, or its own optimal-parse deflate (hash-chain match search,
// dynamic-programming parse priced in bits, iterated statistics, dynamic Huffman blocks).
// Deterministic: every budget below is a function of the input bytes only.
import { deflateSync, inflateSync, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/* ---------------- CRC-32 ---------------- */
const CRC_T = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(b, start = 0, end = b.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_T[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

/* ---------------- PNG decode (input side) ---------------- */
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
const CH = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8, header = null, palette = null, trns = null;
  const idat = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      header = { w: view.getUint32(at - len - 4), h: 0, ct: data[9] };
      header.w = new DataView(data.buffer, data.byteOffset).getUint32(0);
      header.h = new DataView(data.buffer, data.byteOffset).getUint32(4);
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  const { w, h, ct } = header;
  const bpp = CH[ct], stride = w * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const samples = new Uint8Array(h * stride);
  for (let y = 0; y < h; y++) {
    const ft = raw[y * (stride + 1)], src = y * (stride + 1) + 1, o = y * stride, p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    else if (ft === 2) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    else if (ft === 3) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    else for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? samples[o + i - bpp] : 0, b = y > 0 ? samples[p + i] : 0, c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
      samples[o + i] = raw[src + i] + paeth(a, b, c);
    }
  }
  if (ct === 6) return { rgba: samples, w, h };
  const n = w * h, rgba = new Uint8Array(n * 4);
  if (ct === 2) {
    const key = trns ? (trns[1] << 16) | (trns[3] << 8) | trns[5] : -1;
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (ct === 0) {
    const key = trns ? trns[1] : -1;
    for (let i = 0, d = 0; i < n; i++, d += 4) { const g = samples[i]; rgba[d] = rgba[d + 1] = rgba[d + 2] = g; rgba[d + 3] = g === key ? 0 : 255; }
  } else if (ct === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) { rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s]; rgba[d + 3] = samples[s + 1]; }
  } else {
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = palette[e * 3]; rgba[d + 1] = palette[e * 3 + 1]; rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns && e < trns.length ? trns[e] : 255;
    }
  }
  return { rgba, w, h };
}

/* ---------------- PNG encode ---------------- */
const SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  v.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}
function ihdr(w, h, ct) {
  const d = new Uint8Array(13), v = new DataView(d.buffer);
  v.setUint32(0, w); v.setUint32(4, h); d[8] = 8; d[9] = ct;
  return d;
}
function pngFile(w, h, form, idat) {
  const parts = [SIG, chunk('IHDR', ihdr(w, h, form.ct))];
  if (form.plte) parts.push(chunk('PLTE', form.plte));
  if (form.trns) parts.push(chunk('tRNS', form.trns));
  parts.push(chunk('IDAT', idat), chunk('IEND', new Uint8Array(0)));
  let size = 0;
  for (const p of parts) size += p.length;
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

/* ---------------- Image analysis and colour forms ---------------- */
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true, grey = true, many = false;
  const counts = new Map();
  const firstSeen = new Map();
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else { counts.set(c, 1); firstSeen.set(c, i); }
      } else counts.set(c, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.keys()].map((c) => ({
      r: (c >>> 24) & 255, g: (c >>> 16) & 255, b: (c >>> 8) & 255, a: c & 255,
      word: c, count: counts.get(c), first: firstSeen.get(c),
    }));
  }
  return { opaque, grey, colours };
}
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v; else if (key !== v) return null;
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
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0, ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'lum') return lum(x) - lum(y) || x.word - y.word;
    if (order === 'first') return x.first - y.first;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let lastTransp = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r; plte[i * 3 + 1] = c.g; plte[i * 3 + 2] = c.b;
    if (c.a !== 255) lastTransp = i + 1;
  });
  const trns = lastTransp === 0 ? null : Uint8Array.from(entries.slice(0, lastTransp), (c) => c.a);
  const n = rgba.length >>> 2, indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const c = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
    indices[i] = index.get(c);
  }
  return { ct: 3, bpp: 1, samples: indices, plte, trns };
}
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    forms.push(paletteForm(rgba, colours, 'lum'));
    forms.push(paletteForm(rgba, colours, 'count'));
    forms.push(paletteForm(rgba, colours, 'first'));
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, (key >>> 16) & 255, 0, (key >>> 8) & 255, 0, key & 255);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  return forms;
}

/* ---------------- Row filtering ---------------- */
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  else if (type === 2) for (let i = 0; i < n; i++) out[i] = cur[i] - (prev ? prev[i] : 0);
  else if (type === 3) for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev ? prev[i] : 0)) >> 1);
  else for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0, b = prev ? prev[i] : 0, c = prev && i >= bpp ? prev[i - bpp] : 0;
    out[i] = cur[i] - paeth(a, b, c);
  }
}
const FLOGF = new Float64Array(8192);
for (let i = 2; i < FLOGF.length; i++) FLOGF[i] = i * Math.log2(i);
function rowCost(kind, row, seen, stamp) {
  if (kind === 'minsum') {
    let s = 0;
    for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : 256 - v; }
    return s;
  }
  if (kind === 'entropy') {
    const freq = new Int32Array(256);
    for (let i = 0; i < row.length; i++) freq[row[i]]++;
    let s = 0;
    for (let v = 0; v < 256; v++) if (freq[v] > 1) s += FLOGF[freq[v]];
    return row.length * Math.log2(row.length) - s;
  }
  // pairs: count of distinct adjacent byte pairs
  let cnt = 0;
  for (let i = 1; i < row.length; i++) {
    const p = (row[i - 1] << 8) | row[i];
    if (seen[p] !== stamp) { seen[p] = stamp; cnt++; }
  }
  return cnt;
}
function buildRaw(samples, w, h, bpp, choice) {
  const stride = w * bpp;
  const raw = new Uint8Array(h * (stride + 1));
  const trial = new Uint8Array(stride);
  const trialB = new Uint8Array(stride + 1);
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < h; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
    } else if (choice === 'brute') {
      // Per-row brute force: the filter whose row, deflated after everything written so far
      // (last 32 KiB as dictionary), comes out smallest at a cheap zlib level.
      const before = raw.subarray(Math.max(0, at - 32768), at);
      let type = 0, best = Infinity;
      for (let t = 0; t < 5; t++) {
        trialB[0] = t;
        filterRow(t, cur, prev, bpp, trialB.subarray(1));
        const z = before.length === 0
          ? deflateSync(trialB, { level: 6, memLevel: 8 })
          : deflateSync(trialB, { level: 6, memLevel: 8, dictionary: before });
        if (z.length < best) { best = z.length; type = t; raw.set(trialB.subarray(1), at + 1); }
      }
      raw[at] = type;
    } else {
      let type = 0, best = Infinity;
      for (let t = 0; t < 5; t++) {
        filterRow(t, cur, prev, bpp, trial);
        const c = rowCost(choice, trial, seen, ++stamp);
        if (c < best) { best = c; type = t; raw.set(trial, at + 1); }
      }
      raw[at] = type;
    }
  }
  return raw;
}

/* ---------------- Optimal-parse deflate (zopfli-style, fixed work budget) ---------------- */
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const LEN_CODE = new Uint8Array(259);
for (let c = 0; c < 29; c++) for (let l = LEN_BASE[c]; l <= (c === 28 ? 258 : LEN_BASE[c + 1] - 1); l++) LEN_CODE[l] = c;
const DIST_CODE = new Uint8Array(32769);
for (let c = 0; c < 30; c++) for (let d = DIST_BASE[c]; d <= (c === 29 ? 32768 : DIST_BASE[c + 1] - 1); d++) DIST_CODE[d] = c;
const LEN_BOUNDS = LEN_BASE;

function findMatches(data, chainLimit) {
  const n = data.length;
  const mlen = new Uint16Array(n), mdist = new Uint16Array(n);
  const head = new Int32Array(32768).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  for (let i = 0; i + 2 < n; i++) {
    const x = (data[i] << 16) | (data[i + 1] << 8) | data[i + 2];
    const hh = (Math.imul(x, 0x9e3779b1) >>> 17) & 0x7fff;
    let cand = head[hh];
    let bestL = 0, bestD = 0, tries = 0;
    const maxL = Math.min(258, n - i);
    while (cand !== -1 && tries < chainLimit) {
      const dist = i - cand;
      if (dist > 32768) break;
      if (bestL < maxL && data[cand + bestL] === data[i + bestL]) {
        let l = 0;
        while (l < maxL && data[cand + l] === data[i + l]) l++;
        if (l > bestL) { bestL = l; bestD = dist; if (l >= maxL) break; }
      }
      cand = prev[cand];
      tries++;
      if (bestL >= 96 && tries >= 32) break;
    }
    if (bestL >= 3) { mlen[i] = bestL; mdist[i] = bestD; }
    prev[i] = head[hh];
    head[hh] = i;
  }
  return { mlen, mdist };
}

function extractParse(data, pickL, pickD, greedy, mlen, mdist, s = 0, e = data.length) {
  const n = e - s;
  const pKind = new Uint8Array(n + 1), pA = new Uint32Array(n + 1), pB = new Uint16Array(n + 1);
  const litFreq = new Float64Array(286), distFreq = new Float64Array(30);
  let cnt = 0, i = s;
  while (i < e) {
    let L = greedy ? mlen[i] : pickL[i - s];
    if (L > e - i) L = e - i;
    if (L < 3) L = 0;
    if (L === 0) { pKind[cnt] = 0; pA[cnt] = data[i]; litFreq[data[i]]++; cnt++; i++; }
    else {
      const d = greedy ? mdist[i] : pickD[i - s];
      pKind[cnt] = 1; pA[cnt] = L; pB[cnt] = d;
      litFreq[257 + LEN_CODE[L]]++; distFreq[DIST_CODE[d]]++;
      cnt++; i += L;
    }
  }
  litFreq[256] = 1;
  if (cnt === 0 || distFreq.reduce((a, b) => a + b, 0) === 0) distFreq[0] = 1;
  return { pKind, pA, pB, cnt, litFreq, distFreq };
}

function dpParse(data, mlen, mdist, litCost, distCost, s = 0, e = data.length) {
  const n = e - s;
  const cost = new Float64Array(n + 1);
  const pickL = new Uint16Array(n), pickD = new Uint16Array(n);
  cost[n] = litCost[256];
  for (let i = e - 1; i >= s; i--) {
    const li = i - s;
    let bestC = litCost[data[i]] + cost[li + 1];
    let bl = 0, bd = 0;
    let L = mlen[i];
    if (L > e - i) L = e - i;
    if (L >= 3) {
      const d = mdist[i];
      const dcode = DIST_CODE[d];
      const dc = distCost[dcode] + DIST_EXTRA[dcode];
      for (let bi = 0; bi < LEN_BOUNDS.length; bi++) {
        const b = LEN_BOUNDS[bi];
        if (b > L) break;
        const lc = LEN_CODE[b];
        const c = litCost[257 + lc] + LEN_EXTRA[lc] + dc + cost[li + b];
        if (c < bestC) { bestC = c; bl = b; bd = d; }
      }
      if (bl !== L) {
        const lc = LEN_CODE[L];
        const c = litCost[257 + lc] + LEN_EXTRA[lc] + dc + cost[li + L];
        if (c < bestC) { bestC = c; bl = L; bd = d; }
      }
    }
    cost[li] = bestC; pickL[li] = bl; pickD[li] = bd;
  }
  return extractParse(data, pickL, pickD, false, mlen, mdist, s, e);
}

/** Length-limited Huffman code lengths by boundary package-merge; null when no valid code. */
function huffmanLengths(freq, maxBits) {
  const syms = [];
  for (let i = 0; i < freq.length; i++) if (freq[i] > 0) syms.push(i);
  const lengths = new Uint8Array(freq.length);
  if (syms.length === 0) return null;
  if (syms.length === 1) { lengths[syms[0]] = 1; return lengths; }
  syms.sort((a, b) => freq[a] - freq[b] || a - b);
  const leaves = syms.map((s) => [freq[s], s, null, null]);
  let current = leaves;
  for (let level = 1; level < maxBits; level++) {
    const packs = [];
    for (let i = 0; i + 1 < current.length; i += 2) packs.push([current[i][0] + current[i + 1][0], -1, current[i], current[i + 1]]);
    const merged = [];
    let a = 0, b = 0;
    while (a < leaves.length || b < packs.length) {
      if (b >= packs.length || (a < leaves.length && leaves[a][0] <= packs[b][0])) merged.push(leaves[a++]);
      else merged.push(packs[b++]);
    }
    current = merged;
  }
  const take = 2 * syms.length - 2;
  if (current.length < take) return null;
  const count = (node) => { if (node[1] >= 0) lengths[node[1]]++; else { count(node[2]); count(node[3]); } };
  for (let i = 0; i < take; i++) count(current[i]);
  let kraft = 0;
  for (const s of syms) {
    if (lengths[s] === 0 || lengths[s] > maxBits) return null;
    kraft += Math.pow(2, -lengths[s]);
  }
  return Math.abs(kraft - 1) < 1e-9 ? lengths : null;
}

function canonicalCodes(lengths) {
  const bl = new Array(16).fill(0);
  for (const l of lengths) if (l) bl[l]++;
  const code = new Uint32Array(lengths.length), next = new Array(16).fill(0);
  let c = 0;
  for (let b = 1; b <= 15; b++) { c = (c + bl[b - 1]) << 1; next[b] = c; }
  for (let s = 0; s < lengths.length; s++) if (lengths[s]) code[s] = next[lengths[s]]++;
  return code;
}
function revBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) r = (r << 1) | ((code >> i) & 1);
  return r;
}
class BitWriter {
  constructor() { this.bytes = []; this.acc = 0; this.n = 0; this.totalBits = 0; }
  bits(val, len) {
    this.totalBits += len;
    this.acc |= val << this.n;
    this.n += len;
    while (this.n >= 8) { this.bytes.push(this.acc & 255); this.acc >>>= 8; this.n -= 8; }
  }
  huff(code, len) { this.bits(revBits(code, len), len); }
  finish() { if (this.n > 0) { this.bytes.push(this.acc & 255); this.acc = 0; this.n = 0; } return Uint8Array.from(this.bytes); }
}
function adler32(b) {
  let a = 1, s = 0;
  for (let i = 0; i < b.length;) {
    const end = Math.min(b.length, i + 5552);
    for (; i < end; i++) { a += b[i]; s += a; }
    a %= 65521; s %= 65521;
  }
  return ((s << 16) | a) >>> 0;
}
function zlibWrap(data, deflateBytes) {
  const out = new Uint8Array(2 + deflateBytes.length + 4);
  out[0] = 0x78; out[1] = 0xda;
  out.set(deflateBytes, 2);
  new DataView(out.buffer).setUint32(2 + deflateBytes.length, adler32(data));
  return out;
}
function writeSymbols(bw, parse, litCode, litLen, distCode, distLen) {
  for (let k = 0; k < parse.cnt; k++) {
    if (parse.pKind[k] === 0) {
      const b = parse.pA[k];
      bw.huff(litCode[b], litLen[b]);
    } else {
      const len = parse.pA[k], dist = parse.pB[k];
      const lc = LEN_CODE[len], dc = DIST_CODE[dist];
      bw.huff(litCode[257 + lc], litLen[257 + lc]);
      if (LEN_EXTRA[lc]) bw.bits(len - LEN_BASE[lc], LEN_EXTRA[lc]);
      bw.huff(distCode[dc], distLen[dc]);
      if (DIST_EXTRA[dc]) bw.bits(dist - DIST_BASE[dc], DIST_EXTRA[dc]);
    }
  }
  bw.huff(litCode[256], litLen[256]);
}
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
function encodeDynamicBlock(bw, parse, litLen, distLen, isFinal) {
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const seq = [];
  for (let i = 0; i < hlit; i++) seq.push(litLen[i]);
  for (let i = 0; i < hdist; i++) seq.push(distLen[i]);
  // Run-length encode the code-length sequence.
  const ops = []; // [symbol, extraValue, extraBits]
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const u = Math.min(r, 138); ops.push([18, u - 11, 7]); r -= u; }
      if (r >= 3) { ops.push([17, r - 3, 3]); r = 0; }
      while (r > 0) { ops.push([0, 0, 0]); r--; }
      i += run;
    } else {
      ops.push([v, 0, 0]);
      let r = run - 1;
      while (r >= 3) { const u = Math.min(r, 6); ops.push([16, u - 3, 2]); r -= u; }
      while (r > 0) { ops.push([v, 0, 0]); r--; }
      i += run;
    }
  }
  const clFreq = new Float64Array(19);
  for (const op of ops) clFreq[op[0]]++;
  let clLen = huffmanLengths(clFreq, 7);
  if (clLen === null) { encodeFixedBlock(bw, parse, isFinal); return; }
  const used = [];
  for (let s = 0; s < 19; s++) if (clFreq[s] > 0) used.push(s);
  if (used.length === 1) clLen[used[0] === 18 ? 0 : 18] = 1;
  const clCode = canonicalCodes(clLen);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  bw.bits(isFinal ? 1 : 0, 1); bw.bits(2, 2);
  bw.bits(hlit - 257, 5); bw.bits(hdist - 1, 5); bw.bits(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) bw.bits(clLen[CL_ORDER[k]], 3);
  for (const op of ops) {
    bw.huff(clCode[op[0]], clLen[op[0]]);
    if (op[2]) bw.bits(op[1], op[2]);
  }
  const litCode = canonicalCodes(litLen), distCode = canonicalCodes(distLen);
  writeSymbols(bw, parse, litCode, litLen, distCode, distLen);
}
const FIXED_LIT_LEN = (() => { const a = new Uint8Array(288); for (let s = 0; s < 288; s++) a[s] = s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8; return a; })();
const FIXED_DIST_LEN = new Uint8Array(30).fill(5);
function encodeFixedBlock(bw, parse, isFinal) {
  bw.bits(isFinal ? 1 : 0, 1); bw.bits(1, 2);
  writeSymbols(bw, parse, canonicalCodes(FIXED_LIT_LEN), FIXED_LIT_LEN, canonicalCodes(FIXED_DIST_LEN), FIXED_DIST_LEN);
}
const FIXED_LIT_COST = (() => { const a = new Float64Array(286); for (let s = 0; s < 286; s++) a[s] = s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8; return a; })();
const FIXED_DIST_COST = new Float64Array(30).fill(5);

function blockLengths(parse) {
  const distFreq = Float64Array.from(parse.distFreq);
  let nz = 0, lastNz = 0;
  for (let s = 0; s < 30; s++) if (distFreq[s] > 0) { nz++; lastNz = s; }
  if (nz === 1) distFreq[lastNz === 0 ? 1 : 0] = 1;
  const litLen = huffmanLengths(parse.litFreq, 15);
  const distLen = huffmanLengths(distFreq, 15);
  if (litLen === null || distLen === null) return null;
  return { litLen, distLen };
}
function optimalDeflate(data) {
  const n = data.length;
  const chain = n <= 400000 ? 256 : n <= 1200000 ? 128 : 64;
  const { mlen, mdist } = findMatches(data, chain);
  const blockSize = n > 600000 ? 262144 : n;
  const blocks = [];
  for (let s = 0; s < n; s += blockSize) {
    const e = Math.min(n, s + blockSize);
    let bestBlock = null;
    const tryBlock = (parse, fixed) => {
      const bw = new BitWriter();
      if (fixed) encodeFixedBlock(bw, parse, false);
      else {
        const lens = blockLengths(parse);
        if (lens === null) return null;
        encodeDynamicBlock(bw, parse, lens.litLen, lens.distLen, false);
        return { parse, litLen: lens.litLen, distLen: lens.distLen, fixed: false, bits: bw.totalBits };
      }
      return { parse, fixed: true, bits: bw.totalBits };
    };
    const considerBlock = (cand) => { if (cand && (bestBlock === null || cand.bits < bestBlock.bits)) bestBlock = cand; };
    if (n <= 600000) considerBlock(tryBlock(dpParse(data, mlen, mdist, FIXED_LIT_COST, FIXED_DIST_COST, s, e), true));
    let parse = extractParse(data, null, null, true, mlen, mdist, s, e);
    const iters = n > 2000000 ? 2 : 3;
    for (let iter = 0; iter < iters; iter++) {
      considerBlock(tryBlock(parse, false));
      const lens = blockLengths(parse);
      if (lens === null) break;
      const litCost = new Float64Array(286), distCost = new Float64Array(30);
      for (let t = 0; t < 286; t++) litCost[t] = lens.litLen[t] > 0 ? lens.litLen[t] : 30;
      for (let t = 0; t < 30; t++) distCost[t] = lens.distLen[t] > 0 ? lens.distLen[t] : 30;
      parse = dpParse(data, mlen, mdist, litCost, distCost, s, e);
    }
    considerBlock(tryBlock(parse, false));
    if (bestBlock === null) return null;
    blocks.push(bestBlock);
  }
  const bw = new BitWriter();
  blocks.forEach((b, idx) => {
    const last = idx === blocks.length - 1;
    if (b.fixed) encodeFixedBlock(bw, b.parse, last);
    else encodeDynamicBlock(bw, b.parse, b.litLen, b.distLen, last);
  });
  return zlibWrap(data, bw.finish());
}

/* ---------------- Squeeze one image ---------------- */
function squeeze(rgba, w, h) {
  let best = null; // {form, total, idat}
  const shortlist = []; // {form, raw, total, overhead, isBrute}
  const allScreened = [];
  const forms = formsOf(rgba);
  const overheadOf = (form) => 8 + 25 + 12 + 12 + (form.plte ? 12 + form.plte.length : 0) + (form.trns ? 12 + form.trns.length : 0);
  // Phase A: every form screened with two cheap filterings.
  for (const form of forms) {
    const overhead = overheadOf(form);
    for (const choice of [0, 'minsum']) {
      const raw = buildRaw(form.samples, w, h, form.bpp, choice);
      const z6 = deflateSync(raw, { level: 6, memLevel: 8 });
      allScreened.push({ form, raw, approx: overhead + z6.length, overhead, isBrute: false });
    }
  }
  // Phase B: the winning form also gets Up, Paeth and brute-force row filters.
  allScreened.sort((a, b) => a.approx - b.approx);
  const winForm = allScreened[0].form;
  const winOverhead = overheadOf(winForm);
  for (const choice of [2, 4, 'brute']) {
    const raw = buildRaw(winForm.samples, w, h, winForm.bpp, choice);
    const z6 = deflateSync(raw, { level: 6, memLevel: 8 });
    allScreened.push({ form: winForm, raw, approx: winOverhead + z6.length, overhead: winOverhead, isBrute: choice === 'brute' });
  }
  allScreened.sort((a, b) => a.approx - b.approx);
  const seenRaw = new Set();
  for (const cand of allScreened) {
    if (shortlist.length >= 2) break;
    if (seenRaw.has(cand.raw)) continue;
    seenRaw.add(cand.raw);
    const z = deflateSync(cand.raw, { level: 9, memLevel: 9 });
    const total = cand.overhead + z.length;
    shortlist.push({ form: cand.form, raw: cand.raw, total, overhead: cand.overhead, isBrute: cand.isBrute });
    if (best === null || total < best.total) best = { form: cand.form, total, idat: new Uint8Array(z.buffer, z.byteOffset, z.length) };
  }
  // Optimal-parse deflate: on large raws only one candidate (the brute raw when it is in
  // the shortlist, since optimal parsing helps it most); on small raws, both finalists.
  shortlist.sort((a, b) => a.total - b.total);
  let tries;
  if (shortlist[0].raw.length > 1200000) {
    const bruteCand = shortlist.find((c) => c.isBrute);
    tries = [bruteCand ?? shortlist[0]];
  } else {
    tries = shortlist.filter((c, idx) => idx === 0 || c.raw !== shortlist[0].raw);
  }
  for (const cand of tries) {
    const opt = optimalDeflate(cand.raw);
    if (opt && cand.overhead + opt.length < best.total) {
      best = { form: cand.form, total: cand.overhead + opt.length, idat: opt };
    }
  }
  return best;
}

/* ---------------- Main ---------------- */
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const img = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  const best = squeeze(img.rgba, img.w, img.h);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), pngFile(img.w, img.h, best.form, best.idat));
}
