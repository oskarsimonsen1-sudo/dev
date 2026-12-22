// Oppgjort AI – tellere (Cloudflare Durable Object): AI-lesinger per bruker og innloggingsforsøk.
// Én teller per bruker. Den håndterer én forespørsel om gangen, så kvoten kan ikke
// overskrides med mange samtidige forespørsler. Lesinger reserveres FØR AI-en kalles.
import { DurableObject } from "cloudflare:workers";

const STALE_MS = 120_000; // en forespørsel som ikke er meldt ferdig, regnes som ferdig etter 2 minutter

export class Quota extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.inflight = new Map(); // forespørsler som pågår nå
  }

  async used(month) {
    return (await this.ctx.storage.get("m:" + month)) || 0;
  }

  async reserve(month, count, limit, maxInflight) {
    const now = Date.now();
    for (const [k, t] of this.inflight) if (now - t > STALE_MS) this.inflight.delete(k);
    if (this.inflight.size >= maxInflight) return { ok: false, error: "busy" };
    const n = await this.used(month);
    if (n + count > limit) return { ok: false, error: "quota", used: n, limit };
    if (n === 0) {
      // Første lesing denne måneden: rydd bort gamle måneder
      const old = [...(await this.ctx.storage.list({ prefix: "m:" })).keys()].filter((k) => k !== "m:" + month);
      if (old.length) await this.ctx.storage.delete(old);
    }
    await this.ctx.storage.put("m:" + month, n + count);
    const id = crypto.randomUUID();
    this.inflight.set(id, now);
    return { ok: true, id, used: n + count };
  }

  // Innloggingsforsøk: teller atomisk, så mange samtidige forsøk ikke slipper gjennom.
  async attempt(max, windowMs) {
    const now = Date.now();
    const a = ((await this.ctx.storage.get("a")) || []).filter((t) => now - t < windowMs);
    if (a.length >= max) return { ok: false, left: 0 };
    a.push(now);
    await this.ctx.storage.put("a", a);
    return { ok: true, left: max - a.length };
  }
  async resetAttempts() {
    await this.ctx.storage.delete("a");
  }

  // Meld forespørselen ferdig. refund > 0 gir lesingene tilbake når AI-kallet feilet.
  async release(id, month, refund = 0) {
    this.inflight.delete(id);
    if (refund > 0) {
      const n = await this.used(month);
      await this.ctx.storage.put("m:" + month, Math.max(0, n - refund));
    }
    return { used: await this.used(month) };
  }
}
