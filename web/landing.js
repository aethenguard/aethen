// Fills the hero's CA from /api/site (set on /admin). Until it is set it says "Soon".
// Any element marked data-ticker (write <span class="ticker hush" data-ticker>$****</span>) shows the token
// ticker censored until a CA is posted; the server does not send the ticker before that, so it is not in the page.
(async () => {
  const $ = (s) => document.getElementById(s);
  let links;
  try {
    const r = await fetch("api/site");
    if (!r.ok) return;
    links = await r.json();
  } catch { return; }
  if (links.revealed && links.ticker) {
    for (const t of document.querySelectorAll("[data-ticker]")) {
      t.textContent = "$" + links.ticker;
      t.title = "Ticker";
      void t.offsetWidth; // lay out the blurred state first, so removing it fades clear
      t.classList.remove("hush");
    }
  }
  if (links.ca) {
    $("caText").textContent = links.ca;
    $("caText").title = links.ca;
    $("caPill").classList.remove("soon");
    const b = $("caCopy");
    b.hidden = false;
    b.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(links.ca);
        b.textContent = "Copied"; b.classList.add("done");
      } catch {
        // clipboard blocked (plain http on another host): select the text so the user can copy it
        const range = document.createRange(); range.selectNodeContents($("caText"));
        const sel = getSelection(); sel.removeAllRanges(); sel.addRange(range);
        b.textContent = "Press Ctrl+C";
      }
      setTimeout(() => { b.textContent = "Copy"; b.classList.remove("done"); }, 1600);
    });
  }
})();

// CA, X and GitHub buttons in the navbar and the footer: same links as the hero (set on /admin). CA copies on
// click; X and GitHub open their pages.
(async () => {
  const pairs = [["navCa", "navCaText", "navX", "navGh"], ["footCa", "footCaText", "footX", "footGh"]]
    .map((ids) => ids.map((id) => document.getElementById(id)))
    .filter(([ca, t, x]) => ca && t && x);
  if (!pairs.length) return;
  let links;
  try { const r = await fetch("api/site"); if (!r.ok) return; links = await r.json(); } catch { return; }
  for (const [ca, caText, x, gh] of pairs) {
    if (links.ca) {
      const short = links.ca.length > 14 ? links.ca.slice(0, 6) + "…" + links.ca.slice(-4) : links.ca;
      caText.textContent = short;
      ca.classList.remove("soon");
      ca.title = "Copy contract address: " + links.ca;
      ca.addEventListener("click", async () => {
        try { await navigator.clipboard.writeText(links.ca); caText.textContent = "Copied"; ca.classList.add("done"); }
        catch { caText.textContent = links.ca; }
        setTimeout(() => { caText.textContent = short; ca.classList.remove("done"); }, 1500);
      });
    }
    if (links.x && /^https:\/\//.test(links.x)) {
      x.href = links.x;
      x.classList.remove("soon");
      x.setAttribute("aria-label", "Aethen on X");
      x.title = "Aethen on X";
    }
    if (gh && links.github && /^https:\/\/(www\.)?github\.com\//.test(links.github)) {
      gh.href = links.github;
      gh.classList.remove("soon");
      gh.setAttribute("aria-label", "Aethen on GitHub");
      gh.title = "Aethen on GitHub";
    }
  }
})();

