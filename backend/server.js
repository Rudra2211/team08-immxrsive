const express = require("express");
const cors = require("cors");
const { pool, initDb } = require("./db");
const { importFixtures } = require("./import");

const app = express();
const PORT = process.env.PORT || 3000;

const allowedOrigins = (process.env.CORS_ORIGIN || "")
  .split(",")
  .map((o) => o.trim())
  .filter(Boolean);

// credentials:true is required for the session cookie to survive the
// frontend/backend origin split on Render (R2.01).
app.use(cors({ origin: allowedOrigins.length ? allowedOrigins : true, credentials: true }));
// Issue #4 — the session cookie must be SameSite=None (two Render hosts), so a
// browser would attach it to a form posted from any site. Refuse a
// state-changing request that a browser marks as coming from another origin.
// Requests with no Origin/Referer (curl, server-to-server) carry no cookie
// a third-party page could abuse, so they pass.
const ownOrigins = allowedOrigins.map((o) => o.replace(/\/+$/, ""));
app.use((req, res, next) => {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method) || !ownOrigins.length) return next();
  let origin = req.get("origin");
  if (!origin && req.get("referer")) {
    try { origin = new URL(req.get("referer")).origin; } catch { origin = "invalid"; }
  }
  if (!origin && req.get("sec-fetch-site") === "cross-site") origin = "cross-site";
  if (!origin || ownOrigins.includes(origin)) return next();
  res.status(403).json({ error: "This request did not come from the ImmXrsive site." });
});
app.use(express.json({ limit: "2mb" })); // the scale fixture is ~110 KB
// F.32 — every 5xx is recorded (method, path, status, time; no bodies, no
// cookies) so staff can investigate without a server shell.
app.use((req, res, next) => {
  res.on("finish", () => {
    if (res.statusCode >= 500) {
      require("./final").recordDiagnostic("server_error", { method: req.method, path: req.path, status: res.statusCode }, "");
    }
  });
  next();
});

require("./auth").register(app);
require("./verify").register(app);
const { publicView, talentState } = require("./profile");
require("./profile").register(app);
require("./resume").register(app);
// Registered before the public /api/projects/:id handler below, so the static
// R3 paths (/api/projects/options, /api/projects/duplicate-check) are matched
// before ":id" can swallow them.
require("./projects").register(app);
// Release 4 — staff operations, industry partners and collaborations.
const r4 = require("./r4");
r4.register(app);
// Final Release — migration, claims, merge/recovery, diagnostics.
const final = require("./final");
final.register(app);

/** Query params may arrive as ?skill=A&skill=B or ?skill=A,B. Normalise both. */
function toList(value) {
  if (value === undefined || value === null) return [];
  const raw = Array.isArray(value) ? value : [value];
  return raw
    .flatMap((v) => String(v).split(","))
    .map((v) => v.trim())
    .filter(Boolean);
}

app.get("/", (req, res) => {
  res.json({
    service: "team08-immxrsive-backend",
    release: "FINAL",
    health: "/health",
    endpoints: [
      "/api/students",
      "/api/students/{id}",
      "/api/projects",
      "/api/projects/{id}",
      "/api/projects/options",
      "/api/projects/duplicate-check",
      "/api/skills",
      "/api/my/projects",
      "/api/partners",
      "/api/partners/{id}",
      "/api/staff/queue (staff only)",
      "/api/staff/migrations (staff only)",
      "/api/claims",
    ],
  });
});

app.get("/health", async (req, res) => {
  try {
    const r = await pool.query("SELECT COUNT(*)::int AS n FROM students");
    res.json({ status: "ok", database: "connected", students: r.rows[0].n, time: new Date().toISOString() });
  } catch (err) {
    console.error("Health check failed:", err.message);
    res.status(503).json({ status: "error", database: "unreachable" });
  }
});

