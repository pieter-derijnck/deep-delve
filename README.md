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

- Every question is a "name one…" question with dozens to hundreds of right answers (for example "Name a mammal", "Name a river", "Name a play by William Shakespeare"). Any valid answer counts, and the rarer it is, the more points you get.
- You start with 3 torches. You only lock in answers that are on the list; anything else is refused and you try again. A torch goes out when the timer runs out (45 s at the top, 30 s deep down) or when you give up. No torches left = the end.
- Every 6 right answers you reach a new layer: The Entrance, Mossy Tunnels, Crystal Caverns, Underground River, Lava Chambers, The Abyss. Each new layer gives you back a torch (max 3).
- Deeper layers ban the obvious: from the Crystal Caverns on, the most common answers stop counting (top 1, then 3, 5 and 8 in The Abyss). Giving a banned answer costs nothing, you just have to dig deeper.
- Points: difficulty × 100 × rarity bonus (0.6× for the most obvious answer up to 1.5× for a rare one), +10% per answer in your streak (max +100%). A hint halves the points.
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

Capitals, accents, punctuation, hyphens, spaces and a leading "the/a/an" don't matter. Plurals count ("wolves" = wolf, "cherries" = cherry), "St" = "Saint", and words like "river", "lake" or "mount" are optional ("the river thames" = Thames). For people, the surname is enough ("Picasso", "Obama", "van Gogh"), and for characters the first name works too ("Hermione"). Small typos are fixed, with more allowed for longer words ("Mississipi", "Kenedy"). Whenever your answer isn't an exact match, a "Did you mean …?" pop-up shows the closest answers before anything is locked in: pick one, or go back and change it. Answers that aren't on the list can't be locked in at all.

## Adding your own questions

Edit `questions.json` and restart the server. Stats of existing questions are kept.

A "name one…" question (`lvl` = difficulty 1 to 4; each answer has its spellings in `n` and a popularity guess `p`, higher = more people say it):

```json
{"type": "list", "lvl": 2, "cat": "Nature", "q": "Name a big cat.", "a": [
  {"n": ["lion"], "p": 10}, {"n": ["tiger"], "p": 9}, {"n": ["jaguar"], "p": 4}, {"n": ["snow leopard"], "p": 2}
]}
```

## Files

- `server.js` - web server, game rules, autocorrect, rarity and showdown rooms
- `render.yaml` - settings for free hosting on Render
- `questions.json` - 186 broad "name one…" questions with almost 30,000 answers (median 96 per question). Lists were checked against open public-domain lists such as github.com/dariusk/corpora. Popularity starts from open English word-frequency data (wordfreq) and then learns from what players actually answer.
- `public/` - the web page (HTML, CSS, JavaScript)
- `deepdelve.db` - players, scores and answer stats when you run it on your own PC (created automatically; delete it to reset everything)