// "Get started" film. Plays web/media/aethen.(webm|mp4) when one is there; otherwise draws its own looping
// scene: a slow push toward an orange-rimmed moon, stars drifting past, embers rising from the horizon and
// receipts (small lights) travelling along an orbit. Pauses when off screen or when the user presses pause.
(() => {
  const section = document.getElementById("film"), canvas = document.getElementById("filmScene");
  const video = document.getElementById("filmVideo"), toggle = document.getElementById("filmToggle");
  if (!section || !canvas || !video || !toggle) return;
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  let useVideo = false, userPaused = still, visible = false, raf = 0, last = 0, t = 0;

  // a clip, if the site has one (the server says which files exist, so a missing one is never requested)
  video.addEventListener("loadeddata", () => {
    useVideo = true; video.hidden = false; canvas.style.display = "none"; cancelAnimationFrame(raf); sync();
  }, { once: true });
  fetch("api/film").then((r) => (r.ok ? r.json() : { clips: [] })).then(({ clips = [] }) => {
    const src = clips.find((c) => video.canPlayType(c.endsWith(".webm") ? "video/webm" : "video/mp4"));
    if (src) { video.src = src; video.load(); }
  }).catch(() => { /* no clip: keep the drawn scene */ });

  // the drawn scene
  const ctx = canvas.getContext("2d");
  let W = 0, H = 0, dpr = 1;
  const rnd = (a, b) => a + Math.random() * (b - a);
  const stars = Array.from({ length: 260 }, () => ({ x: rnd(-1, 1), y: rnd(-1, 1), z: rnd(0.05, 1), tw: rnd(0, 6.28) }));
  const embers = Array.from({ length: 46 }, () => newEmber(true));
  function newEmber(anywhere) { return { x: rnd(0.1, 0.9), y: anywhere ? rnd(0.45, 1) : rnd(0.82, 0.98), v: rnd(0.012, 0.035), r: rnd(0.6, 1.8), a: rnd(0.3, 0.9), sway: rnd(0, 6.28) }; }
  const receipts = Array.from({ length: 5 }, (_, i) => ({ p: i / 5, v: rnd(0.018, 0.03) }));

  function size() {
    const r = canvas.getBoundingClientRect();
    dpr = Math.min(devicePixelRatio || 1, 1.5);
    W = Math.max(1, Math.round(r.width)); H = Math.max(1, Math.round(r.height));
    canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  function frame(now) {
    const dt = Math.min(0.05, (now - (last || now)) / 1000); last = now; t += dt;
    const push = 1 + 0.035 * Math.sin(t / 9); // slow camera push in and out
    const cx = W / 2, cy = H * 0.48;
    ctx.globalCompositeOperation = "source-over";
    const bg = ctx.createRadialGradient(cx, H * 0.95, 10, cx, H * 0.7, Math.max(W, H));
    bg.addColorStop(0, "#1a0d05"); bg.addColorStop(0.35, "#07060a"); bg.addColorStop(1, "#020203");
    ctx.fillStyle = bg; ctx.fillRect(0, 0, W, H);

    // stars drifting toward the viewer
    ctx.globalCompositeOperation = "lighter";
    for (const s of stars) {
      s.z -= dt * 0.035; if (s.z <= 0.04) { s.x = rnd(-1, 1); s.y = rnd(-1, 1); s.z = 1; }
      const k = (0.55 / s.z) * push, x = cx + s.x * W * 0.5 * k, y = cy + s.y * H * 0.5 * k;
      if (x < -10 || x > W + 10 || y < -10 || y > H + 10) continue;
      const b = Math.min(1, (1 - s.z) * 1.3) * (0.65 + 0.35 * Math.sin(t * 2 + s.tw));
      const len = (1 - s.z) * 5;
      ctx.strokeStyle = `rgba(235,238,255,${b * 0.85})`; ctx.lineWidth = Math.max(0.6, (1 - s.z) * 1.6);
      ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x + s.x * len, y + s.y * len); ctx.stroke();
    }

    // the moon: a dark disc whose top edge is the horizon, with a warm rim
    const R = Math.max(W, H) * 1.15 * push, mx = cx, my = H * 0.86 + R;
    ctx.globalCompositeOperation = "source-over";
    const body = ctx.createRadialGradient(mx, my - R, R * 0.05, mx, my - R * 0.4, R);
    body.addColorStop(0, "#2a1608"); body.addColorStop(0.12, "#120a06"); body.addColorStop(0.5, "#060506"); body.addColorStop(1, "#030304");
    ctx.fillStyle = body; ctx.beginPath(); ctx.arc(mx, my, R, 0, Math.PI * 2); ctx.fill();
    ctx.globalCompositeOperation = "lighter";
    for (const [w, a, blur] of [[18, 0.10, 40], [6, 0.35, 18], [2, 0.9, 6]]) {
      ctx.save(); ctx.shadowColor = "rgba(255,150,70,1)"; ctx.shadowBlur = blur;
      const g = ctx.createLinearGradient(mx - R * 0.6, 0, mx + R * 0.6, 0);
      g.addColorStop(0, "rgba(255,140,60,0)"); g.addColorStop(0.3, `rgba(255,160,80,${a * 0.6})`); g.addColorStop(0.5, `rgba(255,214,170,${a})`); g.addColorStop(0.7, `rgba(255,160,80,${a * 0.6})`); g.addColorStop(1, "rgba(255,140,60,0)");
      ctx.strokeStyle = g; ctx.lineWidth = w; ctx.beginPath(); ctx.arc(mx, my, R, Math.PI * 1.25, Math.PI * 1.75); ctx.stroke(); ctx.restore();
    }
    // a glint sliding along the rim
    const ga = Math.PI * 1.5 + Math.sin(t / 5) * 0.22, gx = mx + Math.cos(ga) * R, gy = my + Math.sin(ga) * R;
    const glint = ctx.createRadialGradient(gx, gy, 0, gx, gy, 160);
    glint.addColorStop(0, "rgba(255,236,214,.9)"); glint.addColorStop(0.15, "rgba(255,180,110,.35)"); glint.addColorStop(1, "rgba(255,140,60,0)");
    ctx.fillStyle = glint; ctx.fillRect(gx - 160, gy - 160, 320, 320);
    // a soft dawn above the horizon
    const dawn = ctx.createRadialGradient(cx, H * 0.86, 0, cx, H * 0.86, W * 0.55);
    dawn.addColorStop(0, `rgba(255,150,70,${0.16 + 0.04 * Math.sin(t / 3)})`); dawn.addColorStop(1, "rgba(255,150,70,0)");
    ctx.fillStyle = dawn; ctx.fillRect(0, 0, W, H);

    // an orbit with receipts riding it
    const ox = cx, oy = H * 0.84, orx = W * 0.46 * push, ory = H * 0.1 * push;
    ctx.strokeStyle = "rgba(255,190,130,.10)"; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.ellipse(ox, oy, orx, ory, -0.05, Math.PI, Math.PI * 2); ctx.stroke();
    for (const r of receipts) {
      r.p = (r.p + dt * r.v) % 1;
      const a = Math.PI + r.p * Math.PI, x = ox + Math.cos(a) * orx, y = oy + Math.sin(a) * ory;
      const fade = Math.sin(r.p * Math.PI);
      const g = ctx.createRadialGradient(x, y, 0, x, y, 14);
      g.addColorStop(0, `rgba(255,230,200,${0.95 * fade})`); g.addColorStop(0.3, `rgba(255,170,100,${0.45 * fade})`); g.addColorStop(1, "rgba(255,140,60,0)");
      ctx.fillStyle = g; ctx.fillRect(x - 14, y - 14, 28, 28);
    }

    // embers rising from the horizon
    for (const e of embers) {
      e.y -= e.v * dt * 3; e.sway += dt;
      if (e.y < 0.35) Object.assign(e, newEmber(false));
      const x = e.x * W + Math.sin(e.sway) * 8, y = e.y * H, life = Math.min(1, (e.y - 0.35) / 0.25);
      ctx.fillStyle = `rgba(255,180,110,${e.a * life})`;
      ctx.beginPath(); ctx.arc(x, y, e.r, 0, Math.PI * 2); ctx.fill();
    }
    ctx.globalCompositeOperation = "source-over";
    raf = requestAnimationFrame(frame);
  }

  function sync() {
    const run = visible && !userPaused;
    toggle.classList.toggle("paused", !run && userPaused);
    toggle.setAttribute("aria-label", userPaused ? "Play the film" : "Pause the film");
    if (useVideo) { run ? video.play().catch(() => {}) : video.pause(); return; }
    cancelAnimationFrame(raf);
    if (run) { last = 0; raf = requestAnimationFrame(frame); }
    else if (!t) { size(); frame(performance.now()); cancelAnimationFrame(raf); } // draw one still frame
  }

  size();
  addEventListener("resize", () => { size(); if (!useVideo && (userPaused || !visible)) { frame(performance.now()); cancelAnimationFrame(raf); } });
  new IntersectionObserver(([e]) => { visible = e.isIntersecting; sync(); }, { rootMargin: "100px" }).observe(section);
  toggle.addEventListener("click", () => { userPaused = !userPaused; sync(); });
  frame(performance.now()); cancelAnimationFrame(raf);
  sync();
})();

