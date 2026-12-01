/* Shared helpers for every page. */
const API = window.APP_CONFIG.API_BASE_URL.replace(/\/+$/, "");

function qs(name) {
  return new URLSearchParams(window.location.search).get(name);
}

async function apiGet(path) {
  const res = await fetch(`${API}${path}`);
  if (res.status === 404) {
    const err = new Error("not-found");
    err.notFound = true;
    throw err;
  }
  // F.18 — a merged, retired or archived record explains where it went.
  if (res.status === 410) {
    const err = new Error("gone");
    err.gone = await res.json().catch(() => ({}));
    throw err;
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const total = res.headers.get("X-Total-Count");
  const data = await res.json();
  if (total !== null && Array.isArray(data)) data.total = Number(total);
  return data;
}

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = v;
    else if (k === "html") node.innerHTML = v;
    else node.setAttribute(k, v);
  }
  for (const child of [].concat(children)) {
    if (child) node.appendChild(child);
  }
  return node;
}

function tagList(items, extraClass = "") {
  const ul = el("ul", { class: `tags ${extraClass}`.trim() });
  for (const item of items || []) ul.appendChild(el("li", { class: "tag", text: item }));
  return ul;
}

/**
 * Release 4 — signed-in calls (staff pages, project requests). The session
 * cookie crosses origins here, so every call sends credentials. Errors carry
 * the server's own message, which is written for the person using the page.
 */
