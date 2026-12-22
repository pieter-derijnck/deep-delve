"use strict";

const $ = (id) => document.getElementById(id);
let runId = null;
let busy = false;
let lastTorches = 3;
let lastBanned = 0;

async function api(path, body) {
  const res = await fetch(path, {
    method: body ? "POST" : "GET",
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Something went wrong with the server.");
  return data;
}

function show(screen) {
  document.querySelectorAll(".screen").forEach((s) => s.classList.remove("active"));
  $("screen-" + screen).classList.add("active");
  window.scrollTo(0, 0);
}

function toast(text) {
  const t = $("toast");
  t.textContent = text;
  t.classList.add("show");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove("show"), 2600);
}

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined && text !== null) e.textContent = text;
  return e;
}

function playerName() {
  const name = $("name").value.trim();
  localStorage.setItem("deepdelve-name", name);
  return name;
}

/* ================= "Did you mean ...?" pop-up ================= */

let suggestResolve = null;

/** Shows the pop-up. Resolves with the chosen answer, or null for "No, let me change it". */
function askSuggestion(typed, suggestions) {
  closeSuggestion(null);
  $("suggest-typed").textContent = typed;
  const box = $("suggest-options");
  box.replaceChildren();
  suggestions.forEach((name, i) => {
    const b = el("button", i === 0 ? "btn primary" : "btn", name);
    b.type = "button";
    b.addEventListener("click", () => closeSuggestion(name));
    box.append(b);
  });
  $("suggest").hidden = false;
  box.firstChild.focus();
  return new Promise((resolve) => { suggestResolve = resolve; });
}

function closeSuggestion(value) {
  $("suggest").hidden = true;
  const r = suggestResolve;
  suggestResolve = null;
  if (r) r(value);
}

$("suggest-no").addEventListener("click", () => closeSuggestion(null));
$("suggest").addEventListener("click", (e) => { if (e.target === $("suggest")) closeSuggestion(null); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && suggestResolve) closeSuggestion(null); });

/* ================= Leaderboard ================= */

async function loadBoard() {
  try {
    const b = await api("/api/leaderboard");
    const runs = $("board-runs");
    runs.replaceChildren();
    if (!b.runs.length) runs.append(el("li", "muted", "Nobody has gone down yet."));
    b.runs.forEach((r) => {
      const li = el("li");
      li.append(el("span", "", r.name), el("span", "", `${r.depth} m · ${r.score} 💎 · ${r.rank}`));
      runs.append(li);
    });
    const players = $("board-players");
    players.replaceChildren();
    b.players.forEach((p) => {
      const pct = p.total_answered ? Math.round((100 * p.total_correct) / p.total_answered) : 0;
      const li = el("li");
      li.append(el("span", "", `${p.name} (${p.rank})`),
        el("span", "", `best ${p.best_depth} m · ${pct}% right · ⚔ ${p.showdowns_won}/${p.showdowns_played} won`));
      players.append(li);
    });
    const hardest = $("board-hardest");
    hardest.replaceChildren();
    b.hardest.forEach((h) => {
      const li = el("li");
      li.append(el("span", "", h.question), el("span", "", `${h.pct}% right`));
      hardest.append(li);
    });
    $("hardest-wrap").hidden = !b.hardest.length;
  } catch (e) {
    /* the leaderboard is not critical */
  }
}

/* ================= Solo ================= */

function renderState(s) {
  document.body.className = "zone-" + s.zone;
  $("zone-name").textContent = s.zone_name;
  $("score").textContent = s.score;
  $("streak").textContent = s.streak;
  $("depth").textContent = s.depth;
  $("rank").textContent = s.rank;

  const torches = $("torches");
  torches.replaceChildren();
  for (let i = 0; i < s.max_torches; i++) {
    const t = el("span", i < s.torches ? "" : "off", "🔥");
    if (i === s.torches && s.torches < lastTorches) t.classList.add("lose");
    torches.append(t);
  }
  lastTorches = s.torches;
  lastBanned = s.banned || 0;

  const pct = Math.min(100, (s.depth / 2000) * 100);
  $("depth-fill").style.height = pct + "%";
  $("climber").style.top = pct + "%";
  const zp = s.zone_progress === null ? 100 : (100 * s.zone_progress) / s.zone_size;
  $("zone-bar").style.width = zp + "%";
  timeLimit = s.time_limit || 45;
}

