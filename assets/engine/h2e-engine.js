// Html2ExeApk engine: turns a web page into a Windows .exe, an Android .apk and a Google Play .aab.
// Everything runs on the visitor's own device (browser, or Node 18+ for testing). Nothing is uploaded.
//
//  .exe  = player.exe's program part (+ new icon) | page zip | "H2EXTRLR" + u64 length | player's PyInstaller archive
//  .apk  = template.apk with the page in assets/www/, patched binary manifest, new icons, zip-aligned, APK Signature v2
//  .aab  = template.aab with the page in base/assets/www/, patched protobuf manifest, new icons, JAR-signed (Play upload key)

const te = new TextEncoder();
const tdFatal = new TextDecoder("utf-8", { fatal: true });
const td = new TextDecoder();
const subtle = globalThis.crypto.subtle;
const RSA = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };

export const PH = {
  package: "com.h2e.zzplaceholder",
  label: "H2E_APP_LABEL_PLACEHOLDER",
  versionName: "H2E_VERSION_NAME_PLACEHOLDER",
  versionCode: 987654321,
};
const STORE_EXT = new Set(["png", "jpg", "jpeg", "gif", "webp", "mp3", "ogg", "m4a", "mp4", "webm", "woff", "woff2", "glb", "zip"]);
export const ANDROID_DENSITY = { mdpi: 1, hdpi: 1.5, xhdpi: 2, xxhdpi: 3, xxxhdpi: 4 };
export const EXE_ICON_SIZES = [16, 32, 48, 256];
const ICON_RE = /(?:^|\/)res\/mipmap-(\w+?)(?:-v\d+)?\/(ic_launcher(?:_fg|_bg)?)\.png$/;

// ------------------------------------------------------------------ bytes helpers
export function concat(arrs) {
  let n = 0;
  for (const a of arrs) n += a.length;
  const out = new Uint8Array(n);
  let p = 0;
  for (const a of arrs) { out.set(a, p); p += a.length; }
  return out;
}
const dview = (b) => new DataView(b.buffer, b.byteOffset, b.byteLength);
const u32le = (n) => { const b = new Uint8Array(4); dview(b).setUint32(0, n, true); return b; };
const u64le = (n) => { const b = new Uint8Array(8); const v = dview(b); v.setUint32(0, n % 2 ** 32, true); v.setUint32(4, Math.floor(n / 2 ** 32), true); return b; };
const lp = (b) => concat([u32le(b.length), b]);

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
export function crc32(b) {
  let c = 0xffffffff;
  for (let i = 0; i < b.length; i++) c = CRC_TABLE[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

async function pipeBytes(bytes, transform) {
  const stream = new Blob([bytes]).stream().pipeThrough(transform);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
export const deflateRaw = (b) => pipeBytes(b, new CompressionStream("deflate-raw"));
export const inflateRaw = (b) => pipeBytes(b, new DecompressionStream("deflate-raw"));
export async function sha256(b) { return new Uint8Array(await subtle.digest("SHA-256", b)); }

// ------------------------------------------------------------------ zip
export async function readZip(buf) {
  const dv = dview(buf);
  let e = buf.length - 22;
  while (e >= 0 && dv.getUint32(e, true) !== 0x06054b50) e--;
  if (e < 0) throw new Error("Not a zip file");
  const count = dv.getUint16(e + 10, true);
  let p = dv.getUint32(e + 16, true);
  const out = [];
  for (let i = 0; i < count; i++) {
    if (dv.getUint32(p, true) !== 0x02014b50) throw new Error("Damaged zip directory");
    const method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true);
    const nlen = dv.getUint16(p + 28, true), xlen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true);
    const lho = dv.getUint32(p + 42, true);
    const name = td.decode(buf.subarray(p + 46, p + 46 + nlen));
    p += 46 + nlen + xlen + clen;
    const start = lho + 30 + dv.getUint16(lho + 26, true) + dv.getUint16(lho + 28, true);
    const raw = buf.subarray(start, start + csize);
    let data;
    if (method === 0) data = raw.slice();
    else if (method === 8) data = await inflateRaw(raw);
    else throw new Error("Unsupported zip compression " + method);
    out.push({ name, data });
  }
  return out;
}

const DOS_DATE = (40 << 9) | (1 << 5) | 1; // 2020-01-01

/** entries: [{name, data, store}] -> zip bytes. align: 4-byte align stored entries (like zipalign). */
export async function writeZip(entries, { align = false } = {}) {
  const parts = [], cd = [];
  let off = 0;
  for (const e of entries) {
    const nameB = te.encode(e.name);
    const flags = /[^\x00-\x7f]/.test(e.name) ? 0x800 : 0;
    const crc = crc32(e.data);
    let method = e.store ? 0 : 8;
    let comp = e.data;
    if (method === 8) {
      comp = await deflateRaw(e.data);
      if (comp.length >= e.data.length && !e.forceDeflate) { method = 0; comp = e.data; }
    }
    let extra = new Uint8Array(0);
    if (method === 0 && align) {
      const base = off + 30 + nameB.length + 6;
      const pad = (4 - (base % 4)) % 4;
      extra = new Uint8Array(6 + pad);
      const xv = dview(extra);
      xv.setUint16(0, 0xd935, true); xv.setUint16(2, 2 + pad, true); xv.setUint16(4, 4, true);
    }
    const lh = new Uint8Array(30), v = dview(lh);
    v.setUint32(0, 0x04034b50, true); v.setUint16(4, 20, true); v.setUint16(6, flags, true); v.setUint16(8, method, true);
    v.setUint16(10, 0, true); v.setUint16(12, DOS_DATE, true); v.setUint32(14, crc, true);
    v.setUint32(18, comp.length, true); v.setUint32(22, e.data.length, true);
    v.setUint16(26, nameB.length, true); v.setUint16(28, extra.length, true);
    parts.push(lh, nameB, extra, comp);
    const ch = new Uint8Array(46), c = dview(ch);
    c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, flags, true);
    c.setUint16(10, method, true); c.setUint16(12, 0, true); c.setUint16(14, DOS_DATE, true); c.setUint32(16, crc, true);
    c.setUint32(20, comp.length, true); c.setUint32(24, e.data.length, true); c.setUint16(28, nameB.length, true);
    c.setUint32(42, off, true);
    cd.push(ch, nameB);
    off += 30 + nameB.length + extra.length + comp.length;
  }
  const cdBytes = concat(cd);
  const eocd = new Uint8Array(22), ev = dview(eocd);
  ev.setUint32(0, 0x06054b50, true); ev.setUint16(8, entries.length, true); ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdBytes.length, true); ev.setUint32(16, off, true);
  return concat([...parts, cdBytes, eocd]);
}

