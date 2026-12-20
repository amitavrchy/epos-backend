import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

/** Password / PIN hashing with scrypt (no native dependencies). Format: scrypt$N$salt$hash */
export function hashSecret(secret: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(secret, salt, 32, { N: 16384, r: 8, p: 1 });
  return 'scrypt$16384$' + salt.toString('base64url') + '$' + hash.toString('base64url');
}

export function verifySecret(secret: string, stored: string): boolean {
  const [alg, n, saltB64, hashB64] = stored.split('$');
  if (alg !== 'scrypt' || !saltB64 || !hashB64) return false;
  const expected = Buffer.from(hashB64, 'base64url');
  const actual = scryptSync(secret, Buffer.from(saltB64, 'base64url'), expected.length, { N: Number(n), r: 8, p: 1 });
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** Minimal HS256 JWT (RFC 7519) implementation. */
export interface JwtPayload {
  sub: string;
  typ: 'user' | 'staff' | 'device' | 'refresh';
  bid: string;
  did?: string;
  lid?: string;
  iat?: number;
  exp?: number;
  [key: string]: unknown;
}

const b64 = (v: string | Buffer) => Buffer.from(v).toString('base64url');

export function signJwt(payload: JwtPayload, secret: string, ttlSec: number): string {
  const now = Math.floor(Date.now() / 1000);
  const header = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64(JSON.stringify({ ...payload, iat: now, exp: now + ttlSec }));
  const sig = createHmac('sha256', secret).update(header + '.' + body).digest('base64url');
  return header + '.' + body + '.' + sig;
}

export function verifyJwt(token: string, secret: string): JwtPayload | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, body, sig] = parts;
  const expected = createHmac('sha256', secret).update(header + '.' + body).digest();
  const given = Buffer.from(sig, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const h = JSON.parse(Buffer.from(header, 'base64url').toString()) as { alg?: string };
    if (h.alg !== 'HS256') return null;
    const p = JSON.parse(Buffer.from(body, 'base64url').toString()) as JwtPayload;
    if (typeof p.exp !== 'number' || p.exp < Math.floor(Date.now() / 1000)) return null;
    return p;
  } catch {
    return null;
  }
}

export function jwtSecret(): string {
  const s = process.env.JWT_SECRET;
  if (s && s.length >= 16) return s;
  if (process.env.NODE_ENV === 'production') throw new Error('JWT_SECRET must be set (16+ chars) in production');
  return 'dev-only-insecure-jwt-secret-change-me';
}

export function randomKey(bytes = 12): string {
  return randomBytes(bytes).toString('hex').toUpperCase();
}
