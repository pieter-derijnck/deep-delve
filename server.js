#!/usr/bin/env node
/*
 * Deep Delve - a general-knowledge quiz where you descend deeper into a cave.
 *
 * Database: a local SQLite file by default, or a free Turso database online
 * (set TURSO_DATABASE_URL and TURSO_AUTH_TOKEN).
 *
 *   Start:   npm install, then npm start   (or double-click start.bat on Windows)
 *   Play:    http://localhost:8000
 */
"use strict";

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const { createClient } = require("@libsql/client");

const HERE = __dirname;
const DB_PATH = path.join(HERE, "deepdelve.db");
const QUESTIONS_PATH = path.join(HERE, "questions.json");
const PUBLIC_DIR = path.join(HERE, "public");
const PORT = Number(process.env.PORT || 8000);

const MAX_TORCHES = 3;
const QUESTIONS_PER_ZONE = 6;
// seconds: time to find a valid answer. When it runs out (or you give up) a torch goes out.
const ZONES = [
  { name: "The Entrance", levels: [1, 1, 2], seconds: 45 },
  { name: "Mossy Tunnels", levels: [1, 2, 2], seconds: 40 },
  { name: "Crystal Caverns", levels: [2, 2, 3], seconds: 35 },
  { name: "Underground River", levels: [2, 3, 3, 4], seconds: 35 },
  { name: "Lava Chambers", levels: [3, 3, 4, 5], seconds: 30 },
  { name: "The Abyss", levels: [3, 4, 4, 5], seconds: 30 },
];
const TIME_GRACE_MS = 3000; // network slack before the server calls time
const RANKS = [
  [0, "Caveling"], [60, "Cave Scout"], [180, "Spelunker"], [400, "Crystal Hunter"],
  [700, "River Runner"], [1100, "Lava Tamer"], [1600, "Core Diver"],
];
// Deeper layers ban the most obvious answers: in layer 3 the top 1 doesn't count, and so on.
const OBVIOUS_BANNED = [0, 0, 1, 3, 5, 8];

// Showdown (multiplayer)
const SHOWDOWN_MAX_PLAYERS = 5;
const SHOWDOWN_ANSWER_SECONDS = 30;
const SHOWDOWN_REVEAL_SECONDS = 15;
const SHOWDOWN_UNIQUE_BONUS = 25;
const RARITY_PRIOR_WEIGHT = 10;

// --------------------------------------------------------------------------
// Database
// --------------------------------------------------------------------------

const client = createClient(
  process.env.TURSO_DATABASE_URL
    ? { url: process.env.TURSO_DATABASE_URL, authToken: process.env.TURSO_AUTH_TOKEN }
    : { url: "file:" + DB_PATH }
);

