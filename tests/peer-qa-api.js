/**
 * Regression checks for the Final Peer QA issues #2 – #5, against a LOCAL
 * backend and database (fresh database, Release 1 seed loaded at boot).
 *
 *   DATABASE_URL=... BASE_URL=http://127.0.0.1:3002 \
 *   OWN_ORIGIN=http://127.0.0.1:8090 TZ=America/Toronto node tests/peer-qa-api.js
 *
 * The backend must run with CORS_ORIGIN=$OWN_ORIGIN so the issue #4 checks apply.
 */
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { pool } = require("../backend/db");

const BASE = (process.env.BASE_URL || "http://127.0.0.1:3002").replace(/\/+$/, "");
const OWN = (process.env.OWN_ORIGIN || "http://127.0.0.1:8090").replace(/\/+$/, "");

let failures = 0;
let total = 0;
function check(name, ok, detail = "") {
  total += 1;
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`);
}

async function get(p) {
  const res = await fetch(`${BASE}${p}`);
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) };
}

async function post(p, headers) {
  const res = await fetch(`${BASE}${p}`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: "{}" });
  return res.status;
}

(async () => {
  const saved = [];
  try {
    const r = await pool.query(
      `SELECT id, name, links, visibility, availability_mode, availability_confirmed_at
         FROM students WHERE profile_status = 'published' ORDER BY id LIMIT 2`
    );
    const [a, b] = r.rows;
    saved.push(...r.rows);

    // ---- #2 hidden links and availability stay out of the directory ----------
    await pool.query(
      `UPDATE students SET links = $2::jsonb, availability_mode = 'active', availability_confirmed_at = NOW(),
              visibility = visibility || '{"links": false, "availability": false}'::jsonb
        WHERE id = $1`,
      [a.id, JSON.stringify({ github: "https://github.com/peer-qa-hidden-link" })]
    );
    await pool.query("INSERT INTO student_availability (student_id, value) VALUES ($1, 'contract') ON CONFLICT DO NOTHING", [a.id]);
    const dir = await get(`/api/students?limit=100&q=${encodeURIComponent(a.name)}`);
    const rowA = dir.body.find((s) => s.id === a.id);
    check("#2 the student is still listed in the directory", !!rowA);
    check("#2 hidden links are absent from the directory JSON", rowA && !("links" in rowA) && !dir.text.includes("peer-qa-hidden-link"));
    check("#2 hidden availability is absent from the directory JSON", rowA && !("availability" in rowA));
    const byAvail = await get(`/api/students?limit=100&availability=contract&q=${encodeURIComponent(a.name)}`);
    check("#2 hidden availability is not used to match the availability filter", !byAvail.body.some((s) => s.id === a.id));
    const one = await get(`/api/students/${encodeURIComponent(a.id)}`);
    check("#2 the profile endpoint still hides the same fields", !("links" in one.body) && !("availability" in one.body));
    await pool.query("UPDATE students SET visibility = visibility || '{\"links\": true, \"availability\": true}'::jsonb WHERE id = $1", [a.id]);
    const shown = (await get(`/api/students?limit=100&q=${encodeURIComponent(a.name)}`)).body.find((s) => s.id === a.id);
    check("#2 visible links and availability are still returned", shown && shown.links && shown.links.github && shown.availability.includes("contract"));

    // ---- #3 Active Talent only excludes stale confirmations -----------------
    await pool.query(
      "UPDATE students SET availability_mode = 'active', availability_confirmed_at = NOW() - INTERVAL '400 days' WHERE id = $1",
      [b.id]
    );
    const stale = await get(`/api/students?limit=100&talent=active&q=${encodeURIComponent(b.name)}`);
    check("#3 talent=active excludes a profile confirmed 400 days ago", !stale.body.some((s) => s.id === b.id));
    await pool.query("UPDATE students SET availability_confirmed_at = NOW() WHERE id = $1", [b.id]);
    const fresh = await get(`/api/students?limit=100&talent=active&q=${encodeURIComponent(b.name)}`);
    check("#3 talent=active still includes a freshly confirmed profile", fresh.body.some((s) => s.id === b.id));
    await pool.query("UPDATE students SET availability_mode = 'showcase' WHERE id = $1", [b.id]);
    const show = await get(`/api/students?limit=100&talent=showcase&q=${encodeURIComponent(b.name)}`);
    check("#3 talent=showcase is unchanged", show.body.some((s) => s.id === b.id));

    // ---- #4 cross-origin state changes are refused -------------------------
    check("#4 POST from another origin is refused (403)", (await post("/api/profile/unpublish", { Origin: "https://evil.example" })) === 403);
    check("#4 POST with a foreign Referer and no Origin is refused (403)", (await post("/api/profile/unpublish", { Referer: "https://evil.example/form.html" })) === 403);
    check("#4 POST marked cross-site by the browser is refused (403)", (await post("/api/profile/unpublish", { "Sec-Fetch-Site": "cross-site" })) === 403);
    check("#4 POST from our own frontend reaches the route (401, not signed in)", (await post("/api/profile/unpublish", { Origin: OWN })) === 401);
    check("#4 POST with no Origin (non-browser client) reaches the route", (await post("/api/profile/unpublish", {})) === 401);
    const getRes = await fetch(`${BASE}/api/students?limit=1`, { headers: { Origin: "https://evil.example" } });
    check("#4 public GET from any origin still works", getRes.status === 200);

    // ---- #5 a date-only confirmation shows its own calendar date -------------
    const appSrc = fs.readFileSync(path.join(__dirname, "..", "frontend", "app.js"), "utf8");
    const fnSrc = appSrc.slice(appSrc.indexOf("function calendarDate"), appSrc.indexOf("/** F.13, F.14"));
    const ctx = {};
    vm.runInNewContext(`${fnSrc}; this.calendarDate = calendarDate;`, ctx);
    const day = new Date(Date.UTC(2024, 5, 1)).toLocaleDateString(undefined, { timeZone: "UTC" });
    check("#5 2024-06-01 midnight UTC shows as June 1 in Toronto", ctx.calendarDate("2024-06-01T00:00:00.000Z") === day, ctx.calendarDate("2024-06-01T00:00:00.000Z"));
    const evening = new Date("2026-12-01T03:00:00.000Z").toLocaleDateString();
    check("#5 a real timestamp still uses the visitor's local date", ctx.calendarDate("2026-12-01T03:00:00.000Z") === evening, evening);
    check("#5 an invalid date shows nothing instead of 'Invalid Date'", ctx.calendarDate("not a date") === "");
  } catch (err) {
    failures += 1;
    console.log("CRASH", err.stack);
  } finally {
    for (const s of saved) {
      await pool.query(
        "UPDATE students SET links = $2, visibility = $3, availability_mode = $4, availability_confirmed_at = $5 WHERE id = $1",
        [s.id, s.links, s.visibility, s.availability_mode, s.availability_confirmed_at]
      );
    }
    console.log(`\n${total - failures}/${total} passed`);
    await pool.end();
    process.exit(failures ? 1 : 0);
  }
})();
