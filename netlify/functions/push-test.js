// ONE-OFF clean-up (5 Dec 2026, approved by Dad): removes Cordial's notification test message
// ("🔔 Test from Cordial…", id pushtest_*) from Dad's Cordial chat. Nothing else is touched.
// Runs on the 5-minute timer (or by opening /api/push-test) until it has cleaned up once; after that it only reads one flag.
const URL_ = process.env.SUPABASE_URL;
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const H = { apikey: KEY, Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" };
const STATE = "settings/pushtest";

exports.handler = async () => {
  if (!URL_ || !KEY) return { statusCode: 501, body: "not_configured" };
  const r = await fetch(`${URL_}/rest/v1/docs?key=eq.${encodeURIComponent(STATE)}&select=data`, { headers: H });
  const st = ((r.ok ? await r.json() : [])[0] || {}).data || {};
  if (st.cleaned) return { statusCode: 200, body: "test message already removed" };
  // Find the test message(s) first, then delete each one by its exact key (only Cordial's test text).
  const lr = await fetch(`${URL_}/rest/v1/docs?collection=eq.messages&id=like.pushtest_*&select=key,data`, { headers: H });
  if (!lr.ok) return { statusCode: 200, body: "could not look up, error " + lr.status + " " + (await lr.text()).slice(0, 120) };
  const rows = (await lr.json()).filter((x) => x.data && x.data.by === "cordial_ai" && String(x.data.text || "").includes("Test from Cordial"));
  let n = 0, bad = "";
  for (const x of rows) {
    const dr = await fetch(`${URL_}/rest/v1/docs?key=eq.${encodeURIComponent(x.key)}`, { method: "DELETE", headers: H });
    if (dr.ok) n++; else bad = dr.status + " " + (await dr.text()).slice(0, 120);
  }
  const d = { ok: !bad, status: bad };
  if (d.ok) await fetch(`${URL_}/rest/v1/docs?on_conflict=key`, {
    method: "POST", headers: { ...H, Prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify({ key: STATE, collection: "settings", id: "pushtest", data: { ...st, cleaned: Date.now(), removed: n } }),
  });
  return { statusCode: 200, body: d.ok ? `removed ${n} test message(s)` : "could not remove, error " + d.status };
};