/** Small helpers so the rest of the code reads like plain SQL. */
const DB = {
  async all(sql, ...args) { return (await client.execute({ sql, args })).rows; },
  async get(sql, ...args) { return (await client.execute({ sql, args })).rows[0]; },
  async run(sql, ...args) { return client.execute({ sql, args }); },
  async batch(statements) { return client.batch(statements, "write"); },
};

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS players (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT UNIQUE NOT NULL COLLATE NOCASE,
    created_at INTEGER NOT NULL,
    games_played INTEGER NOT NULL DEFAULT 0,
    best_depth INTEGER NOT NULL DEFAULT 0,
    best_score INTEGER NOT NULL DEFAULT 0,
    total_correct INTEGER NOT NULL DEFAULT 0,
    total_answered INTEGER NOT NULL DEFAULT 0,
    showdowns_played INTEGER NOT NULL DEFAULT 0,
    showdowns_won INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS questions (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    category TEXT NOT NULL,
    difficulty INTEGER NOT NULL,
    question TEXT NOT NULL,
    answers TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    times_asked INTEGER NOT NULL DEFAULT 0,
    times_correct INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS answer_stats (
    question_id TEXT NOT NULL,
    answer_idx INTEGER NOT NULL,
    count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (question_id, answer_idx)
  );
  CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY,
    player_id INTEGER NOT NULL REFERENCES players(id),
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    alive INTEGER NOT NULL DEFAULT 1,
    depth INTEGER NOT NULL DEFAULT 0,
    score INTEGER NOT NULL DEFAULT 0,
    correct INTEGER NOT NULL DEFAULT 0,
    torches INTEGER NOT NULL DEFAULT 3,
    streak INTEGER NOT NULL DEFAULT 0,
    best_streak INTEGER NOT NULL DEFAULT 0,
    asked TEXT NOT NULL DEFAULT '[]',
    current_q TEXT,
    hint_used INTEGER NOT NULL DEFAULT 0,
    retry_used INTEGER NOT NULL DEFAULT 0,
    q_started INTEGER
  );
  CREATE TABLE IF NOT EXISTS showdowns (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    played_at INTEGER NOT NULL,
    rounds INTEGER NOT NULL,
    standings TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS runs_depth ON runs(depth DESC);
`;

/** Runs one task at a time per key (a game or a showdown room), so fast clicks can't clash. */
const locks = new Map();
function withLock(key, fn) {
  const prev = locks.get(key) || Promise.resolve();
  const next = prev.then(fn, fn);
  const settled = next.catch(() => {});
  locks.set(key, settled);
  settled.then(() => { if (locks.get(key) === settled) locks.delete(key); });
  return next;
}

function questionId(text) {
  return crypto.createHash("sha1").update(text.trim().toLowerCase()).digest("hex").slice(0, 12);
}

/** Turns the stored answers into groups of aliases. A "single" question has one group. */
function answerGroups(row) {
  const a = JSON.parse(row.answers);
  return row.type === "list" ? a.map((g) => g.n) : [a];
}

/** Questions live in memory too: they only change when questions.json changes. */
const QUESTIONS = new Map();

async function syncQuestions() {
  const data = JSON.parse(fs.readFileSync(QUESTIONS_PATH, "utf8"));
  const statements = [];
  const seen = new Set();
  for (const item of data) {
    const id = questionId(item.q);
    seen.add(id);
    const row = { id, type: item.type || "single", category: item.cat, difficulty: Number(item.lvl) || 2, question: item.q, answers: JSON.stringify(item.a) };
    QUESTIONS.set(id, row);
    statements.push({
      sql: `INSERT INTO questions (id, type, category, difficulty, question, answers, active)
        VALUES (?, ?, ?, ?, ?, ?, 1)
        ON CONFLICT(id) DO UPDATE SET type=excluded.type, category=excluded.category,
          difficulty=excluded.difficulty, question=excluded.question, answers=excluded.answers, active=1`,
      args: [row.id, row.type, row.category, row.difficulty, row.question, row.answers],
    });
  }
  for (const row of await DB.all("SELECT id FROM questions")) {
    if (!seen.has(row.id)) statements.push({ sql: "UPDATE questions SET active=0 WHERE id=?", args: [row.id] });
  }
  await DB.batch(statements);
  const lists = data.filter((d) => d.type === "list").length;
  console.log(`  ${data.length} questions loaded (${lists} "name one" questions)`);
}

// --------------------------------------------------------------------------
// Autocorrect / answer checking
// --------------------------------------------------------------------------

const ARTICLES = new Set(["the", "a", "an", "de", "het", "la", "le", "les", "el", "los", "las", "der", "die", "das", "l"]);
const NUMBER_WORDS = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17,
  eighteen: 18, nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60,
  seventy: 70, eighty: 80, ninety: 90, hundred: 100,
};

function normalize(text) {
  let t = String(text || "").trim().toLowerCase();
  t = t.replace(/&/g, " and ").replace(/\+/g, " plus ");
  t = t.replace(/(\w)-(?=\s|$)/g, "$1 minus"); // "O-" -> "o minus"
  t = t.normalize("NFKD").replace(/\p{M}/gu, "");
  t = t.replace(/(\d),(?=\d)/g, "$1."); // 42,195 -> 42.195
  t = t.replace(/['’]/g, "");
  t = t.replace(/[^\p{L}\p{N}\s.]/gu, " ");
  t = t.replace(/(?<!\d)\.|\.(?!\d)/g, " ");
  let words = t.split(/\s+/).filter(Boolean);
  while (words.length > 1 && ARTICLES.has(words[0])) words = words.slice(1);
  return words.join(" ");
}

function asNumber(text) {
  const t = text.replace(/\s/g, "");
  if (/^\d+(\.\d+)?$/.test(t)) return Number(t);
  if (text in NUMBER_WORDS) return NUMBER_WORDS[text];
  return null;
}

/** Damerau-Levenshtein distance: swapped letters count as one mistake. */
function editDistance(a, b) {
  const la = a.length, lb = b.length;
  if (Math.abs(la - lb) > 4) return 99;
  const d = Array.from({ length: la + 1 }, (_, i) => [i, ...Array(lb).fill(0)]);
  for (let j = 0; j <= lb; j++) d[0][j] = j;
  for (let i = 1; i <= la; i++) {
    for (let j = 1; j <= lb; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      }
    }
  }
  return d[la][lb];
}

function allowedTypos(target) {
  const n = target.replace(/ /g, "").length;
  if (n <= 3) return 0;
  if (n <= 5) return 1;
  if (n <= 10) return 2;
  return 3;
}

const FILLER = new Set(["river", "lake", "mount", "mt", "mountains", "mountain", "sea", "ocean", "island", "isle", "city", "of", "and", "loch", "gulf", "bay", "desert", "range"]);

/** Turns "wolves" into "wolf", "cherries" into "cherry", "boxes" into "box", "cats" into "cat". */
function singular(word) {
  if (word.length <= 3) return word;
  if (/ies$/.test(word)) return word.slice(0, -3) + "y";
  if (/(wolves|leaves|loaves|knives|halves|calves|shelves)$/.test(word)) return word.slice(0, -3) + (word.endsWith("knives") ? "fe" : "f");
  if (/(oes|ses|xes|zes|ches|shes)$/.test(word)) return word.slice(0, -2);
  if (/[^su]s$/.test(word)) return word.slice(0, -1);
  return word;
}

/** All the ways we compare an answer: as typed, singular, without filler words, without spaces. */
const formCache = new Map();
function forms(text) {
  let hit = formCache.get(text);
  if (!hit) {
    hit = computeForms(text);
    if (formCache.size > 200_000) formCache.clear();
    formCache.set(text, hit);
  }
  return hit;
}
function computeForms(text) {
  let n = normalize(text).replace(/\bsaint\b/g, "st").replace(/\bmount\b/g, "mt");
  const words = n.split(" ").filter(Boolean);
  const out = new Set([n]);
  const sing = words.map(singular).join(" ");
  out.add(sing);
  const core = words.filter((w) => !FILLER.has(w));
  if (core.length && core.length < words.length) {
    out.add(core.join(" "));
    out.add(core.map(singular).join(" "));
  }
  for (const f of [...out]) out.add(f.replace(/ /g, ""));
  out.delete("");
  return [...out];
}

/**
 * Checks a guess against groups of accepted aliases.
 * Returns { status, idx, corrected, suggestions }:
 *  - status "correct" + corrected false: an exact match (case, accents, "the", plurals don't matter)
 *  - status "correct" + corrected true: a typo or a longer phrase we recognised
 *  - status "close": nearly a match
 *  - status "wrong": not on the list
 * suggestions: up to 3 group indexes it could be, best first (for "Did you mean ...?").
 */
function matchAnswer(guess, groups) {
  const g = normalize(guess);
  const none = { status: "wrong", idx: -1, corrected: false, suggestions: [] };
  if (!g) return none;
  const gNum = asNumber(g);
  const gForms = forms(guess);
  const flat = [];
  groups.forEach((aliases, idx) => aliases.forEach((alias) => {
    for (const f of forms(alias)) flat.push({ idx, a: f });
  }));

  // 1. exact matches first
  for (const { idx, a } of flat) {
    if (gForms.includes(a)) return { status: "correct", idx, corrected: false, suggestions: [idx] };
    const aNum = asNumber(a);
    if (aNum !== null && gNum !== null && Math.abs(aNum - gNum) < 1e-9) return { status: "correct", idx, corrected: false, suggestions: [idx] };
  }
  // 2. typo tolerance: more typos allowed for longer answers
  const gFlat = singular(g.replace(/ /g, ""));
  const near = new Map(); // idx -> { dist, ok }
  for (const { idx, a } of flat) {
    if (!a || a.includes(" ") || asNumber(a) !== null) continue; // compare space-free forms; numbers must be exact
    if (Math.abs(a.length - gFlat.length) > 4) continue;
    const dist = editDistance(gFlat, a);
    const limit = allowedTypos(a);
    const ok = dist <= limit && (a.length > 5 || gFlat[0] === a[0]);
    const close = !ok && a.length >= 5 && dist <= limit + 1;
    if (!ok && !close) continue;
    const score = dist + (ok ? 0 : 0.5);
    const prev = near.get(idx);
    if (!prev || score < prev.score) near.set(idx, { score, ok });
  }
  const ranked = [...near.entries()].sort((x, y) => x[1].score - y[1].score);
  const best = ranked.find(([, v]) => v.ok);
  const suggestions = ranked.slice(0, 3).map(([idx]) => idx);
  if (best) return { status: "correct", idx: best[0], corrected: true, suggestions };
  // 3. the answer inside a short phrase: "the city of paris", "a golden retriever dog"
  const gWords = g.split(" ");
  if (gWords.length > 1 && gWords.length <= 5) {
    for (const { idx, a } of flat) {
      if (a.length >= 4 && !a.includes(" ") && gWords.some((w) => w === a || singular(w) === a)) {
        return { status: "correct", idx, corrected: true, suggestions: [idx, ...suggestions.filter((i) => i !== idx)].slice(0, 3) };
      }
    }
  }
  if (suggestions.length) return { status: "close", idx: suggestions[0], corrected: false, suggestions };
  return none;
}

/** The names we show in a "Did you mean ...?" pop-up. */
function suggestionNames(groups, m) {
  return [...new Set(m.suggestions.map((i) => groups[i][0]))];
}

// --------------------------------------------------------------------------
// Rarity: how unusual was the answer you gave?
// --------------------------------------------------------------------------

/**
 * For a "name one" question, every valid answer gets a share: how often players
 * give it. It starts from our own popularity guess and learns from real answers.
 */
async function answerShares(row) {
  const groups = JSON.parse(row.answers);
  const pops = groups.map((g) => g.p || 1);
  const popSum = pops.reduce((s, p) => s + p, 0);
  const counts = new Array(groups.length).fill(0);
  for (const s of await DB.all("SELECT answer_idx, count FROM answer_stats WHERE question_id=?", row.id)) {
    if (s.answer_idx < counts.length) counts[s.answer_idx] = s.count;
  }
  const total = counts.reduce((s, c) => s + c, 0);
  const k = RARITY_PRIOR_WEIGHT;
  return groups.map((g, i) => ({
    answer: g.n[0],
    share: (counts[i] + (k * pops[i]) / popSum) / (total + k),
    count: counts[i],
  }));
}

/** Points from 10 (the most obvious answer) to 100 (an answer almost nobody gives). */
function rarityPoints(shares, idx) {
  const max = Math.max(...shares.map((s) => s.share));
  return Math.round(10 + 90 * (1 - shares[idx].share / max));
}

async function recordAnswer(questionId, idx) {
  await DB.run(`INSERT INTO answer_stats (question_id, answer_idx, count) VALUES (?, ?, 1)
     ON CONFLICT(question_id, answer_idx) DO UPDATE SET count = count + 1`, questionId, idx);
}

// --------------------------------------------------------------------------
// Solo mode: descend as deep as you can
// --------------------------------------------------------------------------

class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const zoneFor = (correct) => Math.min(Math.floor(correct / QUESTIONS_PER_ZONE), ZONES.length - 1);
const rankFor = (depth) => RANKS.filter(([d]) => depth >= d).pop()[1];
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const now = () => Date.now();

async function getRun(id) {
  const run = await DB.get("SELECT * FROM runs WHERE id=?", String(id || ""));
  if (!run) throw new ApiError(404, "This game no longer exists. Start a new one.");
  return run;
}

async function getQuestion(id) {
  return await DB.get("SELECT * FROM questions WHERE id=?", id);
}

function questionPayload(row) {
  const pct = row.times_asked >= 4 ? Math.round((100 * row.times_correct) / row.times_asked) : null;
  return {
    id: row.id,
    type: row.type,
    question: row.question,
    category: row.category,
    difficulty: row.difficulty,
    pct_correct: pct,
    options: row.type === "list" ? JSON.parse(row.answers).length : null,
  };
}

async function pickSoloQuestion(run) {
  let asked = JSON.parse(run.asked);
  const zone = ZONES[zoneFor(run.correct)];
  const level = pick(zone.levels);
  const rows = [...QUESTIONS.values()];
  let fresh = rows.filter((r) => !asked.includes(r.id));
  if (!fresh.length) { asked = []; fresh = rows; } // seen them all: start over, play forever
  const pool = fresh;
  let choice = null;
  for (let spread = 0; spread < 5 && !choice; spread++) {
    const near = pool.filter((r) => Math.abs(r.difficulty - level) <= spread);
    if (near.length) choice = pick(near);
  }
  asked.push(choice.id);
  await DB.run("UPDATE runs SET current_q=?, asked=?, hint_used=0, retry_used=0, q_started=? WHERE id=?", choice.id, JSON.stringify(asked), now(), run.id);
  await DB.run("UPDATE questions SET times_asked = times_asked + 1 WHERE id=?", choice.id);
  return questionPayload(await getQuestion(choice.id));
}

/** The answers that are too obvious for the layer you're in. */
function bannedAnswers(shares, run) {
  const n = OBVIOUS_BANNED[zoneFor(run.correct)] || 0;
  const ranked = shares.map((s, idx) => ({ idx, share: s.share })).sort((a, b) => b.share - a.share);
  return new Set(ranked.slice(0, n).map((r) => r.idx));
}

function runState(run) {
  const z = zoneFor(run.correct);
  return {
    depth: run.depth,
    score: run.score,
    correct: run.correct,
    torches: run.torches,
    max_torches: MAX_TORCHES,
    streak: run.streak,
    zone: z,
    zone_name: ZONES[z].name,
    time_limit: ZONES[z].seconds,
    time_left: run.q_started ? Math.max(0, Math.ceil((run.q_started + ZONES[z].seconds * 1000 - now()) / 1000)) : ZONES[z].seconds,
    banned: OBVIOUS_BANNED[z] || 0,
    zone_progress: z < ZONES.length - 1 ? run.correct % QUESTIONS_PER_ZONE : null,
    zone_size: QUESTIONS_PER_ZONE,
    rank: rankFor(run.depth),
    alive: Boolean(run.alive),
  };
}

function cleanName(name) {
  const n = String(name || "").replace(/\s+/g, " ").trim().slice(0, 24);
  if (n.length < 2) throw new ApiError(400, "Pick a name of at least 2 characters.");
  return n;
}

async function ensurePlayer(name) {
  await DB.run("INSERT OR IGNORE INTO players (name, created_at) VALUES (?, ?)", name, now());
  return await DB.get("SELECT * FROM players WHERE name=?", name);
}

async function apiStart(body) {
  const player = await ensurePlayer(cleanName(body.name));
  await DB.run("UPDATE players SET games_played = games_played + 1 WHERE id=?", player.id);
  const id = crypto.randomUUID();
  await DB.run("INSERT INTO runs (id, player_id, started_at, torches) VALUES (?, ?, ?, ?)", id, player.id, now(), MAX_TORCHES);
  const question = await pickSoloQuestion(await getRun(id));
  return { run_id: id, player: player.name, best_depth: player.best_depth, state: runState(await getRun(id)), question };
}

/**
 * Solo answer. Only answers on the list can be locked in:
 *  - exact match: locked in
 *  - typo or near miss: { result: "suggest", suggestions } so the player can pick "Did you mean ...?"
 *  - not on the list: { result: "invalid" }, try again (no torch lost)
 * A torch only goes out when time runs out or the player gives up (skip).
 */
async function apiAnswer(body, skip = false) {
  let run = await getRun(body.run_id);
  if (!run.alive || !run.current_q) throw new ApiError(400, "This game is already over.");
  const row = await getQuestion(run.current_q);
  const groups = answerGroups(row);
  const guess = String(body.answer || "").slice(0, 120);
  const zone = ZONES[zoneFor(run.correct)];
  const timedOut = run.q_started && now() > run.q_started + zone.seconds * 1000 + TIME_GRACE_MS;
  let m = { status: "wrong", idx: -1, corrected: false, suggestions: [] };

  if (!skip && !timedOut) {
    m = matchAnswer(guess, groups);
    if (m.status !== "correct" || m.corrected) {
      const suggestions = suggestionNames(groups, m);
      if (suggestions.length) {
        return { result: "suggest", typed: guess, suggestions, state: runState(run) };
      }
      return { result: "invalid", typed: guess, message: `"${guess.trim()}" isn't on the list. Try another answer!`, state: runState(run) };
    }
  }
  const reason = skip ? (body.timeout ? "timeout" : "skip") : timedOut ? "timeout" : null;

  const result = { result: m.status, typed: guess, reason };
  if (row.type === "list") {
    const shares = await answerShares(row);
    const banned = bannedAnswers(shares, run);
    if (m.status === "correct" && banned.has(m.idx)) {
      return {
        result: "obvious",
        answer: shares[m.idx].answer,
        message: `"${shares[m.idx].answer}" is too obvious this deep. ${banned.size === 1 ? "The most common answer doesn't" : `The ${banned.size} most common answers don't`} count down here. Dig deeper!`,
        state: runState(run),
      };
    }
    if (m.status === "correct") {
      result.answer = shares[m.idx].answer;
      result.rarity = rarityPoints(shares, m.idx);
      result.said_by = Math.round(100 * shares[m.idx].share);
      await recordAnswer(row.id, m.idx);
    } else {
      const sorted = [...shares].sort((a, b) => b.share - a.share);
      result.answer = [...sorted.slice(0, 2), ...sorted.slice(-2)].map((s) => s.answer).join(", ");
    }
    result.list_size = shares.length;
  } else {
    result.answer = groups[0][0];
  }

  await DB.run("UPDATE players SET total_answered = total_answered + 1, total_correct = total_correct + ? WHERE id=?", m.status === "correct" ? 1 : 0, run.player_id);

  if (m.status === "correct") {
    await DB.run("UPDATE questions SET times_correct = times_correct + 1 WHERE id=?", row.id);
    const streak = run.streak + 1;
    const streakBonus = 1 + 0.1 * Math.min(streak - 1, 10);
    const rarityBonus = row.type === "list" ? 0.5 + result.rarity / 100 : 1; // rare answers pay more
    const points = Math.round(row.difficulty * 100 * streakBonus * rarityBonus * (run.hint_used ? 0.5 : 1));
    const meters = row.difficulty * 10 + Math.floor(Math.random() * 6);
    const oldZone = zoneFor(run.correct);
    const newCorrect = run.correct + 1;
    const newZone = zoneFor(newCorrect);
    let torches = run.torches;
    if (newZone > oldZone) {
      result.new_zone = ZONES[newZone].name;
      if (torches < MAX_TORCHES) { torches++; result.found_torch = true; }
    }
    await DB.run(`UPDATE runs SET score=score+?, depth=depth+?, correct=?, streak=?, best_streak=MAX(best_streak, ?), torches=? WHERE id=?`, points, meters, newCorrect, streak, streak, torches, run.id);
    Object.assign(result, { points, meters });
  } else {
    await DB.run("UPDATE runs SET torches=torches-1, streak=0 WHERE id=?", run.id);
  }

  run = await getRun(run.id);
  if (run.torches <= 0) return Object.assign(result, await endRun(run));
  result.question = await pickSoloQuestion(run);
  result.state = runState(await getRun(run.id));
  return result;
}