/** Standardized skill set used by the skill filter (R1.05). */
app.get("/api/skills", async (req, res) => {
  try {
    const r = await pool.query("SELECT name FROM skills ORDER BY name ASC");
    res.json(r.rows.map((row) => row.name));
  } catch (err) {
    console.error("GET /api/skills failed:", err.message);
    res.status(500).json({ error: "Could not load skills." });
  }
});

/**
 * Public talent directory (R1.01, R1.04–R1.10, R1.20).
 *   q            case-insensitive substring over name, headline, skill names
 *   skill        repeatable; multiple skills combine with AND
 *   availability repeatable; values within the category combine with OR
 *   status       repeatable; values within the category combine with OR
 * Categories combine with AND. Only published profiles are ever returned.
 */
app.get("/api/students", async (req, res) => {
  const q = (req.query.q || "").toString().trim();
  const skills = toList(req.query.skill);
  const availability = toList(req.query.availability);
  const status = toList(req.query.status);

  const params = [];
  const where = ["s.profile_status = 'published'"];

  if (q) {
    // Each whitespace-separated term must match somewhere, so "Unity C#" finds
    // students holding both rather than searching for that literal phrase (issue #1).
    for (const term of q.split(/[\s,]+/).filter(Boolean)) {
      params.push(`%${term}%`);
      const p = `$${params.length}`;
      where.push(`(
        s.name ILIKE ${p}
        OR s.headline ILIKE ${p}
        OR EXISTS (
          SELECT 1 FROM student_skills ss
          WHERE ss.student_id = s.id AND ss.skill_name ILIKE ${p}
        )
      )`);
    }
  }

  if (skills.length) {
    params.push(skills);
    const p = `$${params.length}`;
    params.push(skills.length);
    const n = `$${params.length}`;
    // AND semantics: the student must hold every selected skill (R1.06).
    where.push(`(
      SELECT COUNT(DISTINCT ss.skill_name) FROM student_skills ss
      WHERE ss.student_id = s.id AND ss.skill_name = ANY(${p}::text[])
    ) = ${n}`);
  }

  if (availability.length) {
    params.push(availability);
    const p = `$${params.length}`;
    // F.13, F.14 — only Active Talent confirmed within 365 days counts as
    // currently available; Showcase Only and stale profiles never match.
    where.push(`s.availability_mode = 'active'`);
    where.push(`s.availability_confirmed_at > NOW() - INTERVAL '365 days'`);
    // Issue #2 — availability the student hid is not used to match them either.
    where.push(`(s.visibility->>'availability') IS DISTINCT FROM 'false'`);
    where.push(`EXISTS (
      SELECT 1 FROM student_availability sa
      WHERE sa.student_id = s.id AND sa.value = ANY(${p}::text[])
    )`);
  }

  if (status.length) {
    params.push(status);
    where.push(`s.status = ANY($${params.length}::text[])`);
  }
  if (req.query.talent === "active" || req.query.talent === "showcase") {
    params.push(req.query.talent);
    where.push(`s.availability_mode = $${params.length}`);
    // Issue #3 — "Active Talent only" uses the same 365-day freshness rule as
    // talentState(), so a profile needing reconfirmation never matches.
    if (req.query.talent === "active") {
      where.push(`s.availability_confirmed_at > NOW() - INTERVAL '365 days'`);
    }
  }

  // F.28 — the directory is paged, so the first load is the same size whether
  // the database holds 20 students or 220. The body stays a plain array; the
  // total travels in X-Total-Count.
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 24, 1), 100);
  const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);

  const sql = `
    SELECT
      s.id, s.name, s.headline, s.program, s.status, s.links,
      s.availability_mode, s.availability_confirmed_at, s.visibility,
      COUNT(*) OVER()::int AS total_count,
      COALESCE((SELECT ARRAY_AGG(ss.skill_name ORDER BY ss.skill_name)
                FROM student_skills ss WHERE ss.student_id = s.id), '{}') AS skills,
      COALESCE((SELECT ARRAY_AGG(sa.value ORDER BY sa.value)
                FROM student_availability sa WHERE sa.student_id = s.id), '{}') AS availability,
      -- R3.09, R3.12 — count only relationships the student has accepted, not
      -- removed and chosen to feature, and only on published projects, so the
      -- directory count matches what the profile page actually lists.
      (SELECT COUNT(*)::int FROM project_contributors pc
        JOIN projects p ON p.id = pc.project_id
        WHERE pc.student_id = s.id AND pc.status = 'accepted'
          AND pc.removed_at IS NULL AND pc.featured
          AND p.project_status = 'published') AS project_count
    FROM students s
    WHERE ${where.join("\n      AND ")}
    ORDER BY s.name ASC, s.id ASC
    LIMIT ${limit} OFFSET ${offset}`; // stable, deterministic order (R1.10)

  try {
    const r = await pool.query(sql, params);
    let total = r.rows.length ? r.rows[0].total_count : 0;
    if (!r.rows.length && offset > 0) {
      const c = await pool.query(`SELECT COUNT(*)::int AS n FROM students s WHERE ${where.join(" AND ")}`, params);
      total = c.rows[0].n;
    }
    res.set("X-Total-Count", String(total));
    res.set("Access-Control-Expose-Headers", "X-Total-Count");
    res.json(
      r.rows.map(({ total_count, availability_mode, availability_confirmed_at, visibility, links, availability, ...row }) => {
        const t = talentState({ availability_mode, availability_confirmed_at });
        // Issue #2 — the same R2.19 rule as publicView(): a field the student
        // hid is absent from the directory too, not only from the profile page.
        const vis = visibility || {};
        const out = { ...row, ...t };
        if (vis.links !== false) out.links = links || {};
        if (vis.availability !== false) out.availability = t.talent_state === "active" ? availability : [];
        return out;
      })
    );
  } catch (err) {
    console.error("GET /api/students failed:", err.message);
    res.status(500).json({ error: "Could not load students." });
  }
});

