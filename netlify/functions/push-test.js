// ONE-OFF (5 Dec 2026): Cordial sends the dad a test message in his Cordial chat, with a phone alert,
// to check that notifications work again after the Cloudflare fix. Runs once, then does nothing.
// To be removed once he confirms he saw it.
const push = require("./push.js");
const URL_ = process.env.SUPABASE_URL;
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const H = { apikey: KEY, Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" };
const BOT_ID = "cordial_ai";
const STATE = "settings/pushtest";

async function get(path) { const r = await fetch(`${URL_}/rest/v1/${path}`, { headers: H }); return r.ok ? r.json() : []; }
async function put(key, data, ignoreDup) {
  const i = key.indexOf("/");
  return fetch(`${URL_}/rest/v1/docs?on_conflict=key`, {
    method: "POST", headers: { ...H, Prefer: `resolution=${ignoreDup ? "ignore" : "merge"}-duplicates,return=minimal` },
    body: JSON.stringify({ key, collection: key.slice(0, i), id: key.slice(i + 1), data }),
  });
}

exports.handler = async () => {
  if (!URL_ || !KEY) return { statusCode: 501, body: "not_configured" };
  const st = ((await get(`docs?key=eq.${encodeURIComponent(STATE)}&select=data`))[0] || {}).data;
  if (st && st.sent) return { statusCode: 200, body: "already sent" };
  const members = await get("members?select=user_id,name,is_owner,grp");
  const dad = members.find((m) => m.grp === "parent" && /onyemachi|chuku|pokey/i.test(m.name || "") && !/glory/i.test(m.name || ""))
    || members.find((m) => /onyemachi|chuku|pokey/i.test(m.name || "") && !/glory/i.test(m.name || ""));
  if (!dad) { await put(STATE, { sent: Date.now(), error: "dad not found" }); return { statusCode: 200, body: "no dad" }; }
  const chat = "dm_" + [BOT_ID, dad.user_id].sort().join("_");
  const text = "🔔 Test from Cordial: if this popped up on your phone, notifications are working again. Tell Claude you saw it.";
  await put(`messages/pushtest_${Date.now()}`, { kind: "text", text, ts: Date.now(), by: BOT_ID, chat }, true);
  const prof = ((await get(`docs?key=eq.${encodeURIComponent("profiles/cp_" + dad.user_id)}&select=data`))[0] || {}).data || {};
  const subs = Array.isArray(prof.push) ? prof.push : [];
  const results = [];
  for (const s of subs) {
    if (!s || !s.endpoint || !s.keys) continue;
    let code = 0;
    try { code = await push._sendOne(s, { kind: "msg", title: "Cordial Coparent", body: text, tag: "chat-" + chat, url: "/?chat=" + chat }); } catch (e) { code = String((e && e.message) || e).slice(0, 60); }
    results.push({ host: new URL(s.endpoint).host, code });
  }
  await put(STATE, { sent: Date.now(), to: dad.name, devices: subs.length, results });
  return { statusCode: 200, body: JSON.stringify(results) };
};
