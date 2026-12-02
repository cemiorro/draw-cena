'use strict';
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');
const PHRASES = require('./phrases');
const RACE = require('./race-words');
const DIFFICULTIES = ['easy', 'medium', 'hard'];

const PORT = process.env.PORT || 3000;
const FAST = !!process.env.DC_FAST; // shortens waits for automated tests

const app = express();
app.use(express.static(path.join(__dirname, 'public')));
app.get('/healthz', (req, res) => res.send('ok'));
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 8e6, pingTimeout: 30000 });

// ---------------------------------------------------------------- config
const MAX_PLAYERS = 10;
const COLORS = ['#ff6b6b', '#ffa94d', '#ffd43b', '#69db7c', '#38d9a9', '#4dabf7', '#9775fa', '#f783ac', '#a9e34b', '#66d9e8'];
const LAYER_LABELS = ['Small object', 'Medium object', 'The whole scene'];
const GRACE = FAST ? 600 : 4000;
const REVEAL_MS = FAST ? 300 : 10000;
const PIECE_REVEAL_MS = FAST ? 300 : 5000;
// Secret phrase: points per correct piece guess, and for the full phrase at the end
const SECRET_PIECE = { guesser: 1, drawer: 1 };
const SECRET_PHRASE = { guesser: 5, drawer: 3 };
const VOTE_MS = 40000;
const GUESS_POINTS = 2;
const VOTE_POINTS = 3;

// authorPts = points each drawer earns when someone else guesses their picture
const MODES = {
  chain:  { label: 'Chain',         rounds: 1, drawSecs: 40, guessSecs: 25, authorPts: 1 },
  trade:  { label: 'Trade-off',     rounds: 1, drawSecs: 40, guessSecs: 30, authorPts: 1 },
  secret: { label: 'Secret phrase', rounds: 4, drawSecs: 40, guessSecs: 30, authorPts: 2 },
  race:   { label: 'Race',          rounds: 3, drawSecs: 60, guessSecs: 30, authorPts: 1 }
};
const TWO_PLAYER_MODES = ['trade', 'secret', 'race'];

const rooms = new Map();

// ---------------------------------------------------------------- guess matching
const STOP = new Set(['a', 'an', 'the', 'in', 'on', 'at', 'of', 'to', 'through', 'by', 'with', 'for', 'and',
  'from', 'over', 'under', 'into', 'up', 'down', 'across', 'is', 'its', 'his', 'her', 'it', 'while', 'near', 'outside']);

function stem(w) {
  if (w.length > 5 && w.endsWith('ing')) return w.slice(0, -3);
  if (w.length > 4 && w.endsWith('ed')) return w.slice(0, -2);
  if (w.length > 4 && w.endsWith('es')) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith('s')) return w.slice(0, -1);
  return w;
}
function tokens(s) {
  return String(s).toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/)
    .filter(w => w.length > 1 && !STOP.has(w)).map(stem);
}
function sameWord(a, b) {
  if (a === b) return true;
  const m = Math.min(a.length, b.length);
  return m >= 3 && (a.startsWith(b) || b.startsWith(a));
}
function isMatch(guess, phrase, piece) {
  const keys = tokens(phrase);
  const g = tokens(guess);
  if (!keys.length || !g.length) return false;
  const hit = keys.filter(k => g.some(x => sameWord(k, x))).length;
  // a single piece ("eating spaghetti") needs half its key words; a full phrase needs 60% and at least 2
  const need = piece ? Math.max(1, Math.ceil(keys.length * 0.5))
                     : Math.min(keys.length, Math.max(2, Math.ceil(keys.length * 0.6)));
  return hit >= need;
}

