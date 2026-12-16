// Runs every minute (UTC cron "* * * * *"): sends task, meal, workout, water and rest-timer reminders.
import type { Config } from "@netlify/functions";
import { store, vapid, send, localNow, hm } from "../lib/shared.mts";

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

export default async () => {
  vapid();
  const s = store(), started = Date.now();
  const { blobs } = await s.list({ prefix: "dev/" });
  const rests: Promise<unknown>[] = [];

  for (const b of blobs) {
    const id = b.key.slice(4);
    const dev = (await s.get(b.key, { type: "json" })) as any;
    if (!dev?.sub) continue;
    const sch = dev.schedule || {}, { date, min } = localNow(dev.tz);
    const sent = ((await s.get(`sent/${id}`, { type: "json" })) as any) || {};
    const out: { title: string; body: string; tag: string }[] = [];

    // planner tasks
    if (sch.tasks?.on) for (const t of sch.tasks.items || []) {
      const start = hm(t.time); if (t.date !== date || start == null) continue;
      const lead = Number(sch.tasks.lead) || 0, key = `task:${t.id}:${date}`;
      if (!sent[key] && min >= start - lead && min <= start + 15) {
        sent[key] = Date.now();
        out.push({ title: t.title, body: (lead && min < start ? `Começa às ${t.time}` : `Agora: ${t.time}`) + (t.end ? `–${t.end}` : ""), tag: key });
      }
    }
    // meals: at the plan time, and once more 30 min later if still not marked as eaten
    if (sch.meals?.on) {
      const eaten = new Set(sch.meals.eaten?.[date] || []);
      for (const m of sch.meals.items || []) {
        const at = hm(m.time); if (at == null || eaten.has(m.id)) continue;
        for (const [k, t] of [[1, at], [2, at + 30]] as const) {
          const key = `meal:${m.id}:${k}:${date}`;
          if (sent[key] || min < t || min > t + 15) continue;
          sent[key] = Date.now();
          out.push(k === 1
            ? { title: `Hora de comer: ${m.name} 🍽️`, body: `${m.time}${m.foods ? " · " + m.foods : ""}`, tag: `meal:${m.id}` }
            : { title: `Ainda não marcou: ${m.name}`, body: "Já comeu? Marque na aba Dieta.", tag: `meal:${m.id}` });
        }
      }
    }
    // workout of the day: every hour at :30 (water goes on the hour), from the workout time (or 8h) until 22h30, until the session is started
    if (sch.gym?.on && !(sch.gym.done || []).includes(date)) {
      const ws = (sch.gym.items || []).filter((w: any) => w.date === date);
      if (ws.length && min % 60 >= 30 && min % 60 < 45) {
        const slot = min - (min % 60) + 30, start = Math.min(...ws.map((w: any) => hm(w.time) ?? 8 * 60)), key = `gym:${slot}:${date}`;
        if (slot >= start && slot <= 22 * 60 + 30 && !sent[key]) {
          sent[key] = Date.now();
          const first = slot - 60 < start, names = ws.map((w: any) => w.name).join(" + ");
          out.push(first
            ? { title: `Hora do treino: ${names} 💪`, body: "Toque em Iniciar treino na aba Treino.", tag: "gym" }
            : { title: `Bora treinar? ${names}`, body: "Você ainda não começou o treino de hoje.", tag: "gym" });
        }
      }
    }
    // water: on the hour, every N hours after 8h, until 22h, while under the goal
    const w = sch.water;
    if (w?.on) {
      const every = Math.max(1, Number(w.every) || 2), h = Math.floor(min / 60), key = `water:${date}:${h}`;
      const ml = Number(w.ml?.[date]) || 0, goal = Number(w.goal) || 2000;
      if (h > 8 && h <= 22 && (h - 8) % every === 0 && min % 60 < 10 && !sent[key] && ml < goal) {
        sent[key] = Date.now();
        out.push({ title: "Hora de beber água 💧", body: `Hoje: ${ml.toLocaleString("pt-BR")} de ${goal.toLocaleString("pt-BR")} ml`, tag: "water" });
      }
    }

    let alive = true;
    for (const p of out) alive = (await send(dev.sub, p)) && alive;
    if (!alive) { await Promise.all([s.delete(b.key), s.delete(`sent/${id}`), s.delete(`rest/${id}`)]); continue; }
    if (out.length) {
      for (const k in sent) if (Date.now() - sent[k] > 3 * 864e5) delete sent[k];
      await s.setJSON(`sent/${id}`, sent);
    }

    // rest timer: fire at the right second if it ends within this run, otherwise as soon as it is due
    if (sch.rest !== false) {
      const r = (await s.get(`rest/${id}`, { type: "json" })) as any;
      if (r?.end) {
        const wait = r.end - Date.now();
        if (wait < -120e3) await s.delete(`rest/${id}`);
        else if (wait <= 26e3 - (Date.now() - started)) rests.push((async () => {
          if (wait > 0) await sleep(wait);
          const still = (await s.get(`rest/${id}`, { type: "json" })) as any;
          if (still?.end !== r.end) return;
          await s.delete(`rest/${id}`);
          await send(dev.sub, { title: "Descanso acabou", body: "Hora da próxima série! 💪", tag: "rest" });
        })());
      }
    }
  }
  await Promise.all(rests);
};

export const config: Config = { schedule: "* * * * *" };
