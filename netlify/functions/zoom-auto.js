// Cordial checks Zoom by itself a few hours after each scheduled family call (no button needed).
// For each new recording of the family meeting it:
//   1) brings the call into the hub: transcript, summary, key points, and the to-dos as hub tasks
//      (the same work as the "Get past calls from Zoom" button), shared in the family chat like a live call;
//   2) once the call is safely in the hub, moves the call's VIDEO and AUDIO files to Zoom's trash to free space.
//      Transcripts, chat and timeline files stay in Zoom. Zoom keeps trashed files for 30 days.
// Runs every hour (worker.js / netlify.toml) but only does anything from 2 to 14 hours after a scheduled call.
// Extra Zoom app scope needed for step 2: cloud_recording:delete:recording_file:admin
// GET /api/zoom-auto returns the last run, for the Meetings page.
const T = require("./zoom-webhook.js")._t;
const B = require("./zoom-backfill.js")._b;
const URL_ = process.env.SUPABASE_URL;
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const MID = String(process.env.ZOOM_MEETING_NUMBER || "81051139171").replace(/\D/g, "");
const WAT = 3600e3; // Lagos is UTC+1 all year
const AFTER = 2 * 3600e3, UNTIL = 14 * 3600e3; // the window after each scheduled call
const MEDIA = ["MP4", "M4A"]; // what gets trashed; everything else is kept
const H = { apikey: KEY, Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" };
const out = (code, body) => ({ statusCode: code, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }, body: JSON.stringify(body) });

