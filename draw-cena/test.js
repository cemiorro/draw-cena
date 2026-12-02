'use strict';
// Smoke test: plays every mode end to end with fake clients.
process.env.DC_FAST = '1';
const assert = require('assert');
const { io } = require('socket.io-client');
const { server, isMatch, PHRASES } = require('./server');

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

// ---- matcher
assert(isMatch('pirate eating spaghetti on moon', 'A pirate eating spaghetti on the moon'));
assert(isMatch('pirate', 'A pirate', true));
assert(isMatch('spaghetti', 'eating spaghetti', true));
assert(!isMatch('dog', 'A pirate', true));
assert(isMatch('cat with a hat', 'A cat wearing a hat', true));
assert(isMatch('a cat driving a taxi', 'A cat driving a taxi in the pouring rain'));
assert(isMatch('alien rides bicycle in snowy edmonton', 'An alien riding a bicycle through a snowy Edmonton'));
assert(!isMatch('a dog in a box', 'A cat driving a taxi in the pouring rain'));
assert(!isMatch('', 'A cat driving a taxi'));
assert(!isMatch('cat', 'A cat driving a taxi in the pouring rain'));
// every built-in phrase matches itself and has 3 parts
PHRASES.forEach(p => { assert.strictEqual(p.length, 3); assert(isMatch(p.join(' '), p.join(' '))); });
console.log('matcher ok,', PHRASES.length, 'phrases');

function client(port, name) {
  const s = io('http://localhost:' + port, { transports: ['websocket'] });
  const c = { s, name, state: null, log: [], seen: new Set() };
  s.on('state', st => { c.state = st; c.seen.add(st.screen); react(c); });
  c.emit = (ev, data) => new Promise(res => s.emit(ev, data, res));
  return c;
}

// each client auto-plays whatever the screen asks of it
function react(c) {
  const st = c.state;
  if (st.screen === 'draw' && st.task && !st.submitted) {
    const key = st.roundNo + '-' + st.phase;
    if (c.lastDraw === key) return;
    c.lastDraw = key;
    if (st.task.canSkip && !c.skipped && c.willSkip) { c.skipped = true; c.lastDraw = null; return c.s.emit('skip', { bookIdx: st.task.bookIdx }); }
    c.log.push(['draw', st.mode, st.roundNo, st.phase, st.task.label, st.task.text, st.task.full]);
    setTimeout(() => c.s.emit('submit', { bookIdx: st.task.bookIdx, img: PNG }), 10);
  }
  if (st.screen === 'guess' && st.canGuess && !st.guessed) {
    const key = st.roundNo + '-' + st.guessNo + '-' + (st.stepLabel || '');
    if (c.lastGuess === key) return;
    c.lastGuess = key;
    c.guessCount = (c.guessCount || 0) + 1;
    setTimeout(() => c.s.emit('guess', { text: 'some wild guess' }), 10);
  }
  if (st.screen === 'vote' && !st.myVote) {
    const t = st.tiles.find(x => !x.mine);
    if (t && c.lastVote !== 'v') { c.lastVote = 'v'; setTimeout(() => c.s.emit('vote', { tile: t.id }), 10); }
  }
}

function waitFor(c, pred, ms = 20000) {
  return new Promise((res, rej) => {
    const t0 = Date.now();
    const iv = setInterval(() => {
      if (c.state && pred(c.state)) { clearInterval(iv); res(c.state); }
      else if (Date.now() - t0 > ms) { clearInterval(iv); rej(new Error('timeout waiting; screen=' + (c.state && c.state.screen))); }
    }, 25);
  });
}

async function play(port, n, mode, extra = {}) {
  const cs = [];
  const host = client(port, 'P0'); cs.push(host);
  await new Promise(r => host.s.on('connect', r));
  const created = await host.emit('create', { name: 'P0' });
  assert(created.ok && /^\d{4}$/.test(created.code), 'create');
  for (let i = 1; i < n; i++) {
    const c = client(port, 'P' + i); cs.push(c);
    await new Promise(r => c.s.on('connect', r));
    const j = await c.emit('join', { name: 'P' + i, code: created.code });
    assert(j.ok, 'join');
  }
  if (extra.skip) cs[0].willSkip = true;
  await waitFor(host, s => s.players.length === n);
  if (mode && n === 2) { host.s.emit('setMode', { mode }); await waitFor(host, s => s.mode === mode); }
  if (extra.level) { host.s.emit('setDifficulty', { level: extra.level }); await waitFor(host, s => s.difficulty === extra.level); }
  host.s.emit('start');
  await waitFor(host, s => s.screen === 'final', 60000);
  const st = host.state;
  cs.forEach(c => c.s.close());
  return { cs, st, host };
}