async function endRun(run) {
  await DB.run("UPDATE runs SET alive=0, ended_at=?, current_q=NULL WHERE id=?", now(), run.id);
  await DB.run("UPDATE players SET best_depth=MAX(best_depth, ?), best_score=MAX(best_score, ?) WHERE id=?", run.depth, run.score, run.player_id);
  run = await getRun(run.id);
  return {
    game_over: true,
    state: runState(run),
    best_depth: (await DB.get("SELECT best_depth FROM players WHERE id=?", run.player_id)).best_depth,
    position: (await DB.get("SELECT COUNT(*) AS n FROM runs WHERE depth > ? AND alive=0", run.depth)).n + 1,
  };
}

/** "Climb out": end the descent yourself and keep your depth. */
async function apiQuit(body) {
  const run = await getRun(body.run_id);
  if (!run.alive) throw new ApiError(400, "This game is already over.");
  return await endRun(run);
}

async function apiHint(body) {
  const run = await getRun(body.run_id);
  if (!run.alive || !run.current_q) throw new ApiError(400, "This game is already over.");
  const row = await getQuestion(run.current_q);
  await DB.run("UPDATE runs SET hint_used=1 WHERE id=?", run.id);
  let ans = answerGroups(row)[0][0];
  if (row.type === "list") {
    const shares = await answerShares(row);
    const banned = bannedAnswers(shares, run);
    ans = pick(shares.filter((_, i) => !banned.has(i))).answer;
  }
  const masked = [...ans].map((c, i) => (i === 0 || !/[\p{L}\p{N}]/u.test(c) ? c : "_")).join("");
  return { hint: ans.length < 20 ? [...masked].join(" ") : masked };
}