// The constellation behind the hero: agents and vendors as small stars joined by faint lines, spread over the
// hero from the top of the page down to just above the cards (the cards sit on plain sky). Payments run
// along the lines as small lights. There are fewer stars right behind the words, so they stay easy to read.
// About 30 frames a second, paused off screen, still when the user prefers less motion.
(() => {
  const canvas = document.getElementById("constellation"), hero = document.querySelector(".l-hero");
  const row = document.querySelector(".l-hero .row"), cards = document.querySelector(".l-hero .planet");
  if (!canvas || !hero || !row) return;
  const ctx = canvas.getContext("2d");
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const TAU = Math.PI * 2, rnd = (a, b) => a + Math.random() * (b - a);
  let W = 0, H = 0, small = false, raf = 0, last = 0, visible = true, t = 0;
  let nodes = [], links = [], pulses = [], next = 0, text = null, rowY = 0;

  function sprite(stops) {
    const c = document.createElement("canvas"); c.width = c.height = 64;
    const g = c.getContext("2d"), gr = g.createRadialGradient(32, 32, 0, 32, 32, 32);
    for (const [o, col] of stops) gr.addColorStop(o, col);
    g.fillStyle = gr; g.fillRect(0, 0, 64, 64); return c;
  }
  const warm = sprite([[0, "rgba(255,236,214,1)"], [0.35, "rgba(255,176,106,.45)"], [1, "rgba(255,150,70,0)"]]);
  const stamp = (img, x, y, r, a) => { if (a <= 0.01) return; ctx.globalAlpha = Math.min(1, a); ctx.drawImage(img, x - r, y - r, r * 2, r * 2); };

  // stars over the whole area, thinner behind the words; each joined to its nearest neighbours (short links only)
  function build() {
    const n = Math.round((W * H) / (small ? 7000 : 11000)), maxLen = small ? 110 : 170;
    nodes = [];
    for (let tries = 0; nodes.length < n && tries < n * 20; tries++) {
      const x = rnd(0, W), y = rnd(0, H);
      if (text) { const d = Math.hypot((x - text.x) / text.rx, (y - text.y) / text.ry); if (d < 1 && Math.random() > 0.15) continue; }
      nodes.push({ x, y, tw: rnd(0, TAU), big: Math.random() < 0.15 });
    }
    links = [];
    const has = (i, j) => links.some(([a, b]) => (a === i && b === j) || (a === j && b === i));
    nodes.forEach((p, i) => {
      const near = nodes.map((q, j) => [j, Math.hypot(q.x - p.x, q.y - p.y)]).filter(([j, d]) => j !== i && d < maxLen).sort((a, b) => a[1] - b[1]).slice(0, 2);
      for (const [j] of near) if (!has(i, j)) links.push([i, j]);
    });
    pulses = []; next = 0;
  }

  // the canvas covers the hero from its top to just above the cards
  function size() {
    const r = row.getBoundingClientRect(), h = hero.getBoundingClientRect();
    small = hero.clientWidth < 640;
    const end = cards ? cards.getBoundingClientRect().top - h.top - 24 : h.height;
    canvas.style.height = Math.max(200, Math.round(end)) + "px";
    const c = canvas.getBoundingClientRect(), dpr = Math.min(devicePixelRatio || 1, 1.5);
    W = Math.round(c.width); H = Math.round(c.height);
    canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    // keep the lines off the words: an ellipse around the headline, text and buttons (left column on wide screens)
    const parts = [...document.querySelectorAll(".l-hero .badge, .l-hero h1, .l-hero > .lede, .l-hero .row")].map((e) => e.getBoundingClientRect()).filter((b) => b.width > 0);
    rowY = r.bottom - c.top;
    if (parts.length) {
      const L = Math.min(...parts.map((p) => p.left)), R = Math.max(...parts.map((p) => p.right));
      const T = Math.min(...parts.map((p) => p.top)), B = Math.max(...parts.map((p) => p.bottom));
      text = { x: (L + R) / 2 - c.left, y: (T + B) / 2 - c.top, rx: Math.min((R - L) / 2 + 30, 480), ry: (B - T) / 2 + 20 };
    } else text = null;
    build();
  }

  function step(dt) {
    t += dt;
    next -= dt;
    if (next <= 0 && links.length) {
      const l = links[Math.floor(Math.random() * links.length)];
      pulses.push({ a: Math.random() < 0.5 ? l[0] : l[1], b: 0, l, k: 0, v: rnd(0.5, 0.9) });
      const p = pulses[pulses.length - 1]; p.b = p.a === l[0] ? l[1] : l[0];
      next = (small ? rnd(0.25, 0.5) : rnd(0.1, 0.25)) * (1100 / Math.max(400, W));
    }
    for (let i = pulses.length - 1; i >= 0; i--) { const p = pulses[i]; p.k += dt * p.v; if (p.k >= 1) pulses.splice(i, 1); }
  }

  function draw() {
    ctx.globalAlpha = 1; ctx.globalCompositeOperation = "source-over";
    ctx.clearRect(0, 0, W, H);
    // soft, thin lines around the words; firmer ones from under the buttons down (eased over 160px)
    for (const [a, b] of links) {
      const f = Math.max(0, Math.min(1, ((nodes[a].y + nodes[b].y) / 2 - rowY) / 160));
      ctx.lineWidth = 1 + 0.6 * f; ctx.strokeStyle = `rgba(255,200,150,${0.14 + 0.06 * f})`;
      ctx.beginPath(); ctx.moveTo(nodes[a].x, nodes[a].y); ctx.lineTo(nodes[b].x, nodes[b].y); ctx.stroke();
    }
    ctx.globalCompositeOperation = "lighter";
    for (const p of pulses) {
      const A = nodes[p.a], B = nodes[p.b], x = A.x + (B.x - A.x) * p.k, y = A.y + (B.y - A.y) * p.k;
      stamp(warm, x, y, small ? 5 : 6, 0.9 * Math.min(1, p.k * 6, (1 - p.k) * 6));
    }
    for (const n of nodes) stamp(warm, n.x, n.y, n.big ? 6.5 : 4.5, 0.35 + 0.35 * Math.sin(t * 1.5 + n.tw));
    ctx.globalCompositeOperation = "source-over"; ctx.globalAlpha = 1;
  }

  function frame(now) {
    raf = requestAnimationFrame(frame);
    if (last && now - last < 32) return; // about 30 frames a second
    step(Math.min(0.1, (now - (last || now)) / 1000)); last = now;
    draw();
  }
  function run() { cancelAnimationFrame(raf); if (visible && !still) { last = 0; raf = requestAnimationFrame(frame); } }
  let sized = "";
  const key = () => hero.clientWidth + "x" + hero.clientHeight + "x" + Math.round(row.getBoundingClientRect().bottom - hero.getBoundingClientRect().top);
  function refit() { const k = key(); if (k === sized) return; sized = k; size(); draw(); }
  addEventListener("resize", refit); // phones fire this while scrolling (the address bar); only a new layout redraws
  new IntersectionObserver(([e]) => { visible = e.isIntersecting; run(); }).observe(hero);
  function start() { sized = key(); size(); for (let i = 0; i < 60; i++) step(1 / 30); draw(); canvas.classList.add("ready"); run(); }
  (document.fonts?.ready || Promise.resolve()).then(() => setTimeout(start, 0));
  addEventListener("load", refit);
})();