/* Solo timer: when it runs out a torch goes out. The server checks the time too. */
let timeLimit = 45;
let soloDeadline = 0;
let soloTick = null;

function startSoloTimer(seconds) {
  soloDeadline = Date.now() + seconds * 1000;
  clearInterval(soloTick);
  soloTick = setInterval(updateSoloTimer, 250);
  updateSoloTimer();
}

function stopSoloTimer() {
  clearInterval(soloTick);
  soloTick = null;
}

function updateSoloTimer() {
  const left = Math.max(0, (soloDeadline - Date.now()) / 1000);
  $("solo-time").textContent = `${Math.ceil(left)}s`;
  $("solo-timer").style.width = `${(100 * left) / timeLimit}%`;
  document.querySelector(".solo-timer").classList.toggle("low", left <= 10);
  if (left <= 0 && runId) {
    stopSoloTimer();
    closeSuggestion(null);
    submitSolo(true, true);
  }
}

function renderQuestion(q) {
  $("q-cat").textContent = q.category;
  $("q-diff").textContent = "◆".repeat(q.difficulty) + "◇".repeat(4 - Math.min(q.difficulty, 4));
  $("q-text").textContent = q.question;
  const info = [];
  if (q.type === "list") info.push(`${q.options} valid answers · rarer = more points`);
  if (q.type === "list" && lastBanned) info.push(lastBanned === 1 ? "⛏ the most obvious answer doesn't count this deep" : `⛏ the ${lastBanned} most obvious answers don't count this deep`);
  if (q.pct_correct !== null) info.push(`${q.pct_correct}% of explorers got this right`);
  $("q-pct").textContent = info.join(" · ");
  $("hint").textContent = "";
  $("btn-hint").disabled = false;
  const a = $("answer");
  a.value = "";
  a.focus();
}

function soloQuestion(q, state) {
  renderQuestion(q);
  startSoloTimer(state.time_left ?? state.time_limit ?? 45);
}

function feedback(target, parts) {
  $(target).replaceChildren(...parts);
}

async function startSolo() {
  $("start-error").textContent = "";
  try {
    const d = await api("/api/start", { name: playerName() });
    runId = d.run_id;
    lastTorches = d.state.torches;
    feedback("feedback", []);
    show("game");
    renderState(d.state);
    soloQuestion(d.question, d.state);
  } catch (e) {
    $("start-error").textContent = e.message;
  }
}

async function submitSolo(skip, timeout = false, chosen = null) {
  if ((busy && !timeout) || !runId) return;
  const answer = chosen ?? $("answer").value;
  if (!skip && !answer.trim()) return $("answer").focus();
  if (timeout) await waitIdle();
  busy = true;
  let retry = null;
  try {
    const d = await api(skip ? "/api/skip" : "/api/answer", { run_id: runId, answer, timeout });
    const panel = document.querySelector(".question-panel");
    panel.classList.remove("shake", "pulse");
    void panel.offsetWidth;

    if (d.result === "suggest") {
      busy = false;
      const pick = await askSuggestion(d.typed, d.suggestions);
      if (pick && runId) retry = pick;
      else { feedback("feedback", []); $("answer").select(); }
      return;
    }
    if (d.result === "invalid" || d.result === "obvious") {
      feedback("feedback", [el("span", "close", (d.result === "invalid" ? "✘ " : "⛏ ") + d.message)]);
      panel.classList.add("shake");
      $("answer").select();
      return;
    }

    stopSoloTimer();
    if (d.result === "correct") {
      const parts = [el("span", "good", `✔ ${d.answer}! +${d.points} 💎  ·  ${d.meters} m deeper`)];
      if (d.rarity !== undefined) {
        parts.push(el("span", "fix", `Said by about ${d.said_by}% of explorers · rarity ${d.rarity}/100`));
      }
      feedback("feedback", parts);
      panel.classList.add("pulse");
    } else {
      const fix = el("span", "fix");
      fix.append("Valid answers included: ", el("b", "", d.answer));
      feedback("feedback", [el("span", "bad", d.reason === "timeout" ? "⏰ Time's up! A torch goes out." : "🏳 You gave up. A torch goes out."), fix]);
      panel.classList.add("shake");
    }

    if (d.new_zone) toast(`⛏ New layer: ${d.new_zone}${d.found_torch ? " · 🛢 +1 torch!" : ""}`);

    renderState(d.state);
    if (d.game_over) setTimeout(() => gameOver(d), 1600);
    else soloQuestion(d.question, d.state);
  } catch (e) {
    feedback("feedback", [el("span", "bad", e.message)]);
  } finally {
    busy = false;
    if (retry) submitSolo(false, false, retry);
  }
}