async function apiLeaderboard() {
  const runs = await DB.all(`SELECT p.name, r.depth, r.score, r.correct, r.best_streak FROM runs r
    JOIN players p ON p.id = r.player_id WHERE r.alive=0 AND r.correct > 0
    ORDER BY r.depth DESC, r.score DESC LIMIT 15`);
  const players = await DB.all(`SELECT name, best_depth, best_score, games_played, total_correct, total_answered,
    showdowns_played, showdowns_won FROM players WHERE games_played > 0 OR showdowns_played > 0
    ORDER BY best_depth DESC, showdowns_won DESC LIMIT 15`);
  const hardest = await DB.all(`SELECT question, times_asked, times_correct FROM questions
    WHERE times_asked >= 4 AND active=1
    ORDER BY CAST(times_correct AS REAL)/times_asked ASC LIMIT 5`);
  return {
    runs: runs.map((r) => ({ ...r, rank: rankFor(r.depth) })),
    players: players.map((p) => ({ ...p, rank: rankFor(p.best_depth) })),
    hardest: hardest.map((h) => ({ question: h.question, pct: Math.round((100 * h.times_correct) / h.times_asked) })),
  };
}

// --------------------------------------------------------------------------
// Showdown: up to 5 players, same "name one" questions, rare answers score most
// --------------------------------------------------------------------------

