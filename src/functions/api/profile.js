// Oppgjort AI – registrering: privat eller bedrift. Rute: POST /api/profile
// Privat: fornavn, etternavn. Bedrift: firmanavn, organisasjonsnummer og kontaktperson (fornavn, etternavn).
// Lagres i brukerens teller (Durable Object). Kreves før AI-lesing og kjøp. Testere trenger ikke profil.
import { json, readSession, sameOrigin, TESTER } from "../../lib/core.js";
import { counter } from "./pay.js";

const clean = (v, max) => String(v ?? "").replace(/[\u0000-\u001f\u007f<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
// Organisasjonsnummer: 9 siffer med kontrollsiffer (modulus 11)
export function validOrgnr(v) {
  const s = String(v || "").replace(/\s/g, "");
  if (!/^\d{9}$/.test(s)) return null;
  const w = [3, 2, 7, 6, 5, 4, 3, 2];
  let k = 11 - (w.reduce((a, x, i) => a + x * +s[i], 0) % 11);
  if (k === 11) k = 0;
  return k === 10 || k !== +s[8] ? null : s;
}
export function readProfile(b) {
  const type = b?.type === "bedrift" ? "bedrift" : b?.type === "privat" ? "privat" : null;
  if (!type) return { error: "type" };
  const fornavn = clean(b.fornavn, 60), etternavn = clean(b.etternavn, 60);
  if (!fornavn) return { error: "fornavn" };
  if (!etternavn) return { error: "etternavn" };
  if (type === "privat") return { p: { type, fornavn, etternavn } };
  const firma = clean(b.firma, 100), orgnr = validOrgnr(b.orgnr);
  if (firma.length < 2) return { error: "firma" };
  if (!orgnr) return { error: "orgnr" };
  return { p: { type, firma, orgnr, fornavn, etternavn } };
}

export async function onRequest({ request: req, env }) {
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  if (!sameOrigin(req)) return json({ error: "forbidden" }, 403);
  if (!env.QUOTA || !env.SESSION_SECRET) return json({ error: "not_configured" }, 503);
  const email = await readSession(env, req);
  if (!email) return json({ error: "login_required" }, 401);
  if (email === TESTER) return json({ error: "tester" }, 403);
  let body;
  try { body = await req.json(); } catch { return json({ error: "bad_request" }, 400); }
  const r = readProfile(body);
  if (r.error) return json({ error: "invalid", field: r.error }, 400);
  const q = await counter(env, email);
  const old = await q.getProfile();
  return json({ ok: true, profile: await q.setProfile({ ...r.p, t: old?.t || Date.now(), updated: Date.now() }) });
}
