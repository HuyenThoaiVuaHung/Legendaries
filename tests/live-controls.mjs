/** Tests for waiting screen lock, sync-from-bank, and per-room custom soundboard. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { io } from 'socket.io-client';
import * as Y from 'yjs';

const base = `http://localhost:${process.argv[2] ?? '8080'}`;
const suffix = randomUUID().slice(0, 8);
const sockets = [];

async function request(path, status, { method = 'GET', token, body, headers = {} } = {}) {
  const reqHeaders = { ...headers };
  if (token) reqHeaders.Authorization = `Bearer ${token}`;
  if (body !== undefined && !(body instanceof FormData)) {
    reqHeaders['Content-Type'] = 'application/json';
    body = JSON.stringify(body);
  }
  const response = await fetch(base + path, { method, headers: reqHeaders, body, signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, status, `${method} ${path} returned ${response.status}, expected ${status}`);
  if (status === 204) return;
  if (response.headers.get('content-type')?.includes('application/json')) return response.json();
  return Buffer.from(await response.arrayBuffer());
}

async function connect(token) {
  const socket = io(base, { auth: { token }, reconnection: false, timeout: 4000 });
  sockets.push(socket);
  await once(socket, 'connect', { signal: AbortSignal.timeout(5000) });
  return socket;
}

/** Minimal valid PCM WAV header (44 bytes). */
function makeWavBuffer() {
  const buf = Buffer.alloc(44);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(8000, 24);
  buf.writeUInt32LE(8000, 28);
  buf.writeUInt16LE(1, 32);
  buf.writeUInt16LE(8, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(0, 40);
  return buf;
}

const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);

async function connectBank(token, setId) {
  const doc = new Y.Doc();
  const socket = io(base + '/bank', {
    autoConnect: false, reconnection: false, forceNew: true,
    auth: { token, setId, tabId: randomUUID() },
  });
  sockets.push(socket);
  const synced = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Bank Yjs sync timed out')), 5000);
    let epoch;
    socket.on('yjs:sync-step1', (payload) => {
      if (typeof payload?.epoch === 'number') epoch = payload.epoch;
      socket.emit('yjs:sync-step1', { epoch, sv: Y.encodeStateVector(doc) });
    });
    socket.once('yjs:sync-step2', (payload) => {
      if (typeof payload?.epoch === 'number') epoch = payload.epoch;
      Y.applyUpdate(doc, new Uint8Array(payload?.update ?? payload), 'remote');
      clearTimeout(timer);
      resolve();
    });
    socket.on('yjs:update', (raw) => Y.applyUpdate(doc, new Uint8Array(raw?.update ?? raw), 'remote'));
    socket.once('connect_error', (err) => { clearTimeout(timer); reject(err); });
  });
  socket.connect();
  await synced;
  return { socket, doc };
}

async function addBankQuestion(socket, doc, poolId, fields) {
  let update;
  const onUpdate = (u, origin) => { if (origin === 'local') update = u; };
  doc.on('update', onUpdate);
  try {
    doc.transact(() => {
      const id = randomUUID();
      const qMap = new Y.Map();
      const qText = new Y.Text();
      qText.insert(0, fields.question);
      const aText = new Y.Text();
      aText.insert(0, fields.answer);
      qMap.set('question', qText);
      qMap.set('answer', aText);
      qMap.set('type', fields.type ?? 0);
      qMap.set('value', fields.value ?? 0);
      qMap.set('mediaSrcName', '');
      qMap.set('secondaryMediaSrcName', '');
      doc.getMap('questions').set(id, qMap);
      doc.getMap('pools').get(poolId).push([id]);
    }, 'local');
  } finally {
    doc.off('update', onUpdate);
  }
  const ack = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('yjs:update ack timed out')), 5000);
    socket.emit('yjs:update', update, (res) => { clearTimeout(timer); resolve(res); });
  });
  assert.equal(ack?.ok, true, ack?.error);
}