/** Student detail, including project evidence (R1.13, R1.14). */
app.get("/api/students/:id", async (req, res) => {
  const id = req.params.id;
  try {
    const r = await pool.query(
      `SELECT s.id, s.name, s.headline, s.program, s.status, s.links,
        s.bio, s.location_text, s.contact_email, s.education, s.experience,
        s.visibility, s.theme, s.section_order, s.profile_status,
        s.availability_mode, s.availability_confirmed_at,
        COALESCE((SELECT ARRAY_AGG(ss.skill_name ORDER BY ss.skill_name)
                  FROM student_skills ss WHERE ss.student_id = s.id), '{}') AS skills,
        COALESCE((SELECT ARRAY_AGG(sa.value ORDER BY sa.value)
                  FROM student_availability sa WHERE sa.student_id = s.id), '{}') AS availability
       FROM students s
       WHERE s.id = $1 AND s.profile_status = 'published'`,
      [id]
    );
    if (r.rowCount === 0) {
      // F.18 — a merged or retired profile's old URL still explains itself.
      const gone = await final.continuity("student", id);
      if (gone) return res.status(410).json(gone);
      return res.status(404).json({ error: "Student not found." });
    }

    // R3.09 — an invitation that has not been accepted is never shown here.
    // R3.12 — the contributor's own featured flag decides whether a project
    // appears in their portfolio presentation; clearing it hides the project
    // without destroying the accepted relationship (R3.13).
    // R3.15 — the contributor's own contribution statement travels with it, so
    // a visitor can see what this particular student did.
    const projects = await pool.query(
      `SELECT p.id, p.title, p.description, p.domain, pc.role,
        pc.contribution_statement, p.playable_url, p.video_url, p.fallback_image_url,
        COALESCE((SELECT ARRAY_AGG(pt.technology ORDER BY pt.technology)
                  FROM project_technologies pt WHERE pt.project_id = p.id), '{}') AS technologies
       FROM project_contributors pc
       JOIN projects p ON p.id = pc.project_id
       WHERE pc.student_id = $1
         AND pc.status = 'accepted'
         AND pc.removed_at IS NULL
         AND pc.featured
         AND p.project_status = 'published'
       ORDER BY p.title ASC, p.id ASC`,
      [id]
    );

    // R2.19 — a field the student marked private must be ABSENT from the
    // public response, not merely hidden by the frontend. publicView is the
    // single place that decides, and it serves the preview too, so what a
    // student previews is exactly what a visitor receives.
    const row = r.rows[0];
    const shaped = publicView(row, row.skills || [], row.availability || []);
    res.json({ ...shaped, projects: projects.rows });
  } catch (err) {
    console.error("GET /api/students/:id failed:", err.message);
    res.status(500).json({ error: "Could not load student." });
  }
});

