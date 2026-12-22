// Oppgjort AI – kjøp av AI-lesinger med Vipps (Vipps MobilePay ePayment API).
// Ruter: POST /api/pay/start { plan } → { url } (send brukeren dit)
//        POST /api/pay/check { ref } → { state: "paid" | "pending" | "failed", left, exp }
// Miljøvariabler: VIPPS_CLIENT_ID, VIPPS_CLIENT_SECRET, VIPPS_SUBSCRIPTION_KEY, VIPPS_MSN (alle Secret),
// valgfritt VIPPS_ENV=test for Vipps sitt testmiljø. Brukeren må være logget inn (ikke som tester).
// Flyt: opprett betaling → brukeren godkjenner i Vipps → vi sjekker status, trekker beløpet (capture)
// og gir lesingene. Lesingene gis bare én gang per kjøp, selv om sjekken kjøres flere ganger.
import { json, readSession, emailKey, sameOrigin, TESTER } from "../../lib/core.js";

// Pakkene. Prisen er i øre. Serveren bestemmer alltid pris og antall, aldri nettsiden.
export const PLANS = {
  sesong: { name: "Skattesesong", price: 9900, n: 500 },
  pluss: { name: "Skattesesong Pluss", price: 19900, n: 2000 },
  pafyll: { name: "200 ekstra AI-lesinger", price: 2900, n: 200 },
};
export const FREE_READS = 20;
// Lesinger gjelder til og med 31. desember året etter (kl. 23.59 norsk tid, som er 22.59 UTC om vinteren)
export const expiry = (t = Date.now()) => Date.UTC(new Date(t).getUTCFullYear() + 1, 11, 31, 22, 59, 59);
export const payReady = (env) => !!(env.VIPPS_CLIENT_ID && env.VIPPS_CLIENT_SECRET && env.VIPPS_SUBSCRIPTION_KEY && env.VIPPS_MSN);
export const counter = async (env, email) => env.QUOTA.get(env.QUOTA.idFromName(await emailKey(env, email)));

const base = (env) => (env.VIPPS_ENV === "test" ? "https://apitest.vipps.no" : "https://api.vipps.no");
const SYS = { "Vipps-System-Name": "oppgjort-ai", "Vipps-System-Version": "1.0", "Vipps-System-Plugin-Name": "oppgjort-ai", "Vipps-System-Plugin-Version": "1.0" };
const REF = /^oppgjort-[a-z0-9]{20}$/;