/** Waits for a request in flight to finish (used when the timer runs out mid-answer). */
async function waitIdle() {
  for (let i = 0; i < 40 && busy; i++) await new Promise((r) => setTimeout(r, 100));
}

async function hint() {
  if (!runId) return;
  try {
    const d = await api("/api/hint", { run_id: runId });
    $("hint").textContent = d.hint;
    $("btn-hint").disabled = true;
    $("answer").focus();
  } catch (e) {
    feedback("feedback", [el("span", "bad", e.message)]);
  }
}

async function quitSolo() {
  if (!runId || busy) return;
  try {
    const d = await api("/api/quit", { run_id: runId });
    stopSoloTimer();
    gameOver(d, true);
  } catch (e) {
    feedback("feedback", [el("span", "bad", e.message)]);
  }
}

function gameOver(d, climbedOut) {
  const s = d.state;
  document.querySelector("#screen-over h1").textContent = climbedOut ? "You climb back to daylight" : "Your last torch goes out…";
  $("over-depth").textContent = s.depth;
  $("over-detail").textContent =
    `${s.correct} right answers · ${s.score} 💎 · rank: ${s.rank} · #${d.position} on the leaderboard`;
  $("over-best").textContent = s.depth >= d.best_depth && s.depth > 0
    ? "🏆 New personal record!" : `Your record: ${d.best_depth} m`;
  runId = null;
  show("over");
}

/* ================= Showdown ================= */

let sd = null; // { code, token }
let sdTimer = null;
let sdLast = null;
let sdRoundShown = 0;

function saveSd() {
  if (sd) sessionStorage.setItem("deepdelve-sd", JSON.stringify(sd));
  else sessionStorage.removeItem("deepdelve-sd");
}

async function createShowdown() {
  $("start-error").textContent = "";
  try {
    sd = await api("/api/showdown/create", { name: playerName(), rounds: Number($("sd-rounds").value) });
    enterShowdown();
  } catch (e) {
    $("start-error").textContent = e.message;
  }
}

async function joinShowdown() {
  $("start-error").textContent = "";
  try {
    sd = await api("/api/showdown/join", { name: playerName(), code: $("join-code").value });
    enterShowdown();
  } catch (e) {
    $("start-error").textContent = e.message;
  }
}

function enterShowdown() {
  saveSd();
  history.replaceState(null, "", "#" + sd.code);
  document.body.className = "zone-2";
  sdRoundShown = 0;
  show("showdown");
  pollShowdown();
  clearInterval(sdTimer);
  sdTimer = setInterval(pollShowdown, 1000);
}

function leaveShowdown() {
  clearInterval(sdTimer);
  sd = null;
  saveSd();
  history.replaceState(null, "", "/");
  document.body.className = "zone-0";
  loadBoard();
  show("start");
}

async function pollShowdown() {
  if (!sd) return;
  try {
    const s = await api(`/api/showdown/state?code=${encodeURIComponent(sd.code)}&token=${encodeURIComponent(sd.token)}`);
    renderShowdown(s);
  } catch (e) {
    if (/no showdown|not in this/i.test(e.message)) {
      leaveShowdown();
      $("start-error").textContent = e.message;
    }
  }
}

