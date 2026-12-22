// Oppgjort AI – innlogging. Ruter: /api/auth/start og verify (engangskode på e-post),
// /api/auth/password (felles testpassord) og /api/auth/logout.
// Miljøvariabler: SESSION_SECRET, RESEND_API_KEY, MAIL_FROM (f.eks. "Oppgjort AI <kode@dittdomene.no>"), TEST_PASSWORD.
// Bindinger: KV (engangskoder) og QUOTA (atomiske tellere for innloggingsforsøk).
import {
  json, normEmail, emailKey, makeSession, sessionCookie, sameOrigin, codeHash, same, newCode,
  kvGet, kvPut, SESSION_DAYS, TEST_DAYS, TESTER, pwHash, limiter,
} from "../../../lib/core.js";

const CODE_MINUTES = 10;
const MAX_TRIES = 5;
const PW_MAX_PER_IP = 10; // passordforsøk per IP-adresse per time
const PW_MAX_ALL = 200; // passordforsøk totalt per time, mot gjetting fra mange adresser

const mailHtml = (code) => `<div style="font-family:Arial,sans-serif;max-width:420px">
<p>Koden din til Oppgjort AI er:</p>
<p style="font-size:32px;font-weight:bold;letter-spacing:6px;margin:16px 0">${code}</p>
<p>Den gjelder i ${CODE_MINUTES} minutter og kan bare brukes én gang.</p>
<p style="color:#666;font-size:13px">Har du ikke bedt om denne koden, kan du se bort fra e-posten.</p></div>`;

export async function onRequest({ request: req, env, params }) {
  const action = String(params.action || "");
  if (!env.SESSION_SECRET || !env.KV || !env.QUOTA) return json({ error: "not_configured" }, 503);

  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  if (!sameOrigin(req)) return json({ error: "forbidden" }, 403);

  if (action === "logout") return json({ ok: true }, 200, { "Set-Cookie": sessionCookie("", 0) });

  let body;
  try { body = await req.json(); } catch { return json({ error: "bad_request" }, 400); }

  // Testpassord: felles passord som gir tilgang til AI-lesing for testere.
  if (action === "password") {
    if (!env.TEST_PASSWORD) return json({ error: "not_configured" }, 503);
    const ip = req.headers.get("cf-connecting-ip") || "ukjent";
    let a, all;
    try {
      a = await limiter(env, "pw:" + (await emailKey(env, ip))).attempt(PW_MAX_PER_IP, 3_600_000);
      all = a.ok ? await limiter(env, "pw:alle").attempt(PW_MAX_ALL, 3_600_000) : null;
    } catch {
      return json({ error: "not_configured" }, 503);
    }
    if (!a.ok || !all.ok) return json({ error: "too_many_tries" }, 429);
    const pw = String(body?.password || "").slice(0, 200);
    if (!pw || !same(await pwHash(env, pw), await pwHash(env, env.TEST_PASSWORD))) {
      return json({ error: "wrong_password", left: a.left }, 400);
    }
    return json({ ok: true, email: TESTER }, 200, { "Set-Cookie": sessionCookie(await makeSession(env, TESTER), TEST_DAYS * 86400) });
  }

  if (!env.RESEND_API_KEY || !env.MAIL_FROM) return json({ error: "not_configured" }, 503);
  const email = normEmail(body?.email);
  if (!email) return json({ error: "bad_email" }, 400);
  const key = "code:" + (await emailKey(env, email));
  const now = Date.now();

  if (action === "start") {
    const prev = await kvGet(env, key);
    const sent = (prev?.sent || []).filter((t) => now - t < 3_600_000);
    if (sent.length && now - sent[sent.length - 1] < 30_000) return json({ error: "wait" }, 429);
    if (sent.length >= 5) return json({ error: "too_many" }, 429);
    const code = newCode();
    try { await limiter(env, "verify:" + key).resetAttempts(); } catch {}
    await kvPut(env, key, { h: await codeHash(env, email, code), x: now + CODE_MINUTES * 60_000, sent: [...sent, now] }, 3600);
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: env.MAIL_FROM,
        to: [email],
        subject: `${code} er koden din til Oppgjort AI`,
        text: `Koden din til Oppgjort AI er ${code}\n\nDen gjelder i ${CODE_MINUTES} minutter og kan bare brukes én gang.\nHar du ikke bedt om denne koden, kan du se bort fra e-posten.`,
        html: mailHtml(code),
      }),
    }).catch(() => null);
    if (!r || !r.ok) return json({ error: "mail_failed" }, 502);
    return json({ ok: true });
  }

  if (action === "verify") {
    const code = String(body?.code || "").replace(/\D/g, "");
    if (code.length !== 6) return json({ error: "wrong_code" }, 400);
    const rec = await kvGet(env, key);
    if (!rec || !rec.h || rec.x < now) return json({ error: "expired" }, 400);
    // Atomisk teller: høyst MAX_TRIES forsøk per kode, også ved mange samtidige forsøk
    let a;
    try { a = await limiter(env, "verify:" + key).attempt(MAX_TRIES, CODE_MINUTES * 60_000); } catch { return json({ error: "not_configured" }, 503); }
    if (!a.ok) return json({ error: "too_many_tries" }, 429);
    if (!same(rec.h, await codeHash(env, email, code))) return json({ error: "wrong_code", left: a.left }, 400);
    await kvPut(env, key, { sent: rec.sent || [] }, 3600); // koden kan ikke brukes igjen
    return json({ ok: true, email }, 200, { "Set-Cookie": sessionCookie(await makeSession(env, email), SESSION_DAYS * 86400) });
  }

  return json({ error: "not_found" }, 404);
}