/** Public project list. Drafts are never listed (R3.01). */
app.get("/api/projects", async (req, res) => {
  try {
    const r = await pool.query(
      `SELECT p.id, p.title, p.description, p.domain, p.links,
        p.playable_url, p.video_url, p.fallback_image_url, p.fallback_note,
        p.demo_status, p.demo_status_note,
        COALESCE((SELECT ARRAY_AGG(pt.technology ORDER BY pt.technology)
                  FROM project_technologies pt WHERE pt.project_id = p.id), '{}') AS technologies
       FROM projects p
       WHERE p.project_status = 'published'
       ORDER BY p.title ASC, p.id ASC`
    );
    res.json(r.rows);
  } catch (err) {
    console.error("GET /api/projects failed:", err.message);
    res.status(500).json({ error: "Could not load projects." });
  }
});

/**
 * Project detail with contributors and roles (R1.16, R1.17) plus the R3
 * presentation surface. Repositories are a list, because a project may hold
 * zero, one or many and remains valid either way (R3.04).
 */
app.get("/api/projects/:id", async (req, res) => {
  const id = req.params.id;
  try {
    const r = await pool.query(
      `SELECT p.id, p.title, p.description, p.domain, p.links, p.date_text,
        p.playable_url, p.video_url, p.fallback_image_url, p.fallback_note,
        p.demo_status, p.demo_status_note,
        COALESCE((SELECT ARRAY_AGG(pt.technology ORDER BY pt.technology)
                  FROM project_technologies pt WHERE pt.project_id = p.id), '{}') AS technologies,
        COALESCE((SELECT ARRAY_AGG(pr.url ORDER BY pr.added_at)
                  FROM project_repositories pr WHERE pr.project_id = p.id), '{}') AS repositories
       FROM projects p WHERE p.id = $1 AND p.project_status = 'published'`,
      [id]
    );
    if (r.rowCount === 0) {
      const gone = await final.continuity("project", id);
      if (gone) return res.status(410).json(gone);
      return res.status(404).json({ error: "Project not found." });
    }

    // Unpublished students are not exposed anywhere public (R1.20).
    // R3.09 — an invited student who has not accepted is NOT publicly
    // represented as a contributor; only 'accepted' rows appear.
    // R3.13 — a soft-removed contributor is hidden publicly but the row and
    // its history survive and can be restored.
    // R3.15 — role and the contributor's own statement make each person's
    // contribution understandable. `featured` is deliberately NOT applied
    // here: it governs the student's own portfolio (R3.12), while the
    // canonical project page must still credit everyone who took part.
    const contributors = await pool.query(
      `SELECT s.id AS student_id, s.name,
              CASE WHEN s.profile_status = 'published' THEN s.headline ELSE '' END AS headline,
              pc.role, pc.contribution_statement,
              (s.profile_status = 'published') AS profile_public,
              (pc.student_id = p.maintainer_student_id) AS is_maintainer
       FROM project_contributors pc
       JOIN students s ON s.id = pc.student_id
       JOIN projects p ON p.id = pc.project_id
       WHERE pc.project_id = $1
         AND pc.status = 'accepted'
         AND pc.removed_at IS NULL
         -- F.16 — a retired contributor is still credited by name (no link),
         -- so shared history survives one person archiving their profile.
         AND s.profile_status IN ('published', 'retired')
       ORDER BY is_maintainer DESC, s.name ASC, s.id ASC`,
      [id]
    );

    // R4.05, R4.21 — the official marker and partner list come only from
    // staff decisions: verified_at is written by the staff review route alone,
    // and project_partners holds only staff-approved, published companies.
    const [verification, partners] = await Promise.all([
      pool.query("SELECT verified_at FROM projects WHERE id = $1", [id]),
      pool.query(
        `SELECT c.id, c.name FROM project_partners pp JOIN companies c ON c.id = pp.company_id
          WHERE pp.project_id = $1 AND c.status = 'published' ORDER BY c.name`,
        [id]
      ),
    ]);

    res.json({
      ...r.rows[0],
      contributors: contributors.rows,
      verified: Boolean(verification.rows[0] && verification.rows[0].verified_at),
      partners: partners.rows,
    });
  } catch (err) {
    console.error("GET /api/projects/:id failed:", err.message);
    res.status(500).json({ error: "Could not load project." });
  }
});

