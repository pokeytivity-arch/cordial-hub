// Daily (daily.co) calls: makes a private room for a hub call and a short-lived pass to join it.
// Secret in Cloudflare (Workers > cordial-hub > Settings > Variables and Secrets): DAILY_API_KEY.
// Without it the hub keeps using the old Jitsi (JaaS) calls.
const URL_ = process.env.SUPABASE_URL;
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const DK = process.env.DAILY_API_KEY;
const out = (code, body) => ({ statusCode: code, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }, body: JSON.stringify(body) });
const admin = { apikey: KEY, Authorization: `Bearer ${KEY}` };
const D = (path, opts = {}) => fetch(`https://api.daily.co/v1${path}`, { ...opts, headers: { Authorization: `Bearer ${DK}`, "Content-Type": "application/json", ...(opts.headers || {}) } });

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") return out(405, { error: "post_only" });
  if (!URL_ || !KEY || !DK) return out(501, { error: "not_configured" });
  const token = (event.headers.authorization || event.headers.Authorization || "").replace(/^Bearer /i, "");
  if (!token) return out(401, { error: "signin" });
  const who = await fetch(`${URL_}/auth/v1/user`, { headers: { apikey: KEY, Authorization: `Bearer ${token}` } });
  if (!who.ok) return out(401, { error: "signin" });
  const me = await who.json();
  const mr = await fetch(`${URL_}/rest/v1/members?user_id=eq.${me.id}&select=name,grp,is_owner`, { headers: admin });
  const m = (mr.ok ? await mr.json() : [])[0];
  if (!m) return out(403, { error: "forbidden" });
  if (!m.is_owner) {
    const pr = await fetch(`${URL_}/rest/v1/group_permissions?grp=eq.${encodeURIComponent(m.grp)}&feature=eq.calls&select=can_view,can_edit`, { headers: admin });
    const p = (pr.ok ? await pr.json() : [])[0];
    if (!p || !(p.can_view || p.can_edit)) return out(403, { error: "forbidden" });
  }
  let b = {};
  try { b = JSON.parse(event.body || "{}"); } catch {}
  const room = ("cc-" + String(b.room || "").replace(/[^A-Za-z0-9]/g, "").slice(0, 60)).toLowerCase();
  if (room === "cc-") return out(400, { error: "bad" });
  const now = Math.floor(Date.now() / 1000), exp = now + 6 * 3600;
  try {
    // the room: private, ends 6 hours after it is made; reuse it if it already exists
    let r = await D(`/rooms/${room}`);
    let info = r.ok ? await r.json() : null;
    if (!info) {
      r = await D(`/rooms`, { method: "POST", body: JSON.stringify({ name: room, privacy: "private", properties: { exp, eject_at_room_exp: true, max_participants: 8, enable_prejoin_ui: false, enable_people_ui: false, enable_chat: false, start_video_off: !!b.audio } }) });
      info = r.ok ? await r.json() : null;
      if (!info) { const t = await r.text().catch(() => ""); return out(502, { error: "room_failed", detail: t.slice(0, 160) }); }
    }
    const tk = await D(`/meeting-tokens`, { method: "POST", body: JSON.stringify({ properties: { room_name: room, user_name: m.name || "Member", user_id: me.id, exp, start_video_off: !!b.audio } }) });
    const tj = tk.ok ? await tk.json() : null;
    if (!tj || !tj.token) { const t = await tk.text().catch(() => ""); return out(502, { error: "token_failed", detail: t.slice(0, 160) }); }
    return out(200, { url: info.url, token: tj.token });
  } catch (e) {
    return out(502, { error: "daily_unreachable", detail: String(e && e.message || e).slice(0, 120) });
  }
};