// ------------------------------------------------------------------ Android binary XML (AXML)
function utf16Bytes(s) {
  const b = new Uint8Array(s.length * 2), v = dview(b);
  for (let i = 0; i < s.length; i++) v.setUint16(i * 2, s.charCodeAt(i), true);
  return b;
}
const len8 = (n) => (n < 0x80 ? [n] : [0x80 | (n >> 8), n & 0xff]);

export function patchAxml(data, replace, versionCode) {
  const dv = dview(data);
  if (dv.getUint16(0, true) !== 0x0003) throw new Error("Not a binary XML file");
  const hsize = dv.getUint16(2, true), off = hsize;
  if (dv.getUint16(off, true) !== 0x0001) throw new Error("String pool expected");
  const phs = dv.getUint16(off + 2, true), csize = dv.getUint32(off + 4, true);
  const count = dv.getUint32(off + 8, true), scount = dv.getUint32(off + 12, true), flags = dv.getUint32(off + 16, true);
  const sstart = dv.getUint32(off + 20, true), ystart = dv.getUint32(off + 24, true);
  const utf8 = (flags & 0x100) !== 0;
  const strings = [];
  for (let i = 0; i < count; i++) {
    let p = off + sstart + dv.getUint32(off + phs + 4 * i, true);
    if (utf8) {
      if (data[p++] & 0x80) p++;
      let blen = data[p++];
      if (blen & 0x80) blen = ((blen & 0x7f) << 8) | data[p++];
      strings.push(td.decode(data.subarray(p, p + blen)));
    } else {
      let n = dv.getUint16(p, true); p += 2;
      if (n & 0x8000) { n = ((n & 0x7fff) << 16) | dv.getUint16(p, true); p += 2; }
      let s = "";
      for (let k = 0; k < n; k++) s += String.fromCharCode(dv.getUint16(p + 2 * k, true));
      strings.push(s);
    }
  }
  const rep = new Map(replace);
  rep.set(String(PH.versionCode), String(versionCode));
  const found = new Set();
  const newStrings = strings.map((s) => { if (rep.has(s)) { found.add(s); return rep.get(s); } return s; });
  for (const k of replace.keys()) if (!found.has(k)) throw new Error("Template manifest is missing " + k);

  const blobs = [], offsets = [];
  let pos = 0;
  for (const s of newStrings) {
    let blob;
    if (utf8) {
      const b = te.encode(s);
      blob = concat([Uint8Array.from([...len8(s.length), ...len8(b.length)]), b, Uint8Array.of(0)]);
    } else {
      const u = utf16Bytes(s);
      const n = s.length;
      const head = n < 0x8000 ? Uint8Array.of(n & 0xff, n >> 8)
        : concat([Uint8Array.of(((n >> 16) | 0x8000) & 0xff, ((n >> 16) | 0x8000) >> 8), Uint8Array.of(n & 0xff, (n >> 8) & 0xff)]);
      blob = concat([head, u, Uint8Array.of(0, 0)]);
    }
    offsets.push(pos); blobs.push(blob); pos += blob.length;
  }
  let sdata = concat(blobs);
  if (sdata.length % 4) sdata = concat([sdata, new Uint8Array(4 - (sdata.length % 4))]);
  const styleOffsets = data.subarray(off + phs + 4 * count, off + phs + 4 * (count + scount));
  const styleData = scount ? data.subarray(off + ystart, off + csize) : new Uint8Array(0);
  const newSstart = 28 + 4 * count + 4 * scount;
  const offs = new Uint8Array(4 * count);
  offsets.forEach((o, i) => dview(offs).setUint32(4 * i, o, true));
  const body = concat([offs, styleOffsets, sdata, styleData]);
  const ph = new Uint8Array(28), pv = dview(ph);
  pv.setUint16(0, 0x0001, true); pv.setUint16(2, 28, true); pv.setUint32(4, 28 + body.length, true);
  pv.setUint32(8, count, true); pv.setUint32(12, scount, true); pv.setUint32(16, flags, true);
  pv.setUint32(20, newSstart, true); pv.setUint32(24, scount ? newSstart + sdata.length : 0, true);

  const rest = data.slice(off + csize);
  const needle = u32le(PH.versionCode);
  let hits = 0;
  for (let i = 0; i + 4 <= rest.length; i++) {
    if (rest[i] === needle[0] && rest[i + 1] === needle[1] && rest[i + 2] === needle[2] && rest[i + 3] === needle[3]) {
      rest.set(u32le(versionCode), i); hits++;
    }
  }
  if (hits !== 1) throw new Error("Template versionCode not found exactly once");
  const all = concat([ph, body, rest]);
  const head = new Uint8Array(8), hv = dview(head);
  hv.setUint16(0, 0x0003, true); hv.setUint16(2, hsize, true); hv.setUint32(4, hsize + all.length, true);
  return concat([head, data.subarray(8, hsize), all]);
}