/** Simulated company intake (R1.18, R1.19) per company_intake_simulation.md. */
app.post("/api/inquiries", async (req, res) => {
  const b = req.body || {};
  const sourceType = String(b.source_type || "").trim();
  const sourceId = String(b.source_id || "").trim();
  const sourceName = String(b.source_name || "").trim();
  const sourceUrl = String(b.source_url || "").trim();
  const company = String(b.company_name || "").trim();
  const contact = String(b.contact_name || "").trim();
  const email = String(b.contact_email || "").trim();
  const description = String(b.description || "").trim();

  // R4.24 — an inquiry can also start from a partner or collaboration page.
  if (!["student", "project", "partner", "collaboration"].includes(sourceType) || !sourceId) {
    return res.status(400).json({ error: "Inquiry context (source_type and source_id) is required." });
  }
  if (!company || !contact || !email || !description) {
    return res.status(400).json({ error: "Company name, contact name, email and description are all required." });
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: "Please enter a valid email address." });
  }

  try {
    const r = await pool.query(
      `INSERT INTO inquiries
         (source_type, source_id, source_name, source_url, company_name, contact_name, contact_email, description)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       RETURNING id, source_type, source_id, created_at`,
      [sourceType, sourceId, sourceName, sourceUrl, company, contact, email, description]
    );
    res.status(201).json({ received: true, inquiry: r.rows[0] });
  } catch (err) {
    console.error("POST /api/inquiries failed:", err.message);
    res.status(500).json({ error: "Could not submit inquiry." });
  }
});

app.use((req, res) => res.status(404).json({ error: "Not found." }));
// F.32 — anything that escapes a route is logged for staff, not shown raw.
app.use((err, req, res, next) => {
  console.error(`${req.method} ${req.path} failed:`, err.message);
  if (res.headersSent) return next(err);
  res.status(err.status === 400 ? 400 : 500).json({ error: err.status === 400 ? "The request could not be read." : "Something went wrong on our side. Please try again." });
});

initDb()
  .then(() => r4.ensureStaffAccount())
  .then(async () => {
    if (process.env.SEED_ON_BOOT !== "false") {
      const r = await pool.query("SELECT COUNT(*)::int AS n FROM students");
      if (r.rows[0].n === 0) {
        console.log("Empty database detected — importing fixtures.");
        await importFixtures();
      }
    }
  })
  .then(() => {
    app.listen(PORT, () => console.log(`Backend listening on port ${PORT}`));
  })
  .catch((err) => {
    console.error("Startup failed:", err.message);
    process.exit(1);
  });