try {
  const host = await request('/api/accounts', 201, {
    method: 'POST',
    body: { username: `live_${suffix}`, password: 'live-controls-pass-123' },
  });

  // ------------------------------------------------------------------ Bank sync
  const set = await request('/api/bank', 201, {
    token: host.token,
    method: 'POST',
    body: { name: 'Live Sync Set' },
  });
  const bankClient = await connectBank(host.token, set.id);
  await addBankQuestion(bankClient.socket, bankClient.doc, 'chp', { question: 'Initial CHP', answer: 'A1', type: 0, value: 0 });

  const room = await request('/api/rooms', 201, {
    token: host.token,
    method: 'POST',
    body: { bankItemId: set.id },
  });
  const adminToken = room.token;
  const info = await request('/api/rooms/current', 200, { token: adminToken });
  assert.equal(info.sourceBankItemId, set.id);

  await request('/api/match/players/0', 200, {
    method: 'PATCH',
    token: adminToken,
    body: { player: { id: 1, name: 'Minh', score: 120, isReady: true } },
  });
  await request('/api/match/position', 200, {
    method: 'PATCH',
    token: adminToken,
    body: { position: 'VCNV_Q' },
  });

  await addBankQuestion(bankClient.socket, bankClient.doc, 'chp', { question: 'Synced CHP', answer: 'A2', type: 0, value: 0 });

  const secretAdmin = await request('/api/rooms/join', 200, {
    method: 'POST',
    body: { code: room.code, secret: room.secrets.admin },
  });
  await request('/api/rooms/current/sync-from-bank', 403, {
    method: 'POST',
    token: secretAdmin.token,
    body: {},
  });

  const synced = await request('/api/rooms/current/sync-from-bank', 200, {
    method: 'POST',
    token: adminToken,
    body: {},
  });
  assert.equal(synced.sourceBankItemId, set.id);

  const matchAfterSync = await request('/api/match', 200, { token: adminToken });
  assert.equal(matchAfterSync.position, 'VCNV_Q');
  assert.equal(matchAfterSync.players[0].name, 'Minh');
  assert.equal(matchAfterSync.players[0].score, 120);
  assert.equal(matchAfterSync.players[0].isReady, true);

  const chpAfterSync = await request('/api/rounds/chp', 200, { token: adminToken });
  assert.ok(chpAfterSync.questions.some((q) => q.question === 'Synced CHP'));
  console.log('PASS  sync-from-bank updates questions while preserving players, scores, and position');

  // ------------------------------------------------------------------ Soundboard
  const badForm = new FormData();
  badForm.append('file', new Blob([PNG_HEADER], { type: 'image/png' }), 'not-audio.png');
  await request('/api/soundboard', 415, { method: 'POST', token: adminToken, body: badForm });

  const wavForm = new FormData();
  wavForm.append('file', new Blob([makeWavBuffer()], { type: 'audio/wav' }), 'fanfare.wav');
  wavForm.append('name', 'Nhạc mở màn');
  const clip = await request('/api/soundboard', 201, { method: 'POST', token: adminToken, body: wavForm });
  assert.equal(clip.name, 'Nhạc mở màn');
  assert.ok(clip.url.includes(`/rooms/${room.roomId}/media/soundboard/`));

  const fetchedAudio = await fetch(base + clip.url, { signal: AbortSignal.timeout(5000) });
  assert.equal(fetchedAudio.status, 200);
  assert.equal(fetchedAudio.headers.get('content-type'), 'audio/wav');

  const renamed = await request(`/api/soundboard/${clip.id}`, 200, {
    method: 'PATCH',
    token: adminToken,
    body: { name: 'Vỗ tay' },
  });
  assert.equal(renamed.name, 'Vỗ tay');

  const viewerJoin = await request('/api/rooms/join', 200, {
    method: 'POST',
    body: { code: room.code },
  });
  const adminSocket = await connect(adminToken);
  const viewerSocket = await connect(viewerJoin.token);

  const playEvent = once(viewerSocket, 'soundboard-state', { signal: AbortSignal.timeout(5000) });
  adminSocket.emit('soundboard-control', { action: 'play', clipId: clip.id, loop: true });
  const [playUpdate] = await playEvent;
  assert.equal(playUpdate.state.playing, true);
  assert.equal(playUpdate.state.clipId, clip.id);
  assert.equal(playUpdate.state.loop, true);
  assert.equal(playUpdate.state.url, clip.url);

  const volEvent = once(viewerSocket, 'soundboard-state', { signal: AbortSignal.timeout(5000) });
  adminSocket.emit('soundboard-control', { action: 'volume', value: 0.4 });
  const [volUpdate] = await volEvent;
  assert.equal(volUpdate.state.volume, 0.4);
  console.log('PASS  soundboard upload, rename, stream, and remote playback state');

  // ------------------------------------------------------------------ Waiting screen lock
  const lockEvent = once(viewerSocket, 'waiting-screen-lock', { signal: AbortSignal.timeout(5000) });
  adminSocket.emit('set-waiting-screen-lock', true);
  const [locked] = await lockEvent;
  assert.equal(locked, true);

  let leakedSfx = false;
  viewerSocket.on('play-sfx', () => { leakedSfx = true; });
  adminSocket.emit('play-sfx', 'KD_START');
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(leakedSfx, false, 'round SFX must be suppressed while waiting screen is locked');

  const liveWhileLocked = await request('/api/match/live-state', 200, { token: viewerJoin.token });
  assert.equal(liveWhileLocked.waitingScreenLocked, true);
  assert.equal(liveWhileLocked.soundboard.playing, true, 'locking waiting screen must not stop custom soundboard');

  // Non-staff cannot unlock
  viewerSocket.emit('set-waiting-screen-lock', false);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal((await request('/api/match/live-state', 200, { token: viewerJoin.token })).waitingScreenLocked, true);

  // Switching to PNTS unlocks waiting screen automatically
  const unlockByPoints = once(viewerSocket, 'waiting-screen-lock', { signal: AbortSignal.timeout(5000) });
  await request('/api/match/position', 200, {
    method: 'PATCH',
    token: adminToken,
    body: { position: 'PNTS' },
  });
  const [unlockedVal] = await unlockByPoints;
  assert.equal(unlockedVal, false);
  console.log('PASS  waiting screen lock suppresses round SFX, preserves soundboard, and unlocks on PNTS');

  // Deleting active soundboard clip stops playback and removes file
  const stopOnDelete = once(viewerSocket, 'soundboard-state', { signal: AbortSignal.timeout(5000) });
  await request(`/api/soundboard/${clip.id}`, 204, { method: 'DELETE', token: adminToken });
  const [stopUpdate] = await stopOnDelete;
  assert.equal(stopUpdate.state.playing, false);
  assert.equal(stopUpdate.state.clipId, null);
  const deletedFileRes = await fetch(base + clip.url, { signal: AbortSignal.timeout(5000) });
  assert.equal(deletedFileRes.status, 404);
  const remaining = await request('/api/soundboard', 200, { token: adminToken });
  assert.equal(remaining.length, 0);
  console.log('PASS  deleting active soundboard clip stops playback and removes media file');

  await request('/api/rooms/current', 204, { method: 'DELETE', token: adminToken });
  await request(`/api/bank/${set.id}`, 204, { method: 'DELETE', token: host.token });
} finally {
  for (const s of sockets) s.close();
}
