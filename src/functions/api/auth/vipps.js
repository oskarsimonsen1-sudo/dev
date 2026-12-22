// Oppgjort AI – innlogging med Vipps (Vipps MobilePay Login, OpenID Connect).
// Ruter: GET /api/auth/vipps (sender brukeren til Vipps) og GET /api/auth/vipps/callback (Vipps sender tilbake hit).
// Miljøvariabler: VIPPS_CLIENT_ID, VIPPS_CLIENT_SECRET (Secret), valgfritt VIPPS_ENV=test for testmiljøet,
// VIPPS_SUBSCRIPTION_KEY og VIPPS_MSN (sendes med til brukerinfo hvis de er satt). Krever også SESSION_SECRET.
// Brukeren logges inn med den bekreftede e-postadressen fra Vipps, så kvoten er den samme som ved innlogging med kode.
import { normEmail, makeSession, sessionCookie, SESSION_DAYS } from "../../../lib/core.js";
import { counter } from "../pay.js";

const enc = new TextEncoder();
const base = (env) => (env.VIPPS_ENV === "test" ? "https://apitest.vipps.no" : "https://api.vipps.no");
const STATE_COOKIE = "oa_vst";
const STATE_MINUTES = 10;

const b64u = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
async function sign(secret, data) {
  const k = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64u(new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(data))));
}
const same = (a, b) => {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
};
const cookie = (name, value, maxAge) => `${name}=${value}; Path=/api/auth/vipps; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
const readCookie = (req, name) => (new RegExp(`(?:^|;\\s*)${name}=([^;]+)`).exec(req.headers.get("cookie") || "") || [])[1];
// Tilbake til nettsiden med et resultat. Nettsiden leser ?innlogging=... og fjerner det fra adressen.
const back = (url, result, headers = []) => {
  const h = new Headers({ Location: `${url.origin}/?innlogging=${result}`, "cache-control": "no-store" });
  for (const c of headers) h.append("Set-Cookie", c);
  return new Response(null, { status: 302, headers: h });
};

export async function onRequest({ request: req, env }) {
  const url = new URL(req.url);
  if (req.method !== "GET") return new Response("Method not allowed", { status: 405 });
  if (!env.VIPPS_CLIENT_ID || !env.VIPPS_CLIENT_SECRET || !env.SESSION_SECRET) return back(url, "ikke-satt-opp");
  const redirectUri = `${url.origin}/api/auth/vipps/callback`;

  // Steg 1: send brukeren til Vipps. «state» er et tilfeldig tall i en signert informasjonskapsel,
  // så bare innlogginger som startet her, blir godtatt når brukeren kommer tilbake.
  if (url.pathname === "/api/auth/vipps") {
    const state = b64u(crypto.getRandomValues(new Uint8Array(24)));
    const exp = Date.now() + STATE_MINUTES * 60_000;
    const val = `${state}.${exp}.${await sign(env.SESSION_SECRET, `vipps|${state}|${exp}`)}`;
    const auth = new URL(`${base(env)}/access-management-1.0/access/oauth2/auth`);
    auth.search = new URLSearchParams({ client_id: env.VIPPS_CLIENT_ID, response_type: "code", scope: "openid email name", state, redirect_uri: redirectUri }).toString();
    return new Response(null, { status: 302, headers: { Location: auth.toString(), "Set-Cookie": cookie(STATE_COOKIE, val, STATE_MINUTES * 60), "cache-control": "no-store" } });
  }

  // Steg 2: Vipps sender brukeren tilbake med en engangskode.
  if (url.pathname !== "/api/auth/vipps/callback") return new Response("Not found", { status: 404 });
  const clear = cookie(STATE_COOKIE, "", 0);
  if (url.searchParams.get("error")) return back(url, url.searchParams.get("error") === "access_denied" ? "avbrutt" : "feil", [clear]);
  const code = url.searchParams.get("code"), state = url.searchParams.get("state");
  const [cs, ce, sig] = String(readCookie(req, STATE_COOKIE) || "").split(".");
  if (!code || !state || !cs || !same(cs, state) || !(+ce > Date.now()) || !same(sig, await sign(env.SESSION_SECRET, `vipps|${cs}|${ce}`))) {
    return back(url, "utlopt", [clear]);
  }

  try {
    const tr = await fetch(`${base(env)}/access-management-1.0/access/oauth2/token`, {
      method: "POST",
      headers: { Authorization: "Basic " + btoa(`${env.VIPPS_CLIENT_ID}:${env.VIPPS_CLIENT_SECRET}`), "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirectUri }).toString(),
    });
    if (!tr.ok) return back(url, "feil", [clear]);
    const tok = await tr.json();
    const h = { Authorization: `Bearer ${tok.access_token}` };
    if (env.VIPPS_SUBSCRIPTION_KEY) h["Ocp-Apim-Subscription-Key"] = env.VIPPS_SUBSCRIPTION_KEY;
    if (env.VIPPS_MSN) h["Merchant-Serial-Number"] = env.VIPPS_MSN;
    const ur = await fetch(`${base(env)}/vipps-userinfo-api/userinfo`, { headers: h });
    if (!ur.ok) return back(url, "feil", [clear]);
    const info = await ur.json();
    const email = normEmail(info.email);
    // Bare bekreftet e-post godtas, så ingen kan logge inn som en annen og bruke kvoten deres
    if (!email || info.email_verified !== true) return back(url, "ingen-epost", [clear]);
    // Navnet fra Vipps fyller ut registreringen (brukeren velger selv privat eller bedrift)
    if (env.QUOTA && (info.given_name || info.family_name)) {
      try { const q = await counter(env, email); if (!(await q.getProfile())) await q.setPrefill({ fornavn: String(info.given_name || "").slice(0, 60), etternavn: String(info.family_name || "").slice(0, 60) }); } catch {}
    }
    return back(url, "ok", [clear, sessionCookie(await makeSession(env, email), SESSION_DAYS * 86400)]);
  } catch {
    return back(url, "feil", [clear]);
  }
}