function chips(target, players, mode) {
  const box = $(target);
  box.replaceChildren();
  players.forEach((p) => {
    const c = el("span", "chip");
    if (!p.online) c.classList.add("off");
    if (mode === "answer" && p.answered) c.classList.add("done");
    c.append(el("span", "", (p.host ? "👑 " : "") + p.name));
    if (mode === "answer") c.append(el("span", "", p.answered ? "✔" : "…"));
    if (mode === "score") c.append(el("span", "pts", String(p.score)));
    box.append(c);
  });
}

function sdSection(name) {
  for (const s of ["lobby", "question", "reveal", "final"]) $("sd-" + s).hidden = s !== name;
}

function renderShowdown(s) {
  sdLast = s;
  if ((s.status !== "question" || s.answered) && suggestResolve && sdAsking) closeSuggestion(null);
  if (s.status === "lobby") {
    sdSection("lobby");
    $("sd-code").textContent = s.code;
    chips("sd-lobby-players", s.players, "lobby");
    const n = s.players.length;
    $("sd-lobby-info").textContent = s.is_host
      ? `${n}/${s.max_players} players · ${s.rounds} rounds · friends join with this code on ${location.host}`
      : `${n}/${s.max_players} players · waiting for the host to start…`;
    $("btn-sd-start").hidden = !s.is_host;
    $("btn-sd-start").disabled = n < 1;
    return;
  }

  if (s.status === "question") {
    sdSection("question");
    if (sdRoundShown !== s.round) {
      sdRoundShown = s.round;
      $("sd-answer").value = "";
      $("sd-answer").disabled = false;
      $("sd-feedback").replaceChildren();
      $("sd-answer").focus();
    }
    $("sd-round").textContent = `Round ${s.round}/${s.total_rounds}`;
    $("sd-cat").textContent = s.question.category;
    $("sd-time").textContent = `${s.time_left}s`;
    $("sd-timer").style.width = `${(100 * s.time_left) / 30}%`;
    $("sd-q-text").textContent = s.question.question;
    $("sd-q-info").textContent = `${s.question.options} valid answers · obvious answers score 10, rare ones up to 100 (+25 if only you said it)`;
    if (s.answered) {
      $("sd-answer").disabled = true;
      if (!$("sd-feedback").textContent.includes("Locked")) {
        feedback("sd-feedback", [el("span", "good", "🔒 Locked in. Waiting for the others…")]);
      }
    }
    chips("sd-q-players", s.players, "answer");
    return;
  }

  if (s.status === "reveal") {
    sdSection("reveal");
    const r = s.reveal;
    $("sd-r-round").textContent = `Round ${s.round}/${s.total_rounds}`;
    $("sd-r-time").textContent = s.time_left ? `next in ${s.time_left}s` : "";
    $("sd-r-text").textContent = s.question.question;
    const rows = $("sd-r-rows");
    rows.replaceChildren();
    r.results.forEach((x) => {
      const tr = el("tr");
      const who = el("td");
      who.append(el("b", "", x.name));
      const ans = el("td");
      if (x.answer) {
        ans.append(el("span", "", x.answer));
        if (x.unique) ans.append(el("span", "tag", "only you!"));
        ans.append(el("span", "typed", `said by ~${x.said_by}% of players`));
      } else {
        ans.append(el("span", "bad", "– no valid answer in time"));
      }
      tr.append(who, ans, el("td", "pts", `+${x.points}`));
      rows.append(tr);
    });
    $("sd-r-common").textContent = "Most common: " + r.common.map((c) => `${c.answer} (${c.pct}%)`).join(", ");
    $("sd-r-missed").textContent = r.missed.length ? "Rare ones nobody tried: " + r.missed.join(", ") : "";
    chips("sd-r-players", [...s.players].sort((a, b) => b.score - a.score), "score");
    $("btn-sd-next").hidden = !s.is_host;
    $("btn-sd-next").textContent = s.round >= s.total_rounds ? "See final scores 🏆" : "Next question ▶";
    return;
  }

  if (s.status === "finished") {
    sdSection("final");
    const f = s.final;
    const top = f.filter((p) => p.score === f[0].score);
    $("sd-winner").textContent = f.length < 2 ? "Showdown complete!"
      : top.length > 1 ? `It's a tie: ${top.map((p) => p.name).join(" & ")}!` : `${f[0].name} wins!`;
    const pod = $("sd-podium");
    pod.replaceChildren();
    f.forEach((p, i) => {
      const li = el("li");
      li.append(el("span", "", `${["🥇", "🥈", "🥉"][i] || `${i + 1}.`} ${p.name}`), el("span", "", `${p.score} 💎`));
      pod.append(li);
    });
    $("btn-sd-again").hidden = !s.is_host;
    $("sd-final-info").textContent = s.is_host ? "" : "Waiting for the host to start a rematch…";
  }
}