const rooms = new Map();
const CODE_LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ";

function newCode() {
  let code;
  do {
    code = Array.from({ length: 4 }, () => pick([...CODE_LETTERS])).join("");
  } while (rooms.has(code));
  return code;
}

function getRoom(code) {
  const room = rooms.get(String(code || "").toUpperCase().trim());
  if (!room) throw new ApiError(404, "No showdown with that code.");
  return room;
}

function getMember(room, token) {
  const p = room.players.find((x) => x.token === token);
  if (!p) throw new ApiError(403, "You are not in this showdown.");
  p.lastSeen = now();
  return p;
}

const isOnline = (p) => now() - p.lastSeen < 10_000;

function ensureHost(room) {
  const host = room.players.find((p) => p.token === room.hostToken);
  if (!host || !isOnline(host)) {
    const next = room.players.find(isOnline);
    if (next) room.hostToken = next.token;
  }
}

async function apiShowdownCreate(body) {
  const name = cleanName(body.name);
  await ensurePlayer(name);
  const rounds = [5, 8, 10].includes(Number(body.rounds)) ? Number(body.rounds) : 8;
  const code = newCode();
  const token = crypto.randomUUID();
  rooms.set(code, {
    code, hostToken: token, rounds, status: "lobby", round: 0, questions: [],
    players: [{ token, name, score: 0, lastSeen: now() }], created: now(),
  });
  return { code, token };
}