// ---------------------------------------------------------------- helpers
function makeCode() {
  for (let i = 0; i < 200; i++) {
    const c = String(1000 + Math.floor(Math.random() * 9000));
    if (!rooms.has(c)) return c;
  }
  return null;
}
function shuffle(a) {
  a = a.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
function cleanName(n, room) {
  let base = String(n || '').replace(/[<>]/g, '').trim().slice(0, 14) || 'Player';
  let name = base, i = 2;
  while (room.players.some(p => p.name.toLowerCase() === name.toLowerCase())) name = base + ' ' + i++;
  return name;
}
const byPid = (room, pid) => room.players.find(p => p.pid === pid);
const phraseOf = book => book.parts.join(' ');

// ---------------------------------------------------------------- picking phrases
// Half the time a hand-written phrase, half the time one built at random (who + doing + where),
// so there are hundreds of thousands of possibilities. Recently used phrases, animals and places
// are skipped, and the memory lasts across games, so new rooms don't replay the same words.
const MIX = PHRASES.mix;
const recentGlobal = [];
const rnd = a => a[Math.floor(Math.random() * a.length)];
const leadOf = parts => parts[0].toLowerCase().split(' ').slice(0, 2).join(' ');   // "a pig", "santa"
const tailOf = parts => parts.join(' ').toLowerCase().split(' ').slice(-2).join(' '); // "a skateboard"

function pickPhrase(room) {
  const level = room.mode === 'race' ? room.difficulty : 'hard';
  room.recentWho = room.recentWho || [];
  room.recentWhere = room.recentWhere || [];
  room.recentTail = room.recentTail || [];
  const fresh = parts => {
    const t = parts.join(' ').toLowerCase();
    return !recentGlobal.includes(t) && !room.recentWho.includes(leadOf(parts)) && !room.recentTail.includes(tailOf(parts)) &&
      (parts.length < 3 || !room.recentWhere.includes(parts[2].toLowerCase()));
  };
  // hand-written list: no repeats in a room until the whole list has been used
  const curated = (list, tag) => {
    let idx = [];
    for (let i = 0; i < list.length; i++) if (!room.used.has(tag + i)) idx.push(i);
    if (!idx.length) { for (let i = 0; i < list.length; i++) room.used.delete(tag + i); idx = list.map((_, i) => i); }
    let pick = null;
    for (let tries = 0; tries < 40 && pick === null; tries++) { const i = rnd(idx); if (fresh(list[i])) pick = i; }
    if (pick === null) pick = rnd(idx);
    room.used.add(tag + pick);
    return list[pick];
  };
  const built = make => {
    for (let tries = 0; tries < 40; tries++) { const p = make(); if (fresh(p)) return p; }
    return make();
  };
  let out;
  if (level === 'easy') {
    out = curated(RACE.easy.map(w => [w]), 'e');
  } else if (level === 'medium') {
    out = Math.random() < 0.5 ? curated(RACE.medium.map(w => [w]), 'm')
      : built(() => [rnd(RACE.mediumWho) + ' ' + rnd(RACE.mediumExtra)]);
  } else {
    out = Math.random() < 0.5 ? curated(PHRASES, 'h')
      : built(() => [rnd(MIX.who), rnd(MIX.doing), rnd(MIX.where)]);
  }
  recentGlobal.push(out.join(' ').toLowerCase());
  if (recentGlobal.length > 400) recentGlobal.shift();
  room.recentWho = [leadOf(out)].concat(room.recentWho).slice(0, 10);
  room.recentTail = [tailOf(out)].concat(room.recentTail).slice(0, 6);
  if (out.length > 2) room.recentWhere = [out[2].toLowerCase()].concat(room.recentWhere).slice(0, 8);
  return out.slice();
}

function lobbyMode(room) {
  const n = room.players.length;
  if (n >= 3) return 'chain';
  if (n === 2) return TWO_PLAYER_MODES.includes(room.mode) ? room.mode : 'trade';
  return null;
}

// ---------------------------------------------------------------- timers
function clearTimer(room) { if (room.timer) { clearTimeout(room.timer); room.timer = null; } }
function setTimer(room, ms, fn) { clearTimer(room); room.timer = setTimeout(fn, ms); }

// ---------------------------------------------------------------- who does what
function authorOf(room, bi, k) {
  const r = room.round;
  switch (room.mode) {
    case 'chain': return r.pids[(bi + k) % r.pids.length];
    case 'trade': return r.pids[(bi + (k % 2)) % 2];
    case 'secret': return r.A;
    case 'race': return r.pids[bi];
  }
}
function guessersOf(room, bi) {
  const r = room.round;
  if (room.mode === 'secret') return [r.B];
  if (room.mode === 'race' || room.mode === 'trade') return [r.pids[1 - bi]];
  return r.pids.slice();
}

function taskFor(room, p) {
  const r = room.round, k = r.phase;
  for (let bi = 0; bi < r.books.length; bi++) {
    if (authorOf(room, bi, k) !== p.pid) continue;
    const b = r.books[bi];
    const t = {
      bookIdx: bi,
      bg: b.layers.slice(0, k).map(l => l.img),
      canSkip: k === 0 && !r.skippedBy.has(p.pid),
      label: LAYER_LABELS[k],
      text: b.parts[k],
      full: null,
      hint: ''
    };
    if (room.mode === 'chain' || room.mode === 'trade') {
      t.hint = 'You only see your part. The rest is a mystery!';
    } else if (room.mode === 'secret') {
      t.label = (k === 0 ? 'Draw piece 1: ' : k === 1 ? 'Add piece 2: ' : 'Add piece 3: ') + LAYER_LABELS[k].toLowerCase();
      t.full = phraseOf(b);
      t.hint = k < 2 ? 'Your partner guesses this piece next. No words in the drawing!'
                     : 'Last piece! Then your partner guesses the whole phrase.';
    } else if (room.mode === 'race') {
      t.label = 'Draw this (' + room.difficulty + ')';
      t.text = phraseOf(b);
      t.hint = 'Your opponent will try to guess it.';
    }
    return t;
  }
  return null;
}

// ---------------------------------------------------------------- progress
function progress(room) {
  const r = room.round;
  if (room.screen === 'draw') {
    const authors = [...new Set(r.books.map((b, bi) => authorOf(room, bi, r.phase)))];
    const done = authors.filter(pid => r.subs.has(pid)).length;
    const waiting = authors.filter(pid => !r.subs.has(pid)).map(pid => byPid(room, pid).name);
    return { done, total: authors.length, waiting };
  }
  if (room.screen === 'guess') {
    const g = guessersOf(room, r.guessIdx);
    const done = g.filter(pid => r.guesses[pid] !== undefined).length;
    return { done, total: g.length, waiting: g.filter(pid => r.guesses[pid] === undefined).map(pid => byPid(room, pid).name) };
  }
  if (room.screen === 'vote') {
    const done = room.players.filter(p => r.votes[p.pid]).length;
    return { done, total: room.players.length, waiting: room.players.filter(p => !r.votes[p.pid]).map(p => p.name) };
  }
  return null;
}
function emitProgress(room) {
  const pr = progress(room);
  if (pr) io.to(room.code).emit('progress', pr);
}

// ---------------------------------------------------------------- views
function view(room, p) {
  const v = {
    code: room.code,
    you: { pid: p.pid, name: p.name, host: room.hostPid === p.pid },
    players: room.players.map(x => ({ pid: x.pid, name: x.name, color: x.color, score: x.score, connected: x.connected })),
    screen: room.screen,
    mode: room.mode,
    modeLabel: room.mode ? MODES[room.mode].label : null
  };
  const r = room.round;
  if (room.screen === 'lobby') {
    const n = room.players.length;
    v.mode = lobbyMode(room);
    v.modeLabel = v.mode ? MODES[v.mode].label : null;
    v.modeChoices = n === 2 ? TWO_PLAYER_MODES.map(m => ({ id: m, label: MODES[m].label })) : [];
    v.canStart = n >= 2;
    v.difficulty = room.difficulty;
    v.hostName = byPid(room, room.hostPid).name;
    return v;
  }
  v.roundNo = room.roundNo + 1;
  v.rounds = MODES[room.mode].rounds;
  v.progress = progress(room);

  if (room.screen === 'draw') {
    v.phase = r.phase + 1;
    v.phases = r.phases;
    v.remaining = Math.max(0, r.deadline - Date.now());
    v.totalMs = r.drawSecs * 1000;
    v.task = taskFor(room, p);
    v.submitted = r.subs.has(p.pid);
    if (!v.task) {
      const bi = 0;
      const who = byPid(room, authorOf(room, bi, r.phase));
      v.otherDrawer = who ? who.name : '';
    }
  } else if (room.screen === 'guess') {
    const b = r.books[r.guessIdx];
    v.guessNo = r.guessIdx + 1;
    v.guessTotal = r.books.length;
    v.layers = b.layers.map(l => l.img);
    v.remaining = Math.max(0, r.deadline - Date.now());
    v.totalMs = MODES[room.mode].guessSecs * 1000;
    v.canGuess = guessersOf(room, r.guessIdx).includes(p.pid);
    v.guessed = r.guesses[p.pid] !== undefined;
    const gs = guessersOf(room, r.guessIdx).map(pid => byPid(room, pid).name);
    v.guessers = gs;
    if (room.mode === 'secret') {
      const last = r.phase === r.phases - 1;
      v.stepLabel = 'Round ' + (room.roundNo + 1) + ' of ' + MODES.secret.rounds + ' · Piece ' + (r.phase + 1) + ' of 3';
      v.guessHeading = last ? 'Guess the whole phrase! (' + SECRET_PHRASE.guesser + ' pts)'
                            : 'What did they just add? (' + SECRET_PIECE.guesser + ' pt)';
      v.known = b.parts.slice(0, r.phase);
      v.placeholder = last ? 'e.g. a dog in a box on the moon' : 'e.g. a dog';
    }
  } else if (room.screen === 'reveal') {
    const rv = r.reveal;
    v.reveal = rv;
    v.remaining = Math.max(0, r.deadline - Date.now());
    v.totalMs = r.revealMs || REVEAL_MS;
    v.guessNo = r.guessIdx + 1;
    if (room.mode === 'secret') v.stepLabel = 'Round ' + (room.roundNo + 1) + ' of ' + MODES.secret.rounds + ' · Piece ' + (r.phase + 1) + ' of 3';
    v.guessTotal = r.books.length;
  } else if (room.screen === 'vote') {
    v.remaining = Math.max(0, r.deadline - Date.now());
    v.totalMs = VOTE_MS;
    v.books = r.books.map(b => b.layers.map(l => l.img));
    v.tiles = r.tiles.map(t => ({
      id: t.id, bi: t.bi, k: t.k,
      name: byPid(room, t.pid).name,
      label: LAYER_LABELS[t.k],
      mine: t.pid === p.pid
    }));
    v.myVote = r.votes[p.pid] || null;
  } else if (room.screen === 'final') {
    v.ranking = room.players.map(x => ({ pid: x.pid, name: x.name, color: x.color, score: x.score }))
      .sort((a, b) => b.score - a.score);
    if (r && r.voteResult) {
      v.voteResult = r.voteResult.map(w => ({
        name: w.name, label: w.label, votes: w.votes,
        imgs: r.books[w.bi].layers.slice(0, w.k + 1).map(l => l.img)
      }));
    }
  }
  return v;
}

function emitTo(room, p) {
  if (p.sid) io.to(p.sid).emit('state', view(room, p));
}
function emitAll(room) {
  room.players.forEach(p => { if (p.connected) emitTo(room, p); });
}

// ---------------------------------------------------------------- game flow
function startGame(room) {
  room.mode = lobbyMode(room);
  room.roundNo = 0;
  room.players.forEach(p => { p.score = 0; });
  room.used = new Set();
  startRound(room);
}

function startRound(room) {
  const cfg = MODES[room.mode];
  const ids = room.players.map(p => p.pid);
  const r = {
    pids: room.mode === 'chain' ? shuffle(ids) : ids,
    phases: 3, phase: 0,
    drawSecs: cfg.drawSecs,
    subs: new Set(), skippedBy: new Set(),
    books: [], guessIdx: -1, guesses: {}, reveal: null,
    deadline: 0, tiles: [], votes: {}, voteResult: null
  };
  const mk = () => ({ parts: pickPhrase(room), layers: [] });
  room.round = r;
  if (room.mode === 'chain') {
    r.books = r.pids.map(mk);
  } else if (room.mode === 'trade') {
    r.books = [mk(), mk()];
  } else if (room.mode === 'secret') {
    r.A = r.pids[room.roundNo % 2];
    r.B = r.pids[(room.roundNo + 1) % 2];
    r.books = [mk()];
  } else if (room.mode === 'race') {
    r.phases = 1;
    r.books = [mk(), mk()];
  }
  startPhase(room, 0);
}

function startPhase(room, k) {
  const r = room.round;
  r.phase = k;
  r.subs = new Set();
  room.screen = 'draw';
  r.deadline = Date.now() + r.drawSecs * 1000;
  setTimer(room, r.drawSecs * 1000 + GRACE, () => endPhase(room));
  emitAll(room);
}

function endPhase(room) {
  if (room.screen !== 'draw') return;
  const r = room.round;
  clearTimer(room);
  r.books.forEach((b, bi) => {
    if (!b.layers[r.phase]) b.layers[r.phase] = { pid: authorOf(room, bi, r.phase), img: '' };
  });
  if (room.mode === 'secret') startGuess(room, 0);
  else if (r.phase + 1 < r.phases) startPhase(room, r.phase + 1);
  else startGuess(room, 0);
}

function startGuess(room, j) {
  const r = room.round;
  r.guessIdx = j;
  r.guesses = {};
  room.screen = 'guess';
  const ms = MODES[room.mode].guessSecs * 1000;
  r.deadline = Date.now() + ms;
  setTimer(room, ms + GRACE, () => startReveal(room));
  emitAll(room);
  maybeAdvance(room);
}

function startReveal(room) {
  if (room.screen !== 'guess') return;
  const r = room.round, cfg = MODES[room.mode];
  clearTimer(room);
  const book = r.books[r.guessIdx];
  const secret = room.mode === 'secret';
  const piece = secret && r.phase < r.phases - 1;
  const phrase = piece ? book.parts[r.phase] : phraseOf(book);
  const authors = [...new Set(book.layers.map(l => l.pid))];
  const delta = {};
  const add = (pid, n) => { delta[pid] = (delta[pid] || 0) + n; };
  const results = guessersOf(room, r.guessIdx).map(pid => {
    const text = r.guesses[pid] || '';
    const lenient = piece || (room.mode === 'race' && room.difficulty !== 'hard');
    const correct = !!text && isMatch(text, phrase, lenient);
    if (correct && secret) {
      const pts = piece ? SECRET_PIECE : SECRET_PHRASE;
      add(pid, pts.guesser);
      add(r.A, pts.drawer);
    } else if (correct) {
      add(pid, GUESS_POINTS);
      authors.filter(a => a !== pid).forEach(a => add(a, cfg.authorPts));
    }
    return { pid, name: byPid(room, pid).name, guess: text, correct };
  });
  Object.keys(delta).forEach(pid => { byPid(room, pid).score += delta[pid]; });
  r.reveal = {
    phrase,
    parts: book.parts,
    layers: book.layers.map((l, k) => ({ img: l.img, name: byPid(room, l.pid).name, label: LAYER_LABELS[k] })),
    results,
    delta: Object.keys(delta).map(pid => ({ name: byPid(room, pid).name, pts: delta[pid] })),
    mode: room.mode,
    heading: piece ? 'Piece ' + (r.phase + 1) + ' was' : 'The phrase was',
    final: !piece
  };
  room.screen = 'reveal';
  r.revealMs = piece ? PIECE_REVEAL_MS : REVEAL_MS;
  r.deadline = Date.now() + r.revealMs;
  setTimer(room, r.revealMs, () => afterReveal(room));
  emitAll(room);
}

function afterReveal(room) {
  if (room.screen !== 'reveal') return;
  const r = room.round;
  if (room.mode === 'secret' && r.phase + 1 < r.phases) return startPhase(room, r.phase + 1);
  if (r.guessIdx + 1 < r.books.length) return startGuess(room, r.guessIdx + 1);
  room.roundNo++;
  if (room.roundNo < MODES[room.mode].rounds) return startRound(room);
  room.roundNo = MODES[room.mode].rounds - 1; // keep "Round x of y" sensible on the final screen
  if (room.mode === 'chain') return startVote(room);
  finish(room);
}

function startVote(room) {
  const r = room.round;
  r.tiles = [];
  r.books.forEach((b, bi) => b.layers.forEach((l, k) => {
    if (l.img) r.tiles.push({ id: bi + '-' + k, bi, k, pid: l.pid });
  }));
  if (!r.tiles.length) return finish(room);
  r.votes = {};
  room.screen = 'vote';
  r.deadline = Date.now() + VOTE_MS;
  setTimer(room, VOTE_MS + GRACE, () => endVote(room));
  emitAll(room);
}

function endVote(room) {
  if (room.screen !== 'vote') return;
  const r = room.round;
  clearTimer(room);
  const counts = {};
  Object.values(r.votes).forEach(id => { counts[id] = (counts[id] || 0) + 1; });
  const max = Math.max(0, ...Object.values(counts));
  r.voteResult = [];
  if (max > 0) {
    r.tiles.filter(t => counts[t.id] === max).forEach(t => {
      byPid(room, t.pid).score += VOTE_POINTS;
      r.voteResult.push({ name: byPid(room, t.pid).name, label: LAYER_LABELS[t.k], votes: max, bi: t.bi, k: t.k });
    });
  }
  finish(room);
}

function finish(room) {
  clearTimer(room);
  room.screen = 'final';
  emitAll(room);
}

// A player who just dropped (phone locked, wifi blip) still counts for a few seconds so they can rejoin.
const DROP_GRACE_MS = FAST ? 1500 : 8000;
const LOBBY_GRACE_MS = FAST ? 1000 : 45000;
const present = p => p.connected || Date.now() - (p.discAt || 0) < DROP_GRACE_MS;

function maybeAdvance(room) {
  const r = room.round;
  if (room.screen === 'draw') {
    const need = r.books.map((b, bi) => authorOf(room, bi, r.phase)).filter(pid => present(byPid(room, pid)));
    if (need.every(pid => r.subs.has(pid))) endPhase(room);
  } else if (room.screen === 'guess') {
    const need = guessersOf(room, r.guessIdx).filter(pid => present(byPid(room, pid)));
    if (need.every(pid => r.guesses[pid] !== undefined)) startReveal(room);
  } else if (room.screen === 'vote') {
    const need = room.players.filter(present);
    if (need.every(p => r.votes[p.pid])) endVote(room);
  }
}

// ---------------------------------------------------------------- sockets
function attach(socket, room, p) {
  p.sid = socket.id;
  p.connected = true;
  socket.data.code = room.code;
  socket.data.pid = p.pid;
  socket.join(room.code);
}
function ctx(socket) {
  const room = rooms.get(socket.data.code);
  const p = room && byPid(room, socket.data.pid);
  if (!p || p.sid !== socket.id) return {};
  return { room, p };
}

io.on('connection', socket => {
  socket.on('create', (d, cb) => {
    const { name } = d || {};
    const code = makeCode();
    if (!code) return cb && cb({ ok: false, error: 'Server is busy, try again.' });
    const room = {
      code, players: [], hostPid: null, mode: null, difficulty: 'easy', screen: 'lobby', round: null,
      roundNo: 0, used: new Set(), timer: null, touched: Date.now(), pidSeq: 0
    };
    rooms.set(code, room);
    const p = addPlayer(room, name);
    room.hostPid = p.pid;
    attach(socket, room, p);
    cb && cb({ ok: true, code, token: p.token });
    emitAll(room);
  });

  socket.on('join', (d, cb) => {
    let { name, code } = d || {};
    const room = rooms.get(String(code || '').trim());
    if (!room) return cb && cb({ ok: false, error: 'No game with that code.' });
    if (room.screen !== 'lobby') return cb && cb({ ok: false, error: 'That game has already started.' });
    if (room.players.length >= MAX_PLAYERS) return cb && cb({ ok: false, error: 'That game is full.' });
    const p = addPlayer(room, name);
    attach(socket, room, p);
    cb && cb({ ok: true, code: room.code, token: p.token });
    emitAll(room);
  });

  socket.on('rejoin', (d, cb) => {
    let { code, token } = d || {};
    const room = rooms.get(String(code || ''));
    const p = room && room.players.find(x => x.token === token);
    if (!p) return cb && cb({ ok: false });
    attach(socket, room, p);
    room.touched = Date.now();
    cb && cb({ ok: true });
    emitTo(room, p);
    emitProgress(room);
  });

  socket.on('setDifficulty', (d) => {
    let { level } = d || {};
    const { room, p } = ctx(socket);
    if (!room || room.screen !== 'lobby' || room.hostPid !== p.pid || !DIFFICULTIES.includes(level)) return;
    room.difficulty = level;
    emitAll(room);
  });

  socket.on('setMode', (d) => {
    let { mode } = d || {};
    const { room, p } = ctx(socket);
    if (!room || room.screen !== 'lobby' || room.hostPid !== p.pid) return;
    if (room.players.length === 2 && TWO_PLAYER_MODES.includes(mode)) {
      room.mode = mode;
      emitAll(room);
    }
  });

  socket.on('start', () => {
    const { room, p } = ctx(socket);
    if (!room || room.screen !== 'lobby' || room.hostPid !== p.pid) return;
    if (room.players.length < 2) return;
    startGame(room);
  });

  socket.on('submit', (d) => {
    let { bookIdx, img } = d || {};
    bookIdx = Number(bookIdx);
    const { room, p } = ctx(socket);
    if (!room || room.screen !== 'draw') return;
    const r = room.round;
    if (!r.books[bookIdx] || authorOf(room, bookIdx, r.phase) !== p.pid || r.subs.has(p.pid)) return;
    const ok = typeof img === 'string' && img.length < 3e6 && /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(img);
    r.books[bookIdx].layers[r.phase] = { pid: p.pid, img: ok ? img : '' };
    r.subs.add(p.pid);
    room.touched = Date.now();
    emitProgress(room);
    maybeAdvance(room);
  });

  socket.on('skip', (d) => {
    let { bookIdx } = d || {};
    bookIdx = Number(bookIdx);
    const { room, p } = ctx(socket);
    if (!room || room.screen !== 'draw') return;
    const r = room.round;
    if (r.phase !== 0 || r.skippedBy.has(p.pid) || r.subs.has(p.pid)) return;
    if (!r.books[bookIdx] || authorOf(room, bookIdx, 0) !== p.pid) return;
    r.skippedBy.add(p.pid);
    r.books[bookIdx].parts = pickPhrase(room);
    emitTo(room, p);
  });

  socket.on('guess', (d) => {
    let { text } = d || {};
    const { room, p } = ctx(socket);
    if (!room || room.screen !== 'guess') return;
    const r = room.round;
    if (!guessersOf(room, r.guessIdx).includes(p.pid) || r.guesses[p.pid] !== undefined) return;
    r.guesses[p.pid] = String(text || '').slice(0, 80).trim();
    emitProgress(room);
    maybeAdvance(room);
  });

  socket.on('vote', (d) => {
    let { tile } = d || {};
    const { room, p } = ctx(socket);
    if (!room || room.screen !== 'vote') return;
    const r = room.round;
    const t = r.tiles.find(x => x.id === tile);
    if (!t || t.pid === p.pid || r.votes[p.pid]) return;
    r.votes[p.pid] = t.id;
    emitProgress(room);
    maybeAdvance(room);
  });

  socket.on('again', () => {
    const { room, p } = ctx(socket);
    if (!room || room.screen !== 'final' || room.hostPid !== p.pid) return;
    clearTimer(room);
    room.screen = 'lobby';
    room.round = null;
    room.players.forEach(x => { x.score = 0; });
    room.players = room.players.filter(x => x.connected);
    if (!byPid(room, room.hostPid)) room.hostPid = room.players[0].pid;
    emitAll(room);
  });

  socket.on('leave', () => {
    const { room, p } = ctx(socket);
    if (!room || !p) return;
    socket.leave(room.code);
    socket.data.code = null;
    p.connected = false; p.discAt = 0; p.sid = null; p.token = null;
    if (room.screen === 'lobby') removeFromLobby(room, p);
    else { handOffHost(room, p); maybeAdvance(room); }
  });

  socket.on('disconnect', () => {
    const { room, p } = ctx(socket);
    if (!room || !p || p.sid !== socket.id) return;
    p.connected = false;
    p.discAt = Date.now();
    room.touched = Date.now();
    if (room.screen === 'lobby') {
      emitAll(room);
      setTimeout(() => {
        if (rooms.get(room.code) !== room || room.screen !== 'lobby' || p.connected) return;
        removeFromLobby(room, p);
      }, LOBBY_GRACE_MS);
    } else {
      handOffHost(room, p);
      setTimeout(() => { if (rooms.get(room.code) === room) maybeAdvance(room); }, DROP_GRACE_MS + 100);
    }
  });
});

function removeFromLobby(room, p) {
  room.players = room.players.filter(x => x !== p);
  if (!room.players.length) { clearTimer(room); rooms.delete(room.code); return; }
  handOffHost(room, p);
  emitAll(room);
}
function handOffHost(room, p) {
  if (room.hostPid !== p.pid) return;
  const h = room.players.find(x => x.connected && x !== p);
  if (h) { room.hostPid = h.pid; emitAll(room); }
}

function addPlayer(room, name) {
  const pid = 'p' + (++room.pidSeq);
  const p = {
    pid, token: crypto.randomBytes(8).toString('hex'), sid: null,
    name: cleanName(name, room), color: COLORS[(room.pidSeq - 1) % COLORS.length],
    score: 0, connected: true
  };
  room.players.push(p);
  return p;
}

// Clean up abandoned rooms
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    const anyone = room.players.some(p => p.connected);
    if (!anyone && now - room.touched > 10 * 60 * 1000) { clearTimer(room); rooms.delete(code); }
    else if (now - room.touched > 4 * 60 * 60 * 1000) { clearTimer(room); rooms.delete(code); }
  }
}, 60 * 1000).unref();

process.on('uncaughtException', e => console.error('Unexpected error:', e));

if (require.main === module) {
  server.listen(PORT, () => console.log('Draw Cena listening on ' + PORT));
}
module.exports = { server, isMatch, PHRASES, rooms };
