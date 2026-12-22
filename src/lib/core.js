// Oppgjort AI – felles hjelpefunksjoner for Cloudflare Workers (Web Crypto, ingen avhengigheter).
// Krever: KV-binding som heter KV, og hemmeligheten SESSION_SECRET.
const enc = new TextEncoder();

export const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });

const b64u = (buf) => {
  let s = "";
  const a = new Uint8Array(buf);
  for (let i = 0; i < a.length; i++) s += String.fromCharCode(a[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const fromB64u = (s) => {
  s = s.replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  return new TextDecoder().decode(Uint8Array.from(atob(s), (c) => c.charCodeAt(0)));
};
async function hmac(secret, data) {
  const k = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64u(await crypto.subtle.sign("HMAC", k, enc.encode(data)));
}
async function sha256hex(data) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(data)));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}
// Sammenligning med konstant tid
export function same(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

export const normEmail = (e) => {
  e = String(e || "").trim().toLowerCase();
  return e.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) ? e : null;
};
// Nøkkel for lagring: e-posten lagres ikke i klartekst
export const emailKey = async (env, e) => (await sha256hex(env.SESSION_SECRET + "|" + e)).slice(0, 40);

export const SESSION_DAYS = 30;
// Felles innlogging for testere med passord (TEST_PASSWORD). Deler én månedskvote (TEST_LIMIT).
export const TESTER = "Testbruker";
export const pwHash = (env, pw) => hmac(env.SESSION_SECRET, "pw|" + pw);
export const TEST_DAYS = 7;
// Testerøkter er knyttet til passordet: byttes TEST_PASSWORD, blir alle testere logget ut.
const pwTag = async (env) => (await hmac(env.SESSION_SECRET, "tag|" + (env.TEST_PASSWORD || ""))).slice(0, 12);
export async function makeSession(env, email) {
  const t = email === TESTER;
  const d = { e: email, x: Date.now() + (t ? TEST_DAYS : SESSION_DAYS) * 864e5 };
  if (t) d.v = await pwTag(env);
  const p = b64u(enc.encode(JSON.stringify(d)));
  return p + "." + (await hmac(env.SESSION_SECRET, p));
}
export async function readSession(env, req) {
  if (!env.SESSION_SECRET) return null;
  const m = /(?:^|;\s*)kvm_s=([^;]+)/.exec(req.headers.get("cookie") || "");
  if (!m) return null;
  const [p, s] = m[1].split(".");
  if (!p || !s || !same(await hmac(env.SESSION_SECRET, p), s)) return null;
  try {
    const d = JSON.parse(fromB64u(p));
    if (!(d.x > Date.now())) return null;
    if (d.e === TESTER) return env.TEST_PASSWORD && d.v === (await pwTag(env)) ? TESTER : null;
    return normEmail(d.e) ? d.e : null;
  } catch {
    return null;
  }
}
export const sessionCookie = (value, maxAge) =>
  `kvm_s=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;

export const sameOrigin = (req) => {
  const o = req.headers.get("origin");
  return !o || o === new URL(req.url).origin;
};
export const codeHash = (env, email, code) => hmac(env.SESSION_SECRET, email + "|" + code);
export function newCode() {
  const a = new Uint32Array(1);
  let v;
  do { crypto.getRandomValues(a); v = a[0]; } while (v >= 4_294_000_000); // jevn fordeling
  return String(v % 1_000_000).padStart(6, "0");
}
export const month = () => new Date().toISOString().slice(0, 7);
// Atomisk teller for innloggingsforsøk (se quota.js)
export const limiter = (env, name) => env.QUOTA.get(env.QUOTA.idFromName("lim:" + name));
export const kvGet = (env, key) => env.KV.get(key, { type: "json" });
export const kvPut = (env, key, value, ttlSeconds) =>
  env.KV.put(key, JSON.stringify(value), ttlSeconds ? { expirationTtl: Math.max(60, ttlSeconds) } : undefined);