async function apiShowdownJoin(body) {
  const room = getRoom(body.code);
  const name = cleanName(body.name);
  const existing = room.players.find((p) => p.name.toLowerCase() === name.toLowerCase());
  if (existing) {
    if (isOnline(existing)) throw new ApiError(400, "Someone with that name is already in this showdown.");
    existing.lastSeen = now(); // rejoin after a refresh
    return { code: room.code, token: existing.token };
  }
  if (room.status !== "lobby") throw new ApiError(400, "This showdown has already started.");
  if (room.players.length >= SHOWDOWN_MAX_PLAYERS) throw new ApiError(400, `This showdown is full (max ${SHOWDOWN_MAX_PLAYERS}).`);
  await ensurePlayer(name);
  const token = crypto.randomUUID();
  room.players.push({ token, name, score: 0, lastSeen: now() });
  return { code: room.code, token };
}

async function startRound(room) {
  room.round++;
  room.status = "question";
  room.deadline = now() + SHOWDOWN_ANSWER_SECONDS * 1000;
  room.reveal = null;
  for (const p of room.players) { p.answer = null; p.match = null; }
  await DB.run("UPDATE questions SET times_asked = times_asked + 1 WHERE id=?", room.questions[room.round - 1]);
}

async function apiShowdownStart(body) {
  const room = getRoom(body.code);
  const me = getMember(room, body.token);
  ensureHost(room);
  if (me.token !== room.hostToken) throw new ApiError(403, "Only the host can start.");
  if (room.status !== "lobby" && room.status !== "finished") throw new ApiError(400, "Already started.");
  const ids = [...QUESTIONS.values()].filter((r) => r.type === "list").map((r) => r.id);
  for (let i = ids.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [ids[i], ids[j]] = [ids[j], ids[i]]; }
  room.questions = ids.slice(0, Math.min(room.rounds, ids.length));
  room.round = 0;
  room.players = room.players.filter(isOnline);
  for (const p of room.players) p.score = 0;
  room.final = null;
  await startRound(room);
  return await showdownState(room, me);
}