async function sdAction(path) {
  try {
    const s = await api(path, { code: sd.code, token: sd.token });
    renderShowdown(s);
  } catch (e) {
    toast(e.message);
  }
}

let sdAsking = false;

async function sdSubmit(chosen = null) {
  if (!sd || busy) return;
  const answer = chosen ?? $("sd-answer").value;
  if (!answer.trim()) return;
  busy = true;
  let retry = null;
  try {
    const d = await api("/api/showdown/answer", { code: sd.code, token: sd.token, answer });
    if (d.result === "suggest") {
      busy = false;
      sdAsking = true;
      const pick = await askSuggestion(d.typed, d.suggestions);
      sdAsking = false;
      if (pick && sd) retry = pick;
      else { feedback("sd-feedback", []); $("sd-answer").select(); }
    } else if (d.result === "invalid") {
      feedback("sd-feedback", [el("span", "close", "✘ " + d.message)]);
      $("sd-answer").select();
    } else {
      $("sd-answer").disabled = true;
      feedback("sd-feedback", [el("span", "good", "🔒 Locked in. Waiting for the others…")]);
      pollShowdown();
    }
  } catch (e) {
    feedback("sd-feedback", [el("span", "bad", e.message)]);
  } finally {
    busy = false;
    if (retry) sdSubmit(retry);
  }
}

/* ================= Events ================= */

$("btn-solo").addEventListener("click", startSolo);
$("btn-showdown").addEventListener("click", () => $("sd-options").classList.toggle("open"));
$("btn-create").addEventListener("click", createShowdown);
$("btn-join").addEventListener("click", joinShowdown);
$("join-code").addEventListener("keydown", (e) => { if (e.key === "Enter") joinShowdown(); });
$("name").addEventListener("keydown", (e) => { if (e.key === "Enter") startSolo(); });

$("answer-form").addEventListener("submit", (e) => { e.preventDefault(); if (!suggestResolve) submitSolo(false); });
$("btn-skip").addEventListener("click", () => submitSolo(true));

$("btn-hint").addEventListener("click", hint);
$("btn-quit").addEventListener("click", quitSolo);
$("btn-again").addEventListener("click", startSolo);
$("btn-home").addEventListener("click", () => { document.body.className = "zone-0"; loadBoard(); show("start"); });

$("sd-form").addEventListener("submit", (e) => { e.preventDefault(); sdSubmit(); });
$("btn-sd-start").addEventListener("click", () => sdAction("/api/showdown/start"));
$("btn-sd-next").addEventListener("click", () => sdAction("/api/showdown/next"));
$("btn-sd-again").addEventListener("click", () => sdAction("/api/showdown/start"));
document.querySelectorAll(".sd-leave").forEach((b) => b.addEventListener("click", leaveShowdown));

$("name").value = localStorage.getItem("deepdelve-name") || "";
loadBoard();

// A link like http://host:8000/#ABCD opens the join box with the code filled in.
const saved = JSON.parse(sessionStorage.getItem("deepdelve-sd") || "null");
if (saved) {
  sd = saved;
  enterShowdown();
} else if (/^#[A-Za-z]{4}$/.test(location.hash)) {
  $("join-code").value = location.hash.slice(1).toUpperCase();
  $("sd-options").classList.add("open");
}