// ------------------------------------------------------------------ protobuf manifest (in .aab)
function readVarint(b, p) {
  let r = 0, m = 1;
  for (let i = 0; i < 10; i++) {
    if (p >= b.length) throw new Error("eof");
    const x = b[p++];
    r += (x & 0x7f) * m;
    if (!(x & 0x80)) return [r, p];
    m *= 128;
  }
  throw new Error("bad varint");
}
function writeVarint(n) {
  const o = [];
  while (n >= 128) { o.push((n % 128) | 128); n = Math.floor(n / 128); }
  o.push(n);
  return Uint8Array.from(o);
}
function tryUtf8(b) { try { return tdFatal.decode(b); } catch { return null; } }

function protoRewrite(buf, strmap, intmap, counts, depth) {
  let p = 0, changed = false;
  const out = [];
  try {
    while (p < buf.length) {
      const [key, p2] = readVarint(buf, p);
      const field = Math.floor(key / 8), wt = key % 8;
      if (field === 0) return null;
      if (wt === 0) {
        const [v, p3] = readVarint(buf, p2);
        if (intmap.has(v)) { out.push(writeVarint(key), writeVarint(intmap.get(v))); counts.set(v, 1); changed = true; }
        else out.push(buf.subarray(p, p3));
        p = p3;
      } else if (wt === 1 || wt === 5) {
        const n = wt === 1 ? 8 : 4;
        if (p2 + n > buf.length) return null;
        out.push(buf.subarray(p, p2 + n)); p = p2 + n;
      } else if (wt === 2) {
        const [n, p3] = readVarint(buf, p2);
        if (p3 + n > buf.length) return null;
        const val = buf.subarray(p3, p3 + n);
        let nw = null;
        const s = tryUtf8(val);
        if (s !== null && strmap.has(s)) { nw = te.encode(strmap.get(s)); counts.set(s, 1); }
        if (nw === null && depth < 24 && n > 0) {
          const sub = protoRewrite(val, strmap, intmap, counts, depth + 1);
          if (sub && sub !== val) nw = sub;
        }
        if (nw !== null) { out.push(writeVarint(key), writeVarint(nw.length), nw); changed = true; }
        else out.push(buf.subarray(p, p3 + n));
        p = p3 + n;
      } else return null;
    }
  } catch { return null; }
  return changed ? concat(out) : buf;
}