async function apiShowdownAnswer(body) {
  const room = getRoom(body.code);
  const me = getMember(room, body.token);
  if (room.status !== "question") throw new ApiError(400, "Not accepting answers right now.");
  if (me.answer !== null) throw new ApiError(400, "You already answered.");
  const row = QUESTIONS.get(room.questions[room.round - 1]);
  const guess = String(body.answer || "").slice(0, 120);
  const groups = answerGroups(row);
  const m = matchAnswer(guess, groups);
  // Only answers on the list can be locked in. Typos get a "Did you mean ...?" first.
  if (m.status !== "correct" || m.corrected) {
    const suggestions = suggestionNames(groups, m);
    if (suggestions.length) return { result: "suggest", typed: guess, suggestions };
    return { result: "invalid", typed: guess, message: `"${guess.trim()}" isn't on the list. Try another answer!` };
  }
  me.answer = guess;
  me.match = m;
  await advance(room);
  return { result: "locked" };
}

async function apiShowdownNext(body) {
  const room = getRoom(body.code);
  const me = getMember(room, body.token);
  ensureHost(room);
  if (me.token !== room.hostToken) throw new ApiError(403, "Only the host can continue.");
  if (room.status === "reveal") await nextRound(room);
  return await showdownState(room, me);
}

async function nextRound(room) {
  if (room.round >= room.questions.length) await finishShowdown(room);
  else await startRound(room);
}

async function revealRound(room) {
  const row = QUESTIONS.get(room.questions[room.round - 1]);
  const shares = await answerShares(row); // rarity is judged before this round's answers count
  const counts = {};
  for (const p of room.players) if (p.match) counts[p.match.idx] = (counts[p.match.idx] || 0) + 1;
  const results = room.players.map((p) => {
    if (!p.match) return { name: p.name, typed: p.answer, answer: null, points: 0 };
    const unique = room.players.length > 1 && counts[p.match.idx] === 1;
    const points = rarityPoints(shares, p.match.idx) + (unique ? SHOWDOWN_UNIQUE_BONUS : 0);
    p.score += points;
    return {
      name: p.name, typed: p.answer, answer: shares[p.match.idx].answer, points, unique,
      said_by: Math.round(100 * shares[p.match.idx].share),
    };
  });
  for (const p of room.players) {
    if (p.match) {
      await recordAnswer(row.id, p.match.idx);
      await DB.run("UPDATE questions SET times_correct = times_correct + 1 WHERE id=?", row.id);
    }
  }
  const given = new Set(room.players.filter((p) => p.match).map((p) => p.match.idx));
  const ranked = shares.map((s, idx) => ({ ...s, idx })).sort((a, b) => b.share - a.share);
  room.reveal = {
    results: results.sort((a, b) => b.points - a.points),
    common: ranked.slice(0, 3).map((s) => ({ answer: s.answer, pct: Math.round(100 * s.share) })),
    missed: ranked.filter((s) => !given.has(s.idx)).slice(-4).reverse().map((s) => s.answer),
    total: shares.length,
  };
  room.status = "reveal";
  room.deadline = now() + SHOWDOWN_REVEAL_SECONDS * 1000;
}

async function finishShowdown(room) {
  room.status = "finished";
  const standings = [...room.players].sort((a, b) => b.score - a.score).map((p) => ({ name: p.name, score: p.score }));
  room.final = standings;
  await DB.run("INSERT INTO showdowns (played_at, rounds, standings) VALUES (?, ?, ?)", now(), room.questions.length, JSON.stringify(standings));
  for (const s of standings) {
    const won = standings.length > 1 && s.score === standings[0].score ? 1 : 0;
    await DB.run("UPDATE players SET showdowns_played = showdowns_played + 1, showdowns_won = showdowns_won + ? WHERE name=?", won, s.name);
  }
}

/** Moves the room along: reveal when time is up or everyone answered, next round after the reveal. */
async function advance(room) {
  if (room.status === "question") {
    const waiting = room.players.filter((p) => isOnline(p) && p.answer === null);
    if (!waiting.length || now() >= room.deadline) await revealRound(room);
  } else if (room.status === "reveal" && now() >= room.deadline) {
    await nextRound(room);
  }
}