async function apiCall(path, opts = {}) {
  const res = await fetch(`${API}${path}`, {
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    ...opts,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || "Something went wrong. Please try again.");
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

function partnerUrl(id) { return `partner.html?id=${encodeURIComponent(id)}`; }

/** "2025", "2025–2026" or "Since 2026" for a collaboration's years. */
function yearRange(start, end, status) {
  if (!start) return "";
  if (end && end !== start) return `${start}–${end}`;
  if (!end && status === "current") return `Since ${start}`;
  return String(start);
}

/**
 * F.18 — an old URL for a merged record goes to the surviving record; an
 * archived one explains itself. Returns true when it handled the response.
 */
function handleGone(root, gone, page, label) {
  if (!gone) return false;
  if (gone.merged && gone.merged_into) {
    window.location.replace(`${page}?id=${encodeURIComponent(gone.merged_into)}&merged=1`);
    return true;
  }
  root.innerHTML = "";
  root.appendChild(el("h1", { text: gone.name || gone.title || label }));
  root.appendChild(el("div", { class: "notice info", text: gone.message || `This ${label.toLowerCase()} has been archived.` }));
  root.appendChild(el("p", { class: "help", text: "Shared projects and partner history that mention it are kept." }));
  root.appendChild(el("p", {}, [el("a", { class: "btn", href: "index.html", text: "Browse the talent directory" })]));
  return true;
}

/** Shown on the surviving record after a redirect from a merged one. */
function mergedNotice(root) {
  if (qs("merged") !== "1") return;
  root.prepend(el("div", { class: "notice info", role: "status",
    text: "The page you followed was combined with this one by ImmXrsive staff, so you have been brought here." }));
}

/**
 * Issue #5 — a date-only value (legacy imports store it as midnight UTC) is a
 * calendar date, not a moment, so it is shown without shifting it into the
 * visitor's time zone. A real timestamp still shows in local time.
 */
function calendarDate(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const dateOnly = d.getUTCHours() === 0 && d.getUTCMinutes() === 0 && d.getUTCSeconds() === 0 && d.getUTCMilliseconds() === 0;
  return d.toLocaleDateString(undefined, dateOnly ? { timeZone: "UTC" } : {});
}

/** F.13, F.14 — job-seeking availability is shown only when it is current. */
function availabilityText(s) {
  if (s.talent_state === "showcase") return "Showcase Only — not currently seeking opportunities";
  if (s.talent_state === "needs_reconfirmation") {
    const d = s.availability_confirmed_at ? calendarDate(s.availability_confirmed_at) : "never";
    return `Not recently confirmed (last confirmed: ${d})`;
  }
  return (s.availability || []).map(titleCase).join(", ") || "Not stated";
}

function studentUrl(id) { return `student.html?id=${encodeURIComponent(id)}`; }
function projectUrl(id) { return `project.html?id=${encodeURIComponent(id)}`; }
function inquiryUrl(type, id, name) {
  return `inquiry.html?source_type=${encodeURIComponent(type)}&source_id=${encodeURIComponent(id)}&source_name=${encodeURIComponent(name)}`;
}

function titleCase(s) {
  return String(s).replace(/(^|[\s-])\w/g, (m) => m.toUpperCase());
}

/**
 * Renders an external link so that a dead or missing URL degrades to plain
 * text instead of breaking the page (R1.24).
 */
function externalLink(label, url) {
  const safe = typeof url === "string" ? url.trim() : "";
  if (!/^https?:\/\//i.test(safe)) {
    return el("span", { class: "meta", text: `${label} (link unavailable)` });
  }
  return el("a", { href: safe, rel: "noopener noreferrer nofollow", target: "_blank", text: label });
}

/** The four sections a student can reorder (R2.23). */
const PROFILE_SECTIONS = ["about", "skills", "projects", "experience"];

/**
 * R2.19, R2.20, R2.24 — one renderer for the public shape of a profile, used
 * by the public page and by the owner's preview, so a preview cannot drift
 * from what a visitor actually receives.
 *
 * A field the student keeps private is ABSENT from the API response. Absent
 * means the row or the whole section is not rendered: no heading, no
 * "undefined", no placeholder. Every value is written as text (R2.25).
 *
 * options.inquiry   — add the "interested in working with" call to action
 * options.projects  — false to leave the project evidence section out
 * options.nameTag / options.sectionTag — heading levels, so the preview can
 *   sit under an existing h2 without breaking the heading outline (R2.27)
 */
function profileBody(s, options = {}) {
  const sectionTag = options.sectionTag || "h2";
  const subTag = sectionTag === "h2" ? "h3" : "h4";
  const frag = document.createDocumentFragment();

  frag.appendChild(el(options.nameTag || "h1", { text: s.name || "Unnamed student" }));
  if (s.headline) frag.appendChild(el("p", { class: "lede", text: s.headline }));

  const panel = el("div", { class: "panel" });
  const facts = el("dl", { class: "facts" });
  const fact = (term, node) => {
    facts.appendChild(el("dt", { text: term }));
    facts.appendChild(el("dd", {}, [node]));
  };
  const asText = (value) => document.createTextNode(String(value));

  fact("Status", asText(titleCase(s.status || "Not stated")));
  fact("Program", asText(s.program || "Not stated"));
  if (s.availability) fact("Availability", asText(availabilityText(s)));
  if (s.location_text) fact("Location", asText(s.location_text));
  if (s.contact_email) {
    fact("Contact", el("a", { href: `mailto:${s.contact_email}`, text: s.contact_email }));
  }
  panel.appendChild(facts);

  if (s.links) {
    panel.appendChild(el(sectionTag, { text: "Professional links" }));
    const entries = Object.entries(s.links);
    if (entries.length === 0) {
      panel.appendChild(el("p", { class: "meta", text: "No public links provided." }));
    } else {
      const ul = el("ul", { class: "tags" });
      for (const [label, url] of entries) {
        ul.appendChild(el("li", {}, [externalLink(titleCase(label), url)]));
      }
      panel.appendChild(ul);
    }
  }

  if (options.inquiry) {
    panel.appendChild(el("p", {}, [
      el("a", {
        class: "btn",
        href: inquiryUrl("student", s.id, s.name),
        text: `Interested in working with ${String(s.name || "this student").split(" ")[0]}?`,
      }),
    ]));
  }
  frag.appendChild(panel);

  // R2.23 — the student's own order. Unknown values are dropped and missing
  // ones appended, so a stale stored order can neither lose a section nor
  // render one twice.
  const order = (Array.isArray(s.section_order) ? s.section_order : []).filter(
    (k, i, a) => PROFILE_SECTIONS.includes(k) && a.indexOf(k) === i
  );
  for (const k of PROFILE_SECTIONS) if (!order.includes(k)) order.push(k);

  for (const key of order) {
    const node = profileSection(key, s, { sectionTag, subTag, projects: options.projects !== false });
    if (node) frag.appendChild(node);
  }
  return frag;
}

/** One public section, or null when the student has nothing public to show. */
function profileSection(key, s, o) {
  const section = el("section");

  if (key === "about") {
    if (!s.bio && !s.education) return null;
    section.appendChild(el(o.sectionTag, { text: "About" }));
    if (s.bio) section.appendChild(el("p", { class: "prose", text: s.bio }));
    if (s.education) {
      section.appendChild(el(o.subTag, { text: "Education" }));
      section.appendChild(el("p", { class: "prose", text: s.education }));
    }
    return section;
  }

  if (key === "skills") {
    section.appendChild(el(o.sectionTag, { text: "Skills" }));
    const skills = s.skills || [];
    section.appendChild(
      skills.length ? tagList(skills) : el("p", { class: "meta", text: "No skills listed yet." })
    );
    return section;
  }

  if (key === "experience") {
    if (!s.experience) return null;
    section.appendChild(el(o.sectionTag, { text: "Experience" }));
    section.appendChild(el("p", { class: "prose", text: s.experience }));
    return section;
  }

  if (key === "projects") {
    if (!o.projects) return null;
    section.appendChild(el(o.sectionTag, { text: "Project evidence" }));
    const projects = s.projects || [];
    if (projects.length === 0) {
      section.appendChild(
        el("p", { class: "meta", text: "No public projects recorded for this student yet." })
      );
      return section;
    }
    const list = el("ul", { class: "cards" });
    for (const p of projects) {
      const li = el("li", { class: "card" });
      li.appendChild(el(o.subTag, {}, [el("a", { href: projectUrl(p.id), text: p.title })]));
      li.appendChild(el("p", { class: "meta", text: `Role on this project: ${p.role || "Contributor"}` }));
      // R3.15 — this student's own account of what they did, which is theirs to
      // write and nobody else's to rewrite (R3.11).
      if (p.contribution_statement) {
        li.appendChild(el("p", { class: "prose", text: p.contribution_statement }));
      }
      li.appendChild(el("p", { class: "headline", text: p.description || "" }));
      li.appendChild(tagList(p.technologies));
      // R3.20 — offer the playable demo from the profile too, not only from the
      // project page. externalLink degrades a bad URL to plain text (R3.22).
      if (p.playable_url) {
        li.appendChild(el("p", {}, [externalLink("Play demo", p.playable_url)]));
      }
      list.appendChild(li);
    }
    section.appendChild(list);
    return section;
  }

  return null;
}

function showNotice(container, message, type = "error") {
  container.innerHTML = "";
  container.appendChild(el("div", { class: `notice ${type}`, role: "status", text: message }));
}

/**
 * Cards tilt toward the pointer and carry a glare under it. Presentation only:
 * this sets four CSS variables and a class, and touches nothing else. One
 * delegated listener covers cards that are rendered after the page loads.
 * Skipped entirely on touch screens and for anyone who asked for less motion.
 */
(function cardTilt() {
  const fine = window.matchMedia("(hover: hover) and (pointer: fine)");
  const calm = window.matchMedia("(prefers-reduced-motion: reduce)");
  if (!fine.matches || calm.matches) return;

  const MAX = 10; // degrees
  let active = null;

  function reset(card) {
    card.classList.remove("is-tilting");
    card.style.setProperty("--rx", "0deg");
    card.style.setProperty("--ry", "0deg");
  }

  document.addEventListener("pointermove", (e) => {
    const card = e.target instanceof Element ? e.target.closest(".card") : null;
    if (active && active !== card) reset(active);
    active = card;
    if (!card) return;

    const r = card.getBoundingClientRect();
    const x = (e.clientX - r.left) / r.width;  // 0..1
    const y = (e.clientY - r.top) / r.height;  // 0..1
    card.classList.add("is-tilting");
    card.style.setProperty("--ry", `${((x - 0.5) * 2 * MAX).toFixed(2)}deg`);
    card.style.setProperty("--rx", `${((0.5 - y) * 2 * MAX).toFixed(2)}deg`);
    card.style.setProperty("--mx", `${(x * 100).toFixed(1)}%`);
    card.style.setProperty("--my", `${(y * 100).toFixed(1)}%`);
  }, { passive: true });

  document.addEventListener("pointerleave", () => { if (active) reset(active); active = null; });
})();

/**
 * Directory cards open in 3D: the clicked card lifts, turns toward the
 * visitor and grows to the centre of the screen, then the full page opens and
 * flips in. Presentation only: the link's own address is followed, modified
 * clicks (new tab, etc.) are left alone, and anyone who asked for less motion
 * gets the ordinary instant navigation.
 */
(function cardLaunch() {
  const calm = window.matchMedia("(prefers-reduced-motion: reduce)");
  const root = document.documentElement;
  try {
    if (sessionStorage.getItem("card-launch") === "1") {
      sessionStorage.removeItem("card-launch");
      if (!calm.matches) root.classList.add("from-card");
    }
  } catch (_) { /* storage blocked: no entrance animation */ }

  document.addEventListener("click", (e) => {
    if (calm.matches || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const link = e.target instanceof Element ? e.target.closest(".cards .card a[href]") : null;
    if (!link || link.target === "_blank" || link.origin !== location.origin) return;
    const card = link.closest(".card");
    if (document.querySelector(".launch-stage")) return;
    e.preventDefault();

    // A fixed-position copy of the card does the flight, so page layout and
    // scroll position are never disturbed.
    const r = card.getBoundingClientRect();
    const stage = el("div", { class: "launch-stage", "aria-hidden": "true" });
    const ghost = card.cloneNode(true);
    ghost.classList.remove("is-tilting");
    ghost.classList.add("is-launching");
    ghost.removeAttribute("style");
    Object.assign(ghost.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
    ghost.style.setProperty("--lx", `${(innerWidth / 2 - (r.left + r.width / 2)).toFixed(0)}px`);
    ghost.style.setProperty("--ly", `${(innerHeight / 2 - (r.top + r.height / 2)).toFixed(0)}px`);
    ghost.querySelectorAll("a, button").forEach((n) => n.setAttribute("tabindex", "-1"));
    stage.appendChild(ghost);
    document.body.appendChild(stage);
    card.style.visibility = "hidden";
    card.closest(".cards").classList.add("has-launch");
    try { sessionStorage.setItem("card-launch", "1"); } catch (_) { /* fine */ }
    let gone = false;
    const go = () => { if (!gone) { gone = true; location.assign(link.href); } };
    ghost.addEventListener("animationend", go, { once: true });
    setTimeout(go, 650);
    // Coming back with the Back button restores the page as it was.
    window.addEventListener("pageshow", (ev) => {
      if (!ev.persisted) return;
      stage.remove();
      card.style.visibility = "";
      card.closest(".cards").classList.remove("has-launch");
    }, { once: true });
  });
})();

/**
 * Scroll reveal and pointer spotlight. Presentation only: adds classes and two
 * CSS variables, never touches content or behaviour. Elements are hidden only
 * after this runs (html.reveal-ready), so without JavaScript, or for anyone
 * who asked for less motion, every element is simply visible. A watchdog
 * reveals anything still hidden after 2.5s, so content can never stay invisible.
 */
(function motion() {
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  if (!("IntersectionObserver" in window)) return;

  const SEL = ".card, main .panel, .row-list li, main h2";
  const root = document.documentElement;

  const io = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      e.target.classList.add("is-in");
      io.unobserve(e.target);
    }
  }, { rootMargin: "0px 0px -40px 0px", threshold: 0 });

  function watch(node) {
    if (!(node instanceof Element) || node.dataset.revealed) return;
    node.dataset.revealed = "1";
    // Stagger siblings in the same list so a grid of cards cascades in.
    const siblings = node.parentElement ? [...node.parentElement.children] : [];
    node.style.setProperty("--i", String(Math.max(0, siblings.indexOf(node))));
    io.observe(node);
  }
  function scan(scope) {
    if (scope instanceof Element && scope.matches(SEL)) watch(scope);
    if (scope.querySelectorAll) scope.querySelectorAll(SEL).forEach(watch);
  }

  root.classList.add("reveal-ready");
  scan(document);
  new MutationObserver((muts) => {
    for (const m of muts) m.addedNodes.forEach(scan);
  }).observe(document.body, { childList: true, subtree: true });

  setInterval(() => {
    document.querySelectorAll("[data-revealed]:not(.is-in)").forEach((n) => {
      const r = n.getBoundingClientRect();
      if (r.top < innerHeight && r.bottom > 0) n.classList.add("is-in");
    });
  }, 2500);

  // A faint glow follows the pointer across the night sky (desktop only).
  if (window.matchMedia("(hover: hover) and (pointer: fine)").matches) {
    root.classList.add("has-spotlight");
    let raf = 0, px = 0, py = 0;
    document.addEventListener("pointermove", (e) => {
      px = e.clientX; py = e.clientY;
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        root.style.setProperty("--px", `${px}px`);
        root.style.setProperty("--py", `${py}px`);
      });
    }, { passive: true });
  }
})();