export function patchProtoManifest(data, replace, versionCode) {
  const strmap = new Map(replace);
  strmap.set(String(PH.versionCode), String(versionCode));
  const counts = new Map();
  const out = protoRewrite(data, strmap, new Map([[PH.versionCode, versionCode]]), counts, 0);
  for (const k of [...replace.keys(), PH.versionCode]) if (!counts.has(k)) throw new Error("Template bundle manifest is missing " + k);
  return out;
}

// ------------------------------------------------------------------ DER / X.509 / PKCS#7
function derLen(n) {
  if (n < 128) return [n];
  const b = [];
  while (n > 0) { b.unshift(n & 0xff); n = Math.floor(n / 256); }
  return [0x80 | b.length, ...b];
}
const der = (tag, ...c) => { const body = concat(c); return concat([Uint8Array.from([tag, ...derLen(body.length)]), body]); };
const SEQ = (...c) => der(0x30, ...c);
const SET = (...c) => der(0x31, ...c);
function derInt(bytes) {
  let i = 0;
  while (i < bytes.length - 1 && bytes[i] === 0 && !(bytes[i + 1] & 0x80)) i++;
  let b = bytes.subarray(i);
  if (b[0] & 0x80) b = concat([Uint8Array.of(0), b]);
  return der(0x02, b);
}
function derOid(s) {
  const p = s.split(".").map(Number);
  const out = [40 * p[0] + p[1]];
  for (const v of p.slice(2)) {
    const t = [v & 0x7f];
    let x = Math.floor(v / 128);
    while (x > 0) { t.unshift((x & 0x7f) | 0x80); x = Math.floor(x / 128); }
    out.push(...t);
  }
  return der(0x06, Uint8Array.from(out));
}
const NULL = Uint8Array.of(5, 0);
function derTime(d) {
  const pad = (n) => String(n).padStart(2, "0");
  const y = d.getUTCFullYear();
  const s = pad(d.getUTCMonth() + 1) + pad(d.getUTCDate()) + pad(d.getUTCHours()) + pad(d.getUTCMinutes()) + pad(d.getUTCSeconds()) + "Z";
  return y < 2050 ? der(0x17, te.encode(String(y).slice(2) + s)) : der(0x18, te.encode(String(y) + s));
}
const OID = {
  sha256WithRSA: "1.2.840.113549.1.1.11", rsa: "1.2.840.113549.1.1.1", sha256: "2.16.840.1.101.3.4.2.1",
  cn: "2.5.4.3", signedData: "1.2.840.113549.1.7.2", data: "1.2.840.113549.1.7.1",
};

function derRead(b, p) {
  const tag = b[p];
  let len = b[p + 1], hl = 2;
  if (len & 0x80) { const n = len & 0x7f; len = 0; for (let i = 0; i < n; i++) len = len * 256 + b[p + 2 + i]; hl = 2 + n; }
  return { tag, start: p, body: p + hl, end: p + hl + len };
}
function derKids(b, node) {
  const out = [];
  for (let p = node.body; p < node.end;) { const c = derRead(b, p); out.push(c); p = c.end; }
  return out;
}
function parseCert(cert) {
  const top = derRead(cert, 0);
  const tbs = derKids(cert, top)[0];
  let k = derKids(cert, tbs);
  if (k[0].tag === 0xa0) k = k.slice(1);
  const slice = (n) => cert.subarray(n.start, n.end);
  return { serial: slice(k[0]), issuer: slice(k[2]), spki: slice(k[5]) };
}

async function makeKey(pkcs8, cert) {
  const privateKey = await subtle.importKey("pkcs8", pkcs8, RSA, true, ["sign"]);
  const info = parseCert(cert);
  const pub = await subtle.importKey("spki", info.spki, RSA, true, ["verify"]);
  const probe = te.encode("html2exeapk key check");
  const ok = await subtle.verify(RSA, pub, await subtle.sign(RSA, privateKey, probe), probe);
  if (!ok) throw new Error("This key file and certificate do not belong together.");
  return { privateKey, pkcs8, cert, ...info };
}