async function showdownState(room, me) {
  ensureHost(room);
  const state = {
    code: room.code,
    status: room.status,
    you: me.name,
    is_host: me.token === room.hostToken,
    rounds: room.rounds,
    round: room.round,
    total_rounds: room.questions.length || room.rounds,
    max_players: SHOWDOWN_MAX_PLAYERS,
    time_left: room.deadline ? Math.max(0, Math.ceil((room.deadline - now()) / 1000)) : null,
    players: room.players.map((p) => ({
      name: p.name, score: p.score, online: isOnline(p), answered: p.answer !== null && p.answer !== undefined,
      host: p.token === room.hostToken,
    })),
  };
  if (room.status === "question" || room.status === "reveal") {
    const row = QUESTIONS.get(room.questions[room.round - 1]);
    state.question = { question: row.question, category: row.category, options: JSON.parse(row.answers).length };
    state.answered = me.answer !== null && me.answer !== undefined;
  }
  if (room.status === "reveal") state.reveal = room.reveal;
  if (room.status === "finished") state.final = room.final;
  return state;
}

async function apiShowdownState(params) {
  const room = getRoom(params.get("code"));
  const me = getMember(room, params.get("token"));
  await advance(room);
  return await showdownState(room, me);
}

// Clean up old rooms every 10 minutes.
setInterval(() => {
  for (const [code, room] of rooms) {
    if (!room.players.some(isOnline) && now() - room.created > 30 * 60_000) rooms.delete(code);
  }
}, 10 * 60_000).unref();

// --------------------------------------------------------------------------
// HTTP
// --------------------------------------------------------------------------

const MIME = {
  ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon",
};

function sendJson(res, status, payload) {
  const data = Buffer.from(JSON.stringify(payload));
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": data.length, "Cache-Control": "no-store" });
  res.end(data);
}

function serveStatic(res, urlPath) {
  const rel = urlPath === "/" ? "index.html" : decodeURIComponent(urlPath).replace(/^\/+/, "");
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404);
    return res.end("Not found");
  }
  res.writeHead(200, { "Content-Type": MIME[path.extname(file)] || "application/octet-stream" });
  fs.createReadStream(file).pipe(res);
}

const runKey = (b) => "run:" + String(b.run_id || "");
const roomKey = (b) => "room:" + String(b.code || "").toUpperCase().trim();

const POST_ROUTES = {
  "/api/start": (b) => apiStart(b),
  "/api/answer": (b) => withLock(runKey(b), () => apiAnswer(b)),
  "/api/skip": (b) => withLock(runKey(b), () => apiAnswer(b, true)),
  "/api/hint": (b) => withLock(runKey(b), () => apiHint(b)),
  "/api/quit": (b) => withLock(runKey(b), () => apiQuit(b)),
  "/api/showdown/create": (b) => apiShowdownCreate(b),
  "/api/showdown/join": (b) => withLock(roomKey(b), () => apiShowdownJoin(b)),
  "/api/showdown/start": (b) => withLock(roomKey(b), () => apiShowdownStart(b)),
  "/api/showdown/answer": (b) => withLock(roomKey(b), () => apiShowdownAnswer(b)),
  "/api/showdown/next": (b) => withLock(roomKey(b), () => apiShowdownNext(b)),
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  try {
    if (req.method === "GET") {
      if (url.pathname === "/api/leaderboard") return sendJson(res, 200, await apiLeaderboard());
      if (url.pathname === "/api/showdown/state") {
        const params = url.searchParams;
        return sendJson(res, 200, await withLock(roomKey({ code: params.get("code") }), () => apiShowdownState(params)));
      }
      return serveStatic(res, url.pathname);
    }
    if (req.method !== "POST" || !POST_ROUTES[url.pathname]) return sendJson(res, 404, { error: "Unknown." });
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 10_000) req.destroy();
    });
    req.on("end", async () => {
      let body;
      try {
        body = JSON.parse(raw || "{}");
        if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error();
      } catch {
        return sendJson(res, 400, { error: "Invalid request." });
      }
      try {
        sendJson(res, 200, await POST_ROUTES[url.pathname](body));
      } catch (e) {
        if (e instanceof ApiError) return sendJson(res, e.status, { error: e.message });
        console.error(e);
        sendJson(res, 500, { error: "Something went wrong on the server." });
      }
    });
  } catch (e) {
    if (e instanceof ApiError) return sendJson(res, e.status, { error: e.message });
    console.error(e);
    sendJson(res, 500, { error: "Something went wrong on the server." });
  }
});

function localIp() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) if (i.family === "IPv4" && !i.internal) return i.address;
  }
  return "127.0.0.1";
}

async function main() {
  console.log("\n  DEEP DELVE - how deep can your knowledge take you?");
  console.log(process.env.TURSO_DATABASE_URL ? "  Database: Turso (online)" : `  Database: ${DB_PATH}`);
  await client.executeMultiple(SCHEMA);
  // older databases: add columns that came later
  try { await client.execute("ALTER TABLE runs ADD COLUMN q_started INTEGER"); } catch { /* already there */ }
  await syncQuestions();
  server.listen(PORT, "0.0.0.0", () => {
    console.log(`\n  Play yourself:        http://localhost:${PORT}`);
    if (!process.env.RENDER) console.log(`  Friends (same wifi):  http://${localIp()}:${PORT}`);
    console.log("\n  Stop: Ctrl+C\n");
  });
}

if (require.main === module) {
  main().catch((e) => {
    console.error("Could not start:", e.message);
    process.exit(1);
  });
}

module.exports = { normalize, matchAnswer, editDistance };
