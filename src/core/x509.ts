/**
 * Just enough X.509 to show who a certificate is for, who issued it and when it expires.
 * Reads the DER structure directly; no signature checking, no extensions.
 */

export interface CertInfo {
  subject: string;
  issuer: string;
  /** Common name, or the organisation when there is none. */
  subjectName: string;
  issuerName: string;
  notBefore: string;
  notAfter: string;
  selfSigned: boolean;
  /** Bytes of the encoded certificate. */
  size: number;
}

interface Tlv {
  tag: number;
  start: number; // offset of content
  end: number; // end of content
}

function readTlv(der: Uint8Array, at: number): Tlv {
  const tag = der[at];
  let len = der[at + 1];
  let p = at + 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n === 0 || n > 4) throw new Error('unsupported DER length');
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + der[p++];
  }
  if (p + len > der.length) throw new Error('DER runs past the end');
  return { tag, start: p, end: p + len };
}

function children(der: Uint8Array, parent: Tlv): Tlv[] {
  const out: Tlv[] = [];
  let p = parent.start;
  while (p < parent.end) {
    const t = readTlv(der, p);
    out.push(t);
    p = t.end;
  }
  return out;
}

const OID_NAMES: Record<string, string> = {
  '2.5.4.3': 'CN',
  '2.5.4.6': 'C',
  '2.5.4.7': 'L',
  '2.5.4.8': 'ST',
  '2.5.4.10': 'O',
  '2.5.4.11': 'OU',
};

function oid(der: Uint8Array, t: Tlv): string {
  const parts: number[] = [];
  let v = 0;
  for (let i = t.start; i < t.end; i++) {
    v = v * 128 + (der[i] & 0x7f);
    if (!(der[i] & 0x80)) {
      if (parts.length === 0) {
        parts.push(Math.min(2, Math.floor(v / 40)), v - 40 * Math.min(2, Math.floor(v / 40)));
      } else {
        parts.push(v);
      }
      v = 0;
    }
  }
  return parts.join('.');
}

function text(der: Uint8Array, t: Tlv): string {
  const bytes = der.subarray(t.start, t.end);
  // BMPString is UTF-16BE; everything else in practice decodes as UTF-8.
  if (t.tag === 0x1e) {
    let s = '';
    for (let i = 0; i + 1 < bytes.length; i += 2) s += String.fromCharCode(bytes[i] * 256 + bytes[i + 1]);
    return s;
  }
  return new TextDecoder().decode(bytes);
}

function name(der: Uint8Array, t: Tlv): { full: string; short: string } {
  const parts: string[] = [];
  let cn = '';
  let org = '';
  for (const set of children(der, t)) {
    for (const seq of children(der, set)) {
      const [o, v] = children(der, seq);
      if (!o || !v) continue;
      const key = OID_NAMES[oid(der, o)];
      if (!key) continue;
      const val = text(der, v);
      parts.push(`${key}=${val}`);
      if (key === 'CN') cn = val;
      if (key === 'O') org = val;
    }
  }
  return { full: parts.join(', '), short: cn || org || parts[0] || '' };
}

function time(der: Uint8Array, t: Tlv): string {
  const s = text(der, t);
  // UTCTime YYMMDDHHMMSSZ, GeneralizedTime YYYYMMDDHHMMSSZ
  const m = t.tag === 0x17 ? /^(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)?Z$/.exec(s) : /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)?/.exec(s);
  if (!m) return s;
  const year = t.tag === 0x17 ? (Number(m[1]) >= 50 ? 1900 : 2000) + Number(m[1]) : Number(m[1]);
  return `${year}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6] ?? '00'}Z`;
}

export function pemToDer(pem: string): Uint8Array {
  const b64 = pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function parseCertificate(pem: string): CertInfo | null {
  try {
    const der = pemToDer(pem);
    const cert = readTlv(der, 0);
    const [tbs] = children(der, cert);
    const fields = children(der, tbs);
    // version is an optional [0] wrapper in front of the serial number.
    const o = fields[0].tag === 0xa0 ? 1 : 0;
    const issuer = name(der, fields[o + 2]);
    const validity = children(der, fields[o + 3]);
    const subject = name(der, fields[o + 4]);
    return {
      subject: subject.full,
      issuer: issuer.full,
      subjectName: subject.short,
      issuerName: issuer.short,
      notBefore: time(der, validity[0]),
      notAfter: time(der, validity[1]),
      selfSigned: subject.full === issuer.full,
      size: der.length,
    };
  } catch {
    return null;
  }
}
