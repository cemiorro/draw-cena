# Draw Cena

Party drawing game for phones. Host gets a 4-digit room code, friends join with it.

- 3+ players: Chain (small object, medium object, whole scene, then guess and vote)
- 2 players: Trade-off, Secret phrase, Race

## Run locally
    npm install
    npm start        # http://localhost:3000

## Deploy on Render
1. Push this folder to a GitHub repo.
2. Render: New > Web Service > pick the repo.
3. Build command: `npm install`   Start command: `npm start`
4. Free tier sleeps when idle. Open the site a couple of minutes before the party.

## Tweaks
- Phrases: `phrases.js` (each is [small, medium, scene])
- Timers, rounds, points: top of `server.js` (MODES, VOTE_MS, GUESS_POINTS)
- Test: `npm test` plays every mode with fake players
