// Oppgjort AI – inngang for Cloudflare Workers.
// Sender /api/ai, /api/auth/..., /api/auth/vipps og /api/pay/... til serverfunksjonene. Alt annet (nettsiden) serveres fra mappen public.
import { onRequest as ai } from "./functions/api/ai.js";
import { onRequest as auth } from "./functions/api/auth/[action].js";
import { onRequest as vipps } from "./functions/api/auth/vipps.js";
import { onRequest as pay } from "./functions/api/pay.js";
import { onRequest as profile } from "./functions/api/profile.js";
import { json } from "./lib/core.js";
export { Quota } from "./quota.js";

export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    try {
      if (pathname === "/api/ai") return await ai({ request, env, ctx, params: {} });
      if (pathname === "/api/profile") return await profile({ request, env, ctx });
      const pm = pathname.match(/^\/api\/pay\/(start|check)$/);
      if (pm) return await pay({ request, env, ctx, params: { action: pm[1] } });
      if (pathname === "/api/auth/vipps" || pathname === "/api/auth/vipps/callback") return await vipps({ request, env, ctx });
      const m = pathname.match(/^\/api\/auth\/([a-z]+)$/);
      if (m) return await auth({ request, env, ctx, params: { action: m[1] } });
      if (pathname.startsWith("/api/")) return json({ error: "not_found" }, 404);
    } catch (e) {
      return json({ error: "server_error" }, 500);
    }
    return env.ASSETS.fetch(request);
  },
};