(async () => {
  await new Promise(r => server.listen(0, r));
  const port = server.address().port;

  // bad join
  const probe = client(port, 'x'); await new Promise(r => probe.s.on('connect', r));
  assert(!(await probe.emit('join', { name: 'x', code: '0000' })).ok);
  probe.s.close();

  // chain, 4 players, one uses skip
  let r = await play(port, 4, null, { skip: true });
  assert.strictEqual(r.st.mode, 'chain');
  assert(r.cs.every(c => c.seen.has('vote')), 'chain reaches vote');
  assert(r.st.ranking.length === 4);
  assert(r.st.voteResult && r.st.voteResult.length >= 1, 'vote has a winner');
  const labels = r.cs[1].log.map(l => l[4]);
  assert.deepStrictEqual(labels, ['Small object', 'Medium object', 'The whole scene']);
  console.log('chain(4) ok; winner score', r.st.ranking[0].score);

  // chain, 3 players
  r = await play(port, 3);
  assert.strictEqual(r.st.mode, 'chain'); console.log('chain(3) ok');

  // two player modes
  r = await play(port, 2, 'trade');
  assert.strictEqual(r.st.mode, 'trade'); assert(!r.cs[0].seen.has('vote'));
  console.log('trade ok');

  r = await play(port, 2, 'secret');
  assert.strictEqual(r.st.mode, 'secret');
  const sec = r.cs[0].log.concat(r.cs[1].log);
  assert.strictEqual(sec.length, 4 * 3, 'secret: 12 draw turns total');
  assert.strictEqual(r.cs[0].log.length, 6, 'each player draws 2 full rounds');
  assert(sec.every(l => l[6] && l[5]), 'drawer always sees the piece and full phrase');
  assert.strictEqual(r.cs[1].guessCount + r.cs[0].guessCount, 12, 'a guess after every piece');
  console.log('secret ok');

  for (const level of ['easy', 'medium', 'hard']) {
    const rr = await play(port, 2, 'race', { level });
    const texts = rr.cs[0].log.map(l => l[5]);
    const words = texts.map(t => t.split(' ').length);
    if (level === 'easy') assert(words.every(n => n <= 3), 'easy is short: ' + texts);
    if (level === 'hard') assert(words.every(n => n >= 4), 'hard is a full scene: ' + texts);
    console.log('race ' + level + ':', texts.join(' | '));
  }
  r = await play(port, 2, 'race');
  assert.strictEqual(r.st.mode, 'race');
  assert.strictEqual(r.cs[0].log.length, 3, 'race: 3 rounds');
  console.log('race ok');

  // reconnect mid-game restores the player
  {
    const host = client(port, 'A'); await new Promise(x => host.s.on('connect', x));
    const created = await host.emit('create', { name: 'A' });
    const b = client(port, 'B'); await new Promise(x => b.s.on('connect', x));
    const jb = await b.emit('join', { name: 'B', code: created.code });
    await waitFor(host, s => s.players.length === 2);
    host.s.emit('start');
    await waitFor(b, s => s.screen === 'draw');
    b.s.close();
    const b2 = io('http://localhost:' + port, { transports: ['websocket'] });
    const first = new Promise(x => b2.once('state', x));
    await new Promise(x => b2.on('connect', x));
    const rj = await new Promise(x => b2.emit('rejoin', { code: created.code, token: jb.token }, x));
    assert(rj.ok, 'rejoin ok');
    const st0 = await first;
    assert(st0.you.name === 'B' && st0.screen === 'draw', 'rejoin restores draw screen');
    console.log('rejoin ok');
    host.s.close(); b2.close();
  }

  console.log('ALL TESTS PASSED');
  process.exit(0);
})().catch(e => { console.error('FAIL', e); process.exit(1); });