// Where the hero ends, for the extra stars below it (see main::before in app.css).
(() => {
  const main = document.querySelector("main"), hero = document.querySelector(".l-hero");
  if (!main || !hero) return;
  const set = () => {
    main.style.setProperty("--hero-end", `${hero.offsetTop + hero.offsetHeight}px`);
    main.style.setProperty("--page-w", `${document.documentElement.clientWidth}px`); // 100vw would include the scrollbar
  };
  set(); addEventListener("resize", set); addEventListener("load", set);
})();

// The nav slides away while scrolling down past the hero top and comes back on any scroll up.
(() => {
  const nav = document.querySelector(".l-nav");
  if (!nav) return;
  let last = scrollY;
  addEventListener("scroll", () => {
    const y = scrollY;
    if (Math.abs(y - last) < 6) return;
    nav.classList.toggle("away", y > last && y > 160 && !nav.matches(":focus-within") && !document.querySelector("#walletMenu:not([hidden])"));
    last = y;
  }, { passive: true });
})();

// Looping CSS effects (running edge lights, floating bubbles, pulses) pause while their section is off screen.
(() => {
  if (!("IntersectionObserver" in window)) return;
  const parts = document.querySelectorAll("main > section, .site-foot");
  const io = new IntersectionObserver((list) => { for (const e of list) e.target.classList.toggle("rest", !e.isIntersecting); }, { rootMargin: "120px 0px" });
  parts.forEach((p) => io.observe(p));
})();