let tok = null; // tilgangsnøkkel fra Vipps, gjenbrukes til den nesten er utløpt
async function token(env) {
  if (tok && tok.base === base(env) && tok.exp > Date.now() + 60_000) return tok.t;
  const r = await fetch(`${base(env)}/accesstoken/get`, {
    method: "POST",
    headers: { "Content-Type": "application/json", client_id: env.VIPPS_CLIENT_ID, client_secret: env.VIPPS_CLIENT_SECRET, "Ocp-Apim-Subscription-Key": env.VIPPS_SUBSCRIPTION_KEY, "Merchant-Serial-Number": env.VIPPS_MSN, ...SYS },
  });
  if (!r.ok) throw new Error("vipps_token");
  const j = await r.json();
  tok = { t: j.access_token, exp: Date.now() + (+j.expires_in || 3600) * 1000, base: base(env) };
  return tok.t;
}
async function vipps(env, path, { method = "GET", body, idem } = {}) {
  const h = { Authorization: `Bearer ${await token(env)}`, "Ocp-Apim-Subscription-Key": env.VIPPS_SUBSCRIPTION_KEY, "Merchant-Serial-Number": env.VIPPS_MSN, ...SYS };
  if (body) h["Content-Type"] = "application/json";
  if (idem) h["Idempotency-Key"] = idem;
  return fetch(base(env) + path, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
}

// Fullfør et kjøp hvis brukeren har godkjent det i Vipps. Trygg å kalle så mange ganger man vil.
export async function settle(env, q, ref) {
  const o = await q.getOrder(ref);
  if (!o) return { state: "unknown" };
  if (o.state === "paid" || o.state === "failed") return { state: o.state };
  const r = await vipps(env, `/epayment/v1/payments/${encodeURIComponent(ref)}`);
  if (!r.ok) return { state: "pending" };
  const p = await r.json();
  if (["ABORTED", "EXPIRED", "TERMINATED"].includes(p.state)) { await q.setOrderState(ref, "failed"); return { state: "failed", reason: p.state }; }
  if (p.state !== "AUTHORIZED" || p.amount?.value !== o.price) return { state: "pending" };
  const captured = p.aggregate?.capturedAmount?.value || 0;
  if (captured < o.price) {
    const c = await vipps(env, `/epayment/v1/payments/${encodeURIComponent(ref)}/capture`, {
      method: "POST", idem: `${ref}-capture`, body: { modificationAmount: { currency: "NOK", value: o.price - captured } },
    });
    if (!c.ok) return { state: "pending" };
  }
  return { state: "paid", ...(await q.credit(ref)) };
}

// Ventende kjøp der brukeren lukket nettleseren før de kom tilbake: fullføres ved neste besøk
export async function settlePending(env, q) {
  if (!payReady(env)) return;
  for (const ref of (await q.pendingOrders(2 * 86400_000)).slice(0, 3)) {
    try { await settle(env, q, ref); } catch {}
  }
}

export async function onRequest({ request: req, env, params }) {
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  if (!sameOrigin(req)) return json({ error: "forbidden" }, 403);
  if (!payReady(env) || !env.QUOTA || !env.SESSION_SECRET) return json({ error: "not_configured" }, 503);
  const email = await readSession(env, req);
  if (!email) return json({ error: "login_required" }, 401);
  if (email === TESTER) return json({ error: "tester" }, 403);
  let body;
  try { body = await req.json(); } catch { return json({ error: "bad_request" }, 400); }
  const q = await counter(env, email);

  if (params.action === "start") {
    const plan = PLANS[body?.plan];
    if (!plan) return json({ error: "bad_request" }, 400);
    const profile = await q.getProfile();
    if (!profile) return json({ error: "profile_required" }, 403);
    const rnd = [...crypto.getRandomValues(new Uint8Array(20))].map((b) => "abcdefghijklmnopqrstuvwxyz0123456789"[b % 36]).join("");
    const ref = `oppgjort-${rnd}`;
    const url = new URL(req.url);
    await q.addOrder(ref, { plan: body.plan, price: plan.price, n: plan.n, exp: expiry(), state: "created", t: Date.now(), buyer: profile });
    let r;
    try {
      r = await vipps(env, "/epayment/v1/payments", {
        method: "POST", idem: ref,
        body: {
          amount: { currency: "NOK", value: plan.price },
          paymentMethod: { type: "WALLET" },
          reference: ref,
          returnUrl: `${url.origin}/?betaling=${ref}`,
          userFlow: "WEB_REDIRECT",
          paymentDescription: `${plan.name} – Oppgjort AI`,
        },
      });
    } catch { r = null; }
    if (!r || !r.ok) { await q.setOrderState(ref, "failed"); return json({ error: "vipps_error" }, 502); }
    const j = await r.json();
    if (!j.redirectUrl) { await q.setOrderState(ref, "failed"); return json({ error: "vipps_error" }, 502); }
    return json({ url: j.redirectUrl, ref });
  }

  if (params.action === "check") {
    const ref = String(body?.ref || "");
    if (!REF.test(ref)) return json({ error: "bad_request" }, 400);
    try {
      const res = await settle(env, q, ref);
      const bal = await q.balance(FREE_READS, expiry());
      return json({ ...res, left: bal.left, exp: bal.exp });
    } catch {
      return json({ state: "pending" });
    }
  }
  return json({ error: "not_found" }, 404);
}