export async function createSigningKey(commonName = "Html2ExeApk upload key") {
  const kp = await subtle.generateKey({ ...RSA, modulusLength: 4096, publicExponent: Uint8Array.of(1, 0, 1) }, true, ["sign", "verify"]);
  const spki = new Uint8Array(await subtle.exportKey("spki", kp.publicKey));
  const serial = globalThis.crypto.getRandomValues(new Uint8Array(16));
  serial[0] = (serial[0] & 0x7f) | 0x40;
  const name = SEQ(SET(SEQ(derOid(OID.cn), der(0x0c, te.encode(commonName)))));
  const from = new Date(Date.now() - 86400000);
  const to = new Date(from.getTime()); to.setUTCFullYear(to.getUTCFullYear() + 40);
  const alg = SEQ(derOid(OID.sha256WithRSA), NULL);
  const tbs = SEQ(der(0xa0, derInt(Uint8Array.of(2))), derInt(serial), alg, name, SEQ(derTime(from), derTime(to)), name, spki);
  const sig = new Uint8Array(await subtle.sign(RSA, kp.privateKey, tbs));
  const cert = SEQ(tbs, alg, der(0x03, Uint8Array.of(0), sig));
  const pkcs8 = new Uint8Array(await subtle.exportKey("pkcs8", kp.privateKey));
  return makeKey(pkcs8, cert);
}

const b64 = (b) => { let s = ""; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return btoa(s); };
const unb64 = (s) => Uint8Array.from(atob(s.replace(/\s+/g, "")), (c) => c.charCodeAt(0));
const pemBlock = (label, b) => `-----BEGIN ${label}-----\n${b64(b).replace(/.{1,64}/g, "$&\n")}-----END ${label}-----\n`;

export function keyToPem(key) {
  return "Html2ExeApk Android signing key. KEEP THIS FILE SAFE AND PRIVATE.\n"
    + "You need it to update your apps. Never share it.\n\n"
    + pemBlock("PRIVATE KEY", key.pkcs8) + pemBlock("CERTIFICATE", key.cert);
}

/** Accepts the text of one or more PEM files (this site's key file, or the desktop converter's two files). */
export async function keyFromPem(...texts) {
  let pkcs8 = null, cert = null;
  for (const t of texts) {
    for (const m of t.matchAll(/-----BEGIN ([A-Z ]+)-----([\s\S]*?)-----END \1-----/g)) {
      const bytes = unb64(m[2]);
      if (m[1] === "PRIVATE KEY") pkcs8 = bytes;
      else if (m[1] === "RSA PRIVATE KEY") pkcs8 = SEQ(derInt(Uint8Array.of(0)), SEQ(derOid(OID.rsa), NULL), der(0x04, bytes));
      else if (m[1] === "CERTIFICATE") cert = bytes;
    }
  }
  if (!pkcs8) throw new Error("No private key found. Choose your key file (.pem).");
  if (!cert) throw new Error("No certificate found. Choose the certificate file too (for example upload-cert.pem).");
  return makeKey(pkcs8, cert);
}

export async function certFingerprint(key) {
  return [...(await sha256(key.cert))].map((x) => x.toString(16).padStart(2, "0")).join(":").toUpperCase();
}

// ------------------------------------------------------------------ APK Signature Scheme v2
export async function signApkV2(apk, key) {
  const dv = dview(apk);
  const e = apk.length - 22;
  if (dv.getUint32(e, true) !== 0x06054b50) throw new Error("Unexpected zip layout");
  const cdSize = dv.getUint32(e + 12, true), cdOff = dv.getUint32(e + 16, true);
  const sections = [apk.subarray(0, cdOff), apk.subarray(cdOff, cdOff + cdSize), apk.subarray(e)];
  const jobs = [];
  for (const s of sections) {
    for (let i = 0; i < s.length; i += 1 << 20) {
      const c = s.subarray(i, Math.min(i + (1 << 20), s.length));
      jobs.push(sha256(concat([Uint8Array.of(0xa5), u32le(c.length), c])));
    }
  }
  const digests = await Promise.all(jobs);
  const digest = await sha256(concat([Uint8Array.of(0x5a), u32le(digests.length), ...digests]));
  const alg = u32le(0x0103);
  const signedData = concat([lp(lp(concat([alg, lp(digest)]))), lp(lp(key.cert)), lp(new Uint8Array(0))]);
  const sig = new Uint8Array(await subtle.sign(RSA, key.privateKey, signedData));
  const signer = concat([lp(signedData), lp(lp(concat([alg, lp(sig)]))), lp(key.spki)]);
  const value = lp(lp(signer));
  const pair = concat([u64le(4 + value.length), u32le(0x7109871a), value]);
  const size = pair.length + 8 + 16;
  const block = concat([u64le(size), pair, u64le(size), te.encode("APK Sig Block 42")]);
  const eocd = apk.slice(e);
  dview(eocd).setUint32(16, cdOff + block.length, true);
  return concat([sections[0], block, sections[1], eocd]);
}

