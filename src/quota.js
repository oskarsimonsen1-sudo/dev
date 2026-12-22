// Oppgjort AI – tellere (Cloudflare Durable Object): saldo av AI-lesinger og kjøp per bruker,
// felles månedskvote for testere, og innloggingsforsøk.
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
    if (!this.slot(now, maxInflight)) return { ok: false, error: "busy" };
    const n = await this.used(month);
    if (n + count > limit) return { ok: false, error: "quota", used: n, limit };
    if (n === 0) {
      // Første lesing denne måneden: rydd bort gamle måneder
      const old = [...(await this.ctx.storage.list({ prefix: "m:" })).keys()].filter((k) => k !== "m:" + month);
      if (old.length) await this.ctx.storage.delete(old);
    }
    await this.ctx.storage.put("m:" + month, n + count);
    const id = crypto.randomUUID();
    this.inflight.set(id, { t: now });
    return { ok: true, id, used: n + count };
  }

  // Ledig plass for en ny AI-forespørsel? Rydder bort forespørsler som aldri ble meldt ferdige.
  slot(now, maxInflight) {
    for (const [k, v] of this.inflight) if (now - v.t > STALE_MS) this.inflight.delete(k);
    return this.inflight.size < maxInflight;
  }

  // ---------- Saldo: gratis og kjøpte lesinger med utløpsdato ----------
  // "g" = [{ id, src, n, used, exp }]. Forbruk tas fra pakken som går ut først.
  async grants(freeN, freeExp) {
    let g = (await this.ctx.storage.get("g")) || [];
    if (freeN > 0 && !(await this.ctx.storage.get("free"))) {
      g.push({ id: "gratis", src: "gratis", n: freeN, used: 0, exp: freeExp });
      await this.ctx.storage.put({ g, free: true });
    }
    return g;
  }
  static summary(g, now = Date.now()) {
    const act = g.filter((x) => x.exp > now && x.used < x.n);
    return {
      left: act.reduce((a, x) => a + x.n - x.used, 0),
      exp: act.length ? Math.max(...act.map((x) => x.exp)) : null,
      bought: g.some((x) => x.src !== "gratis"),
    };
  }
  async balance(freeN, freeExp) {
    return Quota.summary(await this.grants(freeN, freeExp));
  }
  async reserveBal(count, maxInflight, freeN, freeExp) {
    const now = Date.now();
    if (!this.slot(now, maxInflight)) return { ok: false, error: "busy" };
    const g = await this.grants(freeN, freeExp);
    const sum = Quota.summary(g, now);
    if (sum.left < count) return { ok: false, error: "quota", left: sum.left };
    const take = [];
    let need = count;
    for (const x of g.filter((x) => x.exp > now && x.used < x.n).sort((a, b) => a.exp - b.exp)) {
      const k = Math.min(need, x.n - x.used);
      x.used += k; take.push([x.id, k]); need -= k;
      if (!need) break;
    }
    await this.ctx.storage.put("g", g);
    const id = crypto.randomUUID();
    this.inflight.set(id, { t: now, take });
    return { ok: true, id, left: sum.left - count };
  }
  // Meld ferdig. refund = true gir lesingene tilbake når AI-kallet feilet.
  async releaseBal(id, refund) {
    const r = this.inflight.get(id);
    this.inflight.delete(id);
    const g = (await this.ctx.storage.get("g")) || [];
    if (refund && r && r.take) {
      for (const [gid, k] of r.take) { const x = g.find((y) => y.id === gid); if (x) x.used = Math.max(0, x.used - k); }
      await this.ctx.storage.put("g", g);
    }
    return Quota.summary(g);
  }

  // ---------- Profil (privat eller bedrift) ----------
  async getProfile() { return (await this.ctx.storage.get("p")) || null; }
  async setProfile(p) { await this.ctx.storage.put("p", p); return p; }
  // Navn fra Vipps, brukt til å fylle ut registreringen
  async getPrefill() { return (await this.ctx.storage.get("pre")) || null; }
  async setPrefill(p) { await this.ctx.storage.put("pre", p); }

  // ---------- Kjøp ----------
  async addOrder(ref, o) { await this.ctx.storage.put("o:" + ref, o); }
  async getOrder(ref) { return (await this.ctx.storage.get("o:" + ref)) || null; }
  async setOrderState(ref, state) {
    const o = await this.getOrder(ref);
    if (o && o.state !== "paid") { o.state = state; await this.ctx.storage.put("o:" + ref, o); }
  }
  async pendingOrders(maxAgeMs) {
    const now = Date.now(), out = [];
    for (const [k, o] of await this.ctx.storage.list({ prefix: "o:" })) if (o.state === "created" && now - o.t < maxAgeMs) out.push(k.slice(2));
    return out;
  }
  // Gir lesingene for en betalt ordre. Skjer bare én gang per ordre, uansett hvor mange ganger den kalles.
  async credit(ref) {
    const o = await this.getOrder(ref);
    const g = (await this.ctx.storage.get("g")) || [];
    if (!o) return { credited: false, ...Quota.summary(g) };
    if (o.state !== "paid") {
      o.state = "paid"; o.paidAt = Date.now();
      g.push({ id: ref, src: o.plan, n: o.n, used: 0, exp: o.exp });
      await this.ctx.storage.put({ ["o:" + ref]: o, g });
      return { credited: true, ...Quota.summary(g) };
    }
    return { credited: false, ...Quota.summary(g) };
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
