# Deep Delve

A general-knowledge quiz where every right answer takes you deeper into a cave. Our own questions, our own scoring, free and endless, for you and your friends.

## Run it (Windows)

1. Install **Node.js LTS** from https://nodejs.org.
2. Double-click `start.bat`. The first time it installs the one dependency (the SQLite/Turso database driver), then your browser opens at http://localhost:8000.
3. To stop: close the black window or press Ctrl+C.

On Mac/Linux: `npm install`, then `npm start`.

## Playing with friends

- **Same wifi:** the black window shows an address like `http://192.168.1.23:8000`. Give that to your friends. If Windows asks whether Node.js may use the network, click *Allow* (private networks).
- **Over the internet:** put it online for free, see below.

## Put it online for free (Render + Turso)

Render runs the web server for free. Its free servers forget their files when they restart, so the scores go in a free Turso database instead.

1. **GitHub:** put this folder in a GitHub repository (private is fine).
2. **Turso database:** sign up at https://turso.tech (free, no credit card). Create a database (for example `deep-delve`). Copy its **URL** (starts with `libsql://`) and create a **token** for it.
3. **Render:** sign up at https://render.com with your GitHub account. Click **New → Blueprint**, pick your repository. Render reads `render.yaml` and asks for:
   - `TURSO_DATABASE_URL` = the libsql:// URL
   - `TURSO_AUTH_TOKEN` = the token
   Click **Deploy**. After a few minutes you get a link like `https://deep-delve.onrender.com`. Share it with your friends.

Good to know about the free plan:
- After 15 minutes with nobody playing, the server goes to sleep. The next visit wakes it up, which takes about a minute.
- A showdown that is running when the server sleeps or restarts is lost. Scores, players and answer stats are safe in Turso.
- Without the Turso settings the game still works, but the leaderboard is wiped every time the server sleeps.

## Solo descent

- You start with 3 torches. A wrong answer or a skip snuffs one out. No torches left = the end.
- Every 6 right answers you reach a new layer: The Entrance, Mossy Tunnels, Crystal Caverns, Underground River, Lava Chambers, The Abyss. Deeper = harder questions. Each new layer gives you back a torch (max 3).
- Points: difficulty × 100, +10% for every answer in your streak (max +100%). A hint halves the points.
- About 1 in 5 questions is a **"name one…"** question (for example "Name a country in Africa"). Any valid answer counts, and rare answers pay up to 1.5× while the most obvious ones pay 0.6×.
- "Climb out" ends your descent and saves your depth.
- Ranks by depth: Caveling, Cave Scout, Spelunker, Crystal Hunter, River Runner, Lava Tamer, Core Diver.

## Showdown (2 to 5 players)

1. Everyone opens the site and types a name. One player clicks **Showdown → Create showdown** and picks 5, 8 or 10 rounds.
2. The others click **Showdown**, type the 4-letter code and **Join**. (A link like `http://192.168.1.23:8000/#ABCD` fills in the code.)
3. The host starts. Everyone gets the same "name one…" question and has 30 seconds to lock in one answer.
4. Scoring per round:
   - the most obvious answer scores **10**, an answer almost nobody gives scores up to **100**;
   - **+25** if you were the only one in the room to give that answer;
   - an invalid answer or no answer scores 0.
5. After each round you see everyone's answers, the most common answers and rare ones nobody tried. The host clicks Next (or it continues by itself after 15 seconds). Highest total wins.

**How rarity works:** every valid answer starts with our own estimate of how often people say it. Each time someone gives an answer it is counted in the database, so the more you play, the more the rarity reflects what your group actually answers.

## Autocorrect

Capitals, accents, punctuation, spaces and leading "the/a/an" don't matter, and small typos are fixed (more typos allowed for longer words, swapped letters count as one). "Amsterdm" becomes "Amsterdam". Numbers and years must be exact, but "eight" and "8" both work. If you're just outside the limit you get "So close!" and one more try.

## Adding your own questions

Edit `questions.json` and restart the server. Stats of existing questions are kept.

A normal question (`lvl` = difficulty 1 to 5, `a` = all accepted answers, the first is shown as the right answer):

```json
{"type": "single", "lvl": 3, "cat": "Geography", "q": "What is the capital of Chile?", "a": ["Santiago", "Santiago de Chile"]}
```

A "name one…" question (each answer has its spellings in `n` and a popularity guess `p` from 1 = rare to 10 = everyone says it):

```json
{"type": "list", "lvl": 2, "cat": "Nature", "q": "Name a big cat.", "a": [
  {"n": ["lion"], "p": 10}, {"n": ["tiger"], "p": 9}, {"n": ["jaguar"], "p": 4}, {"n": ["snow leopard"], "p": 2}
]}
```

## Files

- `server.js` - web server, game rules, autocorrect, rarity and showdown rooms
- `render.yaml` - settings for free hosting on Render
- `questions.json` - 247 normal questions + 43 "name one…" questions
- `public/` - the web page (HTML, CSS, JavaScript)
- `deepdelve.db` - players, scores and answer stats when you run it on your own PC (created automatically; delete it to reset everything)