// ------------------------------------------------------------------ JAR signing (for .aab)
function mfLine(s) {
  let b = te.encode(s);
  const out = [b.subarray(0, 70)];
  b = b.subarray(70);
  while (b.length) { out.push(concat([Uint8Array.of(0x20), b.subarray(0, 69)])); b = b.subarray(69); }
  const lines = [];
  for (const l of out) lines.push(l, Uint8Array.of(13, 10));
  return concat(lines);
}
const CRLF = Uint8Array.of(13, 10);

export async function jarSign(entries, key, name = "UPLOAD") {
  const main = te.encode("Manifest-Version: 1.0\r\nCreated-By: Html2ExeApk\r\n\r\n");
  const sections = [];
  for (const e of entries) {
    const d = b64(await sha256(e.data));
    sections.push(concat([mfLine("Name: " + e.name), mfLine("SHA-256-Digest: " + d), CRLF]));
  }
  const mf = concat([main, ...sections]);
  const sfParts = [
    te.encode("Signature-Version: 1.0\r\n"),
    mfLine("SHA-256-Digest-Manifest-Main-Attributes: " + b64(await sha256(main))),
    mfLine("SHA-256-Digest-Manifest: " + b64(await sha256(mf))),
    te.encode("Created-By: Html2ExeApk\r\n\r\n"),
  ];
  for (let i = 0; i < entries.length; i++) {
    sfParts.push(mfLine("Name: " + entries[i].name), mfLine("SHA-256-Digest: " + b64(await sha256(sections[i]))), CRLF);
  }
  const sf = concat(sfParts);
  const sig = new Uint8Array(await subtle.sign(RSA, key.privateKey, sf));
  const sha256Alg = SEQ(derOid(OID.sha256), NULL);
  const signerInfo = SEQ(derInt(Uint8Array.of(1)), SEQ(key.issuer, key.serial), sha256Alg,
    SEQ(derOid(OID.rsa), NULL), der(0x04, sig));
  const signedData = SEQ(derInt(Uint8Array.of(1)), SET(sha256Alg), SEQ(derOid(OID.data)), der(0xa0, key.cert), SET(signerInfo));
  const p7 = SEQ(derOid(OID.signedData), der(0xa0, signedData));
  return [
    { name: "META-INF/MANIFEST.MF", data: mf },
    { name: `META-INF/${name}.SF`, data: sf },
    { name: `META-INF/${name}.RSA`, data: p7 },
    ...entries,
  ];
}

// ------------------------------------------------------------------ Windows .exe
const COOKIE_MAGIC = [0x4d, 0x45, 0x49, 0x0c, 0x0b, 0x0a, 0x0b, 0x0e];

function splitPlayer(player) {
  const c = player.length - 88;
  for (let i = 0; i < 8; i++) if (player[c + i] !== COOKIE_MAGIC[i]) throw new Error("The player file is damaged.");
  const archiveLen = dview(player).getUint32(c + 8, false);
  const start = player.length - archiveLen;
  return { program: player.slice(0, start), archive: player.subarray(start) };
}