async function doc(key) {
  const r = await fetch(`${URL_}/rest/v1/docs?key=eq.${encodeURIComponent(key)}&select=data`, { headers: H });
  return ((r.ok ? await r.json() : [])[0] || {}).data || null;
}
async function put(key, data) {
  const i = key.indexOf("/");
  await fetch(`${URL_}/rest/v1/docs?on_conflict=key`, {
    method: "POST", headers: { ...H, Prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify({ key, collection: key.slice(0, i), id: key.slice(i + 1), data, updated_at: new Date().toISOString() }),
  });
}
const lagosDay = (ms) => new Date(ms + WAT).toISOString().slice(0, 10);
const at = (day, hhmm) => Date.parse(`${day}T${hhmm}:00Z`) - WAT; // Lagos wall time -> UTC ms

// Scheduled call times (UTC ms) from yesterday and today: the regular plan plus any moved calls on the calendar.
async function recentSlots(now) {
  const slots = [];
  const plan = (await doc("settings/callplan")) || { days: [0, 2, 5], t: "18:30" };
  const days = [lagosDay(now - 86400e3), lagosDay(now)];
  for (const d of days) {
    const dow = new Date(d + "T00:00:00Z").getUTCDay();
    if ((plan.days || []).includes(dow) && /^\d{2}:\d{2}$/.test(plan.t || "")) slots.push(at(d, plan.t));
  }
  try {
    const r = await fetch(`${URL_}/rest/v1/docs?collection=eq.schedule&id=like.ev_zoom_*&select=data`, { headers: H });
    for (const x of r.ok ? await r.json() : []) {
      const e = x.data || {};
      if (days.includes(e.date) && /^\d{2}:\d{2}$/.test(e.time || "")) slots.push(at(e.date, e.time));
    }
  } catch (e) {}
  return [...new Set(slots)].sort((a, b) => a - b);
}

// Moves one call's video and audio files to Zoom's trash. Returns how many files were moved.
async function trashMedia(c, tk) {
  let n = 0;
  for (const f of c.files) {
    if (!MEDIA.includes(f.file_type) || !f.id) continue;
    const r = await fetch(`https://api.zoom.us/v2/meetings/${T.encUuid(c.uuid)}/recordings/${encodeURIComponent(f.id)}?action=trash`, { method: "DELETE", headers: { Authorization: `Bearer ${tk}` } });
    if (r.ok || r.status === 204) n++;
    else throw new Error(r.status === 401 || r.status === 403 || r.status === 400 ? "Zoom app needs the delete-recording permission" : "trash " + r.status);
  }
  return n;
}

// One-off clean-up of older family-call recordings (asked for on 5 Dec 2026): moves their video and audio
// to Zoom's trash and keeps transcripts, chat and timeline files. Looks back about 6 months, a month at a time.
// Picks up where it left off on the next run if it runs out of time; marks itself done when nothing is left.
const CLEANUP_KEY = "settings/zoomcleanup";
const CUTOFF = Date.parse("2026-12-05T12:00:00Z"); // only recordings that existed when this was asked for
async function cleanupOld(tk) {
  const st = (await doc(CLEANUP_KEY)) || {};
  if (st.done) return null;
  const t0 = Date.now(), res = { trashed: st.trashed || 0, calls: st.calls || 0, left: 0, errors: [] };
  const day = (ms) => new Date(ms).toISOString().slice(0, 10);
  outer: for (let m = 0; m < 6; m++) {
    const to = t0 - m * 30 * 86400e3, from = to - 30 * 86400e3;
    const r = await fetch(`https://api.zoom.us/v2/users/me/recordings?from=${day(from)}&to=${day(to + 86400e3)}&page_size=300`, { headers: { Authorization: `Bearer ${tk}` } });
    if (!r.ok) { res.errors.push("list " + r.status); break; }
    for (const c of (await r.json()).meetings || []) {
      if (String(c.id).replace(/\D/g, "") !== MID || !(Date.parse(c.start_time || "") < CUTOFF)) continue;
      const files = (c.recording_files || []).filter((f) => MEDIA.includes(f.file_type));
      if (!files.length) continue;
      if (Date.now() - t0 > 20000) { res.left++; continue outer; }
      try { res.trashed += await trashMedia({ uuid: c.uuid, files }, tk); res.calls++; }
      catch (e) { res.errors.push(String((e && e.message) || e).slice(0, 60)); break outer; }
    }
  }
  const done = !res.left && !res.errors.length;
  await put(CLEANUP_KEY, { ...res, done, ts: Date.now() });
  return { ...res, done };
}

async function run(force) {
  const now = Date.now();
  const slots = await recentSlots(now);
  const due = slots.filter((s) => now >= s + AFTER && now <= s + UNTIL);
  const pending = !((await doc(CLEANUP_KEY)) || {}).done;
  if (!force && !due.length && !pending) return { ok: true, idle: true };
  const tk = await T.zoomToken();
  if (!tk) return { ok: false, error: "zoom_not_configured" };
  let cl = null;
  if (pending) {
    const c = (cl = await cleanupOld(tk));
    if (!due.length && !force) return { ok: true, brought: 0, trashed: (c && c.trashed) || 0, cleanup: c, errors: (c && c.errors) || [] };
  }
  // Only calls that started around or after a due scheduled time (3 hours early at most), so older calls are left alone.
  const from = force ? now - 2 * 86400e3 : Math.min(...due) - 3 * 3600e3;
  const calls = (await B.recentCalls(tk, 3)).filter((c) => String(c.id).replace(/\D/g, "") === MID && c.start >= from && c.start >= CUTOFF); // calls from before this was set up are left out of the hub
  const res = { ok: true, checked: calls.length, brought: 0, trashed: (cl && cl.trashed) || 0, waiting: 0, errors: [] };
  let budget = 2; // keeps one run short; the next hourly run picks up the rest
  for (const c of calls.sort((a, b) => a.start - b.start)) {
    try {
      let note = await T.getNote(c.uuid);
      const hasT = c.files.some((f) => f.file_type === "TRANSCRIPT");
      if ((!(note.summary || note.takeaways) || (!note.transcript && hasT)) && budget > 0) {
        budget--;
        await B.bringIn(c, tk, false);
        note = await T.getNote(c.uuid);
        if (note.summary || note.takeaways) res.brought++;
      }
      // Free the space only once the call is safely in the hub (summary or transcript saved).
      const safe = !!(note.summary || note.takeaways || note.transcript);
      const media = c.files.some((f) => MEDIA.includes(f.file_type));
      if (safe && media) {
        const n = await trashMedia(c, tk);
        res.trashed += n;
        await T.save(c.uuid, { mediaTrashed: Date.now() });
      } else if (media) res.waiting++;
    } catch (e) { res.errors.push(String((e && e.message) || e).slice(0, 60)); }
  }
  return res;
}

exports.handler = async (event) => {
  if (!URL_ || !KEY) return out(501, { error: "not_configured" });
  if (event.httpMethod === "GET") return out(200, { last: await doc("profiles/cordial_zoomauto") });
  // Cloudflare's cron sends "SCHEDULED", Netlify's schedule sends a POST. Either way it only acts inside the window.
  let r;
  try { r = await run(false); } catch (e) { r = { ok: false, error: String((e && e.message) || e).slice(0, 80) }; }
  if (!r.idle) await put("profiles/cordial_zoomauto", { ts: Date.now(), ...r });
  return out(200, r);
};
exports._run = run;