// Section links (Features, How it works, Proof, Back to top) scroll without a hash in the address bar.
// /features, /how, /proof and /preview open this page at that section; old #features links are tidied.
(() => {
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const goTo = (id, smooth) => {
    const el = id === "top" ? null : document.getElementById(id);
    if (el) el.scrollIntoView({ behavior: smooth && !reduce ? "smooth" : "auto" });
    else scrollTo({ top: 0, behavior: smooth && !reduce ? "smooth" : "auto" });
  };
  document.addEventListener("click", (e) => {
    const a = e.target.closest?.('a[href^="#"]');
    if (!a || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const id = a.getAttribute("href").slice(1);
    if (id && id !== "top" && !document.getElementById(id)) return;
    e.preventDefault();
    goTo(id || "top", true);
  });
  const ALIAS = { budget: "film" }; // /budget opens the "Give your agent a budget" section
  const raw = location.hash.slice(1) || location.pathname.replace(/^\/+|\/+$/g, "");
  const start = ALIAS[raw] || raw;
  if (start && document.getElementById(start)) {
    history.replaceState(null, "", "/" + location.search);
    addEventListener("load", () => goTo(start, false), { once: true });
    goTo(start, false);
  }
  addEventListener("hashchange", () => {
    const id = location.hash.slice(1);
    if (!id || (id !== "top" && !document.getElementById(id))) return;
    history.replaceState(null, "", location.pathname + location.search);
    goTo(id, false);
  });
})();

// Live proof from /api/proof: the latest root this instance wrote to its SealAnchor contract, with the
// explorer link, so the "anchored" claim on this page can be checked on chain.
(async () => {
  const $ = (s) => document.getElementById(s);
  if (!$("proofRoot")) return;
  const set = (id, text, href) => {
    const el = $(id);
    el.textContent = "";
    if (!href) { el.textContent = text; return; }
    const a = document.createElement("a");
    a.href = href; a.target = "_blank"; a.rel = "noopener noreferrer"; a.textContent = text;
    el.append(a);
  };
  let p;
  try { const r = await fetch("api/proof"); if (!r.ok) throw 0; p = await r.json(); }
  catch { set("proofRoot", "unavailable"); set("proofTx", "unavailable"); set("proofCount", "–"); return; }
  const last = p.latest?.[0];
  set("proofRoot", last ? `0x${last.root.slice(0, 6)}…${last.root.slice(-4)}` : "none yet");
  set("proofTx", last ? `${last.tx.slice(0, 8)}…${last.tx.slice(-4)}` : "none yet", last?.tx_url);
  set("proofCount", p.anchor ? `${p.anchored} of ${p.seals}` : "anchor off", p.anchor?.contract_url);
})();