/** Replace the icon pictures inside the program part, in place. icons: {16: png, 32: png, 48: png, 256: png} */
export function patchExeIcons(pe, icons) {
  const dv = dview(pe);
  const peOff = dv.getUint32(0x3c, true);
  if (dv.getUint32(peOff, true) !== 0x00004550) throw new Error("Not a Windows program");
  const coff = peOff + 4, nsec = dv.getUint16(coff + 2, true), optSize = dv.getUint16(coff + 16, true);
  const opt = coff + 20, magic = dv.getUint16(opt, true);
  const rsrcRva = dv.getUint32(opt + (magic === 0x20b ? 112 : 96) + 2 * 8, true);
  const secs = [];
  for (let i = 0; i < nsec; i++) {
    const s = opt + optSize + 40 * i;
    secs.push({ va: dv.getUint32(s + 12, true), vsize: Math.max(dv.getUint32(s + 8, true), dv.getUint32(s + 16, true)), raw: dv.getUint32(s + 20, true) });
  }
  const rva2off = (rva) => { for (const s of secs) if (rva >= s.va && rva < s.va + s.vsize) return rva - s.va + s.raw; throw new Error("bad RVA"); };
  const base = rva2off(rsrcRva);
  const dir = (off) => {
    const n = dv.getUint16(off + 12, true) + dv.getUint16(off + 14, true);
    const out = [];
    for (let i = 0; i < n; i++) out.push({ id: dv.getUint32(off + 16 + 8 * i, true), ptr: dv.getUint32(off + 20 + 8 * i, true) });
    return out;
  };
  const leaf = (typeId, nameId) => {
    const t = dir(base).find((e) => e.id === typeId);
    if (!t) return null;
    const n = dir(base + (t.ptr & 0x7fffffff)).find((e) => e.id === nameId);
    if (!n) return null;
    const lang = dir(base + (n.ptr & 0x7fffffff))[0];
    const de = base + lang.ptr;
    return { entry: de, off: rva2off(dv.getUint32(de, true)), size: dv.getUint32(de + 4, true) };
  };
  const group = leaf(14, 1);
  if (!group) throw new Error("The player has no icon slots");
  const count = dv.getUint16(group.off + 4, true);
  for (let i = 0; i < count; i++) {
    const g = group.off + 6 + 14 * i;
    const size = pe[g] || 256;
    const png = icons[size];
    if (!png) continue;
    const slot = leaf(3, dv.getUint16(g + 12, true));
    const cap = slot.size; // the original player has every slot padded to its full capacity
    if (png.length > cap) throw new Error(`Icon picture ${size}px is too large`);
    pe.set(png, slot.off);
    pe.fill(0, slot.off + png.length, slot.off + cap);
    dv.setUint32(slot.entry + 4, png.length, true);
    dv.setUint32(g + 8, png.length, true);
  }
  return pe;
}

// ------------------------------------------------------------------ shared settings
/** Checks a website address typed by the visitor. Returns {url} or {error}. Adds https:// when missing. */
export function checkWebUrl(text) {
  let s = String(text || "").trim();
  if (!s) return { error: "Please type the website address, for example https://example.com" };
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = "https://" + s;
  let u;
  try { u = new URL(s); } catch { return { error: "That doesn't look like a website address. Example: https://example.com" }; }
  if (u.protocol !== "https:" && u.protocol !== "http:") return { error: "The address must start with https:// or http://" };
  if (!u.hostname || (!u.hostname.includes(".") && u.hostname !== "localhost")) return { error: "That doesn't look like a website address. Example: https://example.com" };
  if (u.username || u.password) return { error: "Please don't put a user name or password in the address." };
  return { url: u.href };
}

const isColor = (c) => /^#[0-9a-f]{6}$/i.test(c || "");
const LINKS = new Set(["browser", "app"]);

/**
 * files: [{path: "index.html", data: Uint8Array}], entry: path of the page to open
 * (or url: a website address instead of files). icons (optional): {16,32,48,256: png bytes}.
 * window: "normal" | "maximized" | "fullscreen". width/height, resizable, onTop, zoom, background, links.
 */
export async function buildExe({
  player, files = [], entry = "", url = "", name, window = "normal", icons = null, width = 1280, height = 800,
  resizable = true, onTop = false, zoom = false, background = "#ffffff", links = "browser", progress = () => {},
}) {
  progress("Preparing the Windows app…");
  if (url) {
    const c = checkWebUrl(url);
    if (c.error) throw new Error(c.error);
    url = c.url;
    files = [];
    entry = "";
  }
  const w = Math.round(Number(width)), h = Math.round(Number(height));
  if (!(w >= 320 && w <= 7680 && h >= 240 && h <= 4320)) throw new Error("The window size must be between 320×240 and 7680×4320.");
  const { program, archive } = splitPlayer(player);
  if (icons) patchExeIcons(program, icons);
  progress(url ? "Setting up the website app…" : "Packing your page…");
  const m = {
    name, entry, window, width: w, height: h, resizable: !!resizable, onTop: !!onTop, zoom: !!zoom,
    background: isColor(background) ? background : "#ffffff", links: LINKS.has(links) ? links : "browser",
  };
  if (url) m.url = url;
  const manifest = te.encode(JSON.stringify(m));
  const payload = await writeZip([...files.map((f) => ({ name: f.path, data: f.data })), { name: "__h2e_manifest.json", data: manifest }]);
  const trailer = concat([te.encode("H2EXTRLR"), u64le(payload.length)]);
  return concat([program, payload, trailer, archive]);
}

// ------------------------------------------------------------------ Android .apk / .aab
export function suggestAppId(name) {
  let slug = (name.toLowerCase().match(/[a-z0-9]+/g) || []).join("").slice(0, 40) || "app";
  if (!/^[a-z]/.test(slug)) slug = "app" + slug;
  return "com.h2e." + slug;
}

export function checkAppId(id) {
  if (!/^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+$/.test(id || ""))
    return "The App ID must look like com.yourname.myapp (letters and numbers, parts joined by dots, each part starting with a letter).";
  if (/^com\.example/i.test(id) || id === PH.package) return "Please choose another App ID (com.example… is not allowed on Google Play).";
  return null;
}

function pageEntries(files, prefix, config) {
  const out = files.map((f) => ({
    name: prefix + "assets/www/" + f.path, data: f.data,
    store: STORE_EXT.has((f.path.split(".").pop() || "").toLowerCase()),
  }));
  out.push({ name: prefix + "assets/h2e.json", data: te.encode(JSON.stringify(config)) });
  return out;
}

function iconFor(path, icons) {
  if (!icons) return null;
  const m = ICON_RE.exec(path);
  return m && m[1] in ANDROID_DENSITY ? icons[`${m[1]}/${m[2]}`] || null : null;
}

function androidCommon(o) {
  const err = checkAppId(o.appId);
  if (err) throw new Error(err);
  const vc = Number(o.versionCode);
  if (!Number.isInteger(vc) || vc < 1 || vc > 2100000000) throw new Error("The version number must be a whole number, 1 or more.");
  const replace = new Map([[PH.package, o.appId], [PH.label, o.name], [PH.versionName, (o.versionName || String(vc)).trim()]]);
  const config = {
    entry: o.entry || "index.html", orientation: o.orientation || "auto", fullscreen: o.fullscreen !== false,
    keepScreenOn: !!o.keepScreenOn, background: isColor(o.background) ? o.background : "#000000",
    zoom: !!o.zoom, links: LINKS.has(o.links) ? o.links : "browser",
  };
  let files = o.files || [];
  if (o.url) {
    const c = checkWebUrl(o.url);
    if (c.error) throw new Error(c.error);
    config.url = c.url;
    files = [];
  }
  return { vc, replace, config, files };
}

/**
 * o: {template, files, entry (or url), name, appId, versionCode, versionName, orientation, fullscreen,
 *     keepScreenOn, zoom, background, links, icons, key}
 */
export async function buildApk(o) {
  const { vc, replace, config, files } = androidCommon(o);
  (o.progress || (() => {}))("Building the Android app (.apk)…");
  const tpl = await readZip(o.template);
  const entries = [];
  for (const e of tpl) {
    let data = e.data;
    if (e.name === "AndroidManifest.xml") data = patchAxml(data, replace, vc);
    else data = iconFor(e.name, o.icons) || data;
    entries.push({ name: e.name, data, store: e.name === "resources.arsc" || e.name.endsWith(".png") });
  }
  const all = [entries[0], ...pageEntries(files, "", config), ...entries.slice(1)];
  (o.progress || (() => {}))("Signing the .apk…");
  return signApkV2(await writeZip(all, { align: true }), o.key);
}

export async function buildAab(o) {
  const { vc, replace, config, files } = androidCommon(o);
  (o.progress || (() => {}))("Building the Google Play bundle (.aab)…");
  const tpl = await readZip(o.template);
  const entries = [];
  for (const e of tpl) {
    let data = e.data;
    if (e.name === "base/manifest/AndroidManifest.xml") data = patchProtoManifest(data, replace, vc);
    else data = iconFor(e.name, o.icons) || data;
    entries.push({ name: e.name, data, store: e.name.endsWith(".png") });
  }
  entries.push(...pageEntries(files, "base/", config));
  (o.progress || (() => {}))("Signing the .aab…");
  return writeZip(await jarSign(entries, o.key));
}
