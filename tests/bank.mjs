/** Hosted question bank end-to-end checks (Yjs CRDT + presence + activity + media + sharing). Run: node tests/bank.mjs PORT */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { io } from 'socket.io-client';
import * as Y from 'yjs';
import { QuestionBankStore } from '../dist/services/question-bank.store.js';
import { BankDocHub } from '../dist/services/bank-doc.hub.js';

const base = `http://localhost:${process.argv[2] ?? '8080'}`;
const suffix = randomUUID().slice(0, 8);
const sockets = [];
const rooms = [];
let setPath;
let owner;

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

function signup(role) {
  return request('/api/accounts', 201, { method: 'POST', body: { username: `${role}_${suffix}`, password: 'bank-test-pass-123' } });
}

function bank(account, suffixPath = '', status = 200, method = 'GET', body) {
  return request(setPath + suffixPath, status, { token: account.token, method, body });
}

function toU8(raw) {
  if (raw instanceof Uint8Array) return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  return new Uint8Array(raw);
}

function waitForEvent(socket, event, predicate = () => true, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, handler);
      reject(new Error(`Timed out waiting for ${event}`));
    }, timeoutMs);
    const handler = (payload) => {
      if (predicate(payload)) {
        clearTimeout(timer);
        socket.off(event, handler);
        resolve(payload);
      }
    };
    socket.on(event, handler);
  });
}

async function connectCollab(account, setId, tabId = randomUUID(), existingDoc = new Y.Doc()) {
  const doc = existingDoc;
  const socket = io(base + '/bank', {
    autoConnect: false, reconnection: false, forceNew: true,
    auth: { token: account.token, setId, tabId },
  });
  sockets.push(socket);

  const client = {
    socket,
    doc,
    tabId,
    epoch: undefined,
    initialActivities: [],
    latestPresence: [],
    lastError: null,
  };

  socket.on('presence', (peers) => { client.latestPresence = peers; });
  socket.on('yjs:error', (msg) => { client.lastError = msg; });

  const synced = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Yjs initial sync timed out')), 5000);
    let gotInit = false;
    let gotStep2 = false;
    let pushedLocal = Promise.resolve();
    const checkDone = () => {
      if (gotInit && gotStep2) {
        pushedLocal.then(() => { clearTimeout(timer); resolve(); }, (err) => { clearTimeout(timer); reject(err); });
      }
    };
    socket.once('activity:init', (events) => {
      client.initialActivities = events;
      gotInit = true;
      checkDone();
    });
    socket.on('yjs:sync-step1', (payload) => {
      const serverEpoch = typeof payload?.epoch === 'number' ? payload.epoch : undefined;
      if (serverEpoch !== undefined) client.epoch = serverEpoch;
      const serverSv = toU8(payload?.sv ?? payload);
      const localDiff = Y.encodeStateAsUpdate(doc, serverSv);
      if (localDiff.byteLength > 2) {
        pushedLocal = new Promise((resAck, rejAck) => {
          socket.emit('yjs:sync-step2', { epoch: client.epoch, update: localDiff }, (ack) => {
            if (ack?.ok) resAck();
            else rejAck(new Error(`Reconnect merge failed: ${ack?.error}`));
          });
        });
      }
      socket.emit('yjs:sync-step1', { epoch: client.epoch, sv: Y.encodeStateVector(doc) });
    });
    socket.once('yjs:sync-step2', (payload) => {
      if (typeof payload?.epoch === 'number') client.epoch = payload.epoch;
      Y.applyUpdate(doc, toU8(payload?.update ?? payload), 'remote');
      gotStep2 = true;
      checkDone();
    });
    socket.on('yjs:update', (rawUpdate) => {
      Y.applyUpdate(doc, toU8(rawUpdate?.update ?? rawUpdate), 'remote');
    });
    socket.once('connect_error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });

  socket.connect();
  await synced;
  return client;
}

function captureUpdate(doc, mutator) {
  let update = null;
  const onUpdate = (u, origin) => {
    if (origin === 'local') update = u;
  };
  doc.on('update', onUpdate);
  try {
    doc.transact(mutator, 'local');
  } finally {
    doc.off('update', onUpdate);
  }
  assert.ok(update, 'Expected Yjs update');
  return update;
}

function sendUpdate(socket, update) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('yjs:update ack timed out')), 5000);
    socket.emit('yjs:update', update, (ack) => {
      clearTimeout(timer);
      resolve(ack);
    });
  });
}

async function editAndSend(client, mutator) {
  const update = captureUpdate(client.doc, mutator);
  return sendUpdate(client.socket, update);
}

function addQuestion(doc, poolId, { id = randomUUID(), question = '', answer = '', type = 0, value = 10, mediaSrcName = '', secondaryMediaSrcName = '' } = {}) {
  const qMap = new Y.Map();
  const qText = new Y.Text();
  qText.insert(0, question);
  const aText = new Y.Text();
  aText.insert(0, answer);
  qMap.set('question', qText);
  qMap.set('answer', aText);
  qMap.set('type', type);
  qMap.set('value', value);
  qMap.set('mediaSrcName', mediaSrcName);
  qMap.set('secondaryMediaSrcName', secondaryMediaSrcName);
  doc.getMap('questions').set(id, qMap);
  doc.getMap('pools').get(poolId).push([id]);
  return id;
}

function removeQuestion(doc, poolId, id) {
  const arr = doc.getMap('pools').get(poolId);
  const idx = arr.toArray().indexOf(id);
  if (idx >= 0) arr.delete(idx, 1);
  doc.getMap('questions').delete(id);
}

try {
  assert.equal((await request('/api/server', 200)).multiRoom, true);
  owner = await signup('owner');
  const editor = await signup('editor');
  const viewer = await signup('viewer');

  // 1. Default creation
  const defaultSet = await request('/api/bank', 201, { token: owner.token, method: 'POST', body: {} });
  const defaultSnap = await request('/api/bank/' + defaultSet.id, 200, { token: owner.token });
  assert.equal(defaultSnap.item.name, 'Bộ câu hỏi mới');
  assert.equal(defaultSnap.settings.matchVersion, 26);
  assert.equal(defaultSnap.settings.players.length, 4);
  assert.equal(defaultSnap.questions.filter((q) => q.pool === 'vcnv').length, 5);
  assert.equal(defaultSnap.questions.filter((q) => q.pool === 'tt').length, 4);
  assert.equal('reservations' in defaultSnap, false);
  assert.equal('settingsRevision' in defaultSnap, false);
  assert.equal(defaultSnap.questions.every((q) => !('revision' in q)), true);
  assert.equal(typeof defaultSnap.mediaTicket, 'string');
  assert.ok(defaultSnap.mediaTicket.includes('.'));
  await request('/api/bank/' + defaultSet.id, 204, { token: owner.token, method: 'DELETE' });
  console.log('PASS default bank creation populates settings and VCNV/TT slots');

  // 2. Sharing & read-only access
  const set = await request('/api/bank', 201, { token: owner.token, method: 'POST', body: { name: 'Shared question set' } });
  setPath = '/api/bank/' + set.id;
  await request(setPath, 401);
  await bank(editor, '', 404);

  await bank(owner, '/members', 200, 'POST', { username: editor.username, access: 'editor' });
  await bank(owner, '/members', 200, 'POST', { username: viewer.username, access: 'viewer' });
  assert.equal((await request('/api/bank', 200, { token: editor.token })).items.find(item => item.id === set.id)?.access, 'editor');
  assert.equal((await bank(viewer)).item.access, 'viewer');
  console.log('PASS account sharing and read-only access');

  // 3. Connect owner + editor + viewer and test TT pool limits + concurrent Yjs merges in SAME question
  const ownerClient = await connectCollab(owner, set.id);
  const editorClient = await connectCollab(editor, set.id);
  const viewerClient = await connectCollab(viewer, set.id);

  // Add two CHP questions via Yjs
  let firstId;
  let secondId;
  const editorGotChp = waitForEvent(editorClient.socket, 'yjs:update');
  const addChpAck = await editAndSend(ownerClient, () => {
    firstId = addQuestion(ownerClient.doc, 'chp', { question: 'Hello', answer: 'Ans', type: 0, value: 10 });
    secondId = addQuestion(ownerClient.doc, 'chp', { question: 'Second', answer: 'Answer', type: 0, value: 10 });
  });
  assert.equal(addChpAck.ok, true);
  await editorGotChp;

  // TT supports up to 6 questions; 7th is rejected
  const ttIds = [];
  for (let i = 0; i < 2; i++) {
    const ack = await editAndSend(ownerClient, () => {
      ttIds.push(addQuestion(ownerClient.doc, 'tt', { question: `TT ${i + 5}`, answer: `Ans ${i + 5}`, type: i % 2 === 0 ? 1 : 3, value: 40 }));
    });
    assert.equal(ack.ok, true);
  }
  assert.equal((await bank(owner)).questions.filter((q) => q.pool === 'tt').length, 6);

  // Attempt 7th TT question using a scratch clone so ownerClient.doc stays valid
  const scratch7 = new Y.Doc();
  Y.applyUpdate(scratch7, Y.encodeStateAsUpdate(ownerClient.doc));
  const invalidTtUpdate = captureUpdate(scratch7, () => {
    addQuestion(scratch7, 'tt', { question: 'TT 7', answer: 'Ans 7', type: 1, value: 40 });
  });
  const ttErrEvent = waitForEvent(ownerClient.socket, 'yjs:error');
  const ttReject = await sendUpdate(ownerClient.socket, invalidTtUpdate);
  assert.equal(ttReject.ok, false);
  assert.equal(ttReject.code, 'rejected');
  assert.equal(typeof ttReject.reset?.epoch, 'number');
  assert.ok(ttReject.reset?.state);
  assert.equal(await ttErrEvent, 'Question pool is full');
  // Applying reset state keeps doc un-poisoned for subsequent valid edits
  const recoveredDoc = new Y.Doc();
  Y.applyUpdate(recoveredDoc, toU8(ttReject.reset.state), 'remote');
  assert.equal(recoveredDoc.getMap('pools').get('tt').length, 6);
  recoveredDoc.destroy();
  scratch7.destroy();

  // Remove the 2 extra TT questions
  assert.equal((await editAndSend(ownerClient, () => {
    for (const id of ttIds) removeQuestion(ownerClient.doc, 'tt', id);
  })).ok, true);
  console.log('PASS TT supports up to 6 questions and rejects 7th via Yjs validation');

  // 4. Concurrent multi-editor Yjs merges in the SAME question's text and answer
  const ownerConcurrentUpdate = captureUpdate(ownerClient.doc, () => {
    const qMap = ownerClient.doc.getMap('questions').get(firstId);
    qMap.get('question').insert(0, '[Owner] ');
    qMap.get('answer').insert(0, 'O-');
  });
  const editorConcurrentUpdate = captureUpdate(editorClient.doc, () => {
    const qMap = editorClient.doc.getMap('questions').get(firstId);
    const qText = qMap.get('question');
    qText.insert(qText.length, ' [Editor]');
    const aText = qMap.get('answer');
    aText.insert(aText.length, '-E');
  });

  const ownerReceivesEditor = waitForEvent(ownerClient.socket, 'yjs:update');
  const editorReceivesOwner = waitForEvent(editorClient.socket, 'yjs:update');
  const [ack1, ack2] = await Promise.all([
    sendUpdate(ownerClient.socket, ownerConcurrentUpdate),
    sendUpdate(editorClient.socket, editorConcurrentUpdate),
  ]);
  assert.equal(ack1.ok, true);
  assert.equal(ack2.ok, true);
  await Promise.all([ownerReceivesEditor, editorReceivesOwner]);

  const ownerQ = ownerClient.doc.getMap('questions').get(firstId).get('question').toString();
  const editorQ = editorClient.doc.getMap('questions').get(firstId).get('question').toString();
  const ownerA = ownerClient.doc.getMap('questions').get(firstId).get('answer').toString();
  const editorA = editorClient.doc.getMap('questions').get(firstId).get('answer').toString();
  assert.equal(ownerQ, '[Owner] Hello [Editor]');
  assert.equal(editorQ, ownerQ);
  assert.equal(ownerA, 'O-Ans-E');
  assert.equal(editorA, ownerA);

  // REST read triggers beforeRead -> hub.flush so SQLite immediately reflects merged CRDT state
  const persisted = await bank(viewer);
  const persistedFirst = persisted.questions.find((q) => q.id === firstId);
  assert.equal(persistedFirst?.question, '[Owner] Hello [Editor]');
  assert.equal(persistedFirst?.answer, 'O-Ans-E');
  console.log('PASS concurrent multi-editor Yjs merges in same question converge and persist to SQLite');

  // 5. Viewer write rejection
  const viewerScratch = new Y.Doc();
  Y.applyUpdate(viewerScratch, Y.encodeStateAsUpdate(viewerClient.doc));
  const viewerUpdate = captureUpdate(viewerScratch, () => {
    viewerScratch.getMap('questions').get(firstId).get('question').insert(0, 'HACK ');
  });
  const viewerErr = waitForEvent(viewerClient.socket, 'yjs:error');
  const viewerAck = await sendUpdate(viewerClient.socket, viewerUpdate);
  assert.equal(viewerAck.ok, false);
  assert.equal(viewerAck.code, 'denied');
  assert.equal(viewerAck.error, 'View-only access');
  assert.ok(viewerAck.reset?.state);
  assert.equal(await viewerErr, 'View-only access');
  viewerScratch.destroy();
  assert.equal((await bank(owner)).questions.find((q) => q.id === firstId)?.question, '[Owner] Hello [Editor]');
  console.log('PASS viewer Yjs write rejected with View-only access');

  // 6. Offline reconnect CRDT merge
  const offlineDoc = editorClient.doc;
  editorClient.socket.disconnect();
  // Wait briefly for server disconnect handling
  await new Promise((r) => setTimeout(r, 50));

  // Owner edits online while editor edits offline on the same question
  const onlineAck = await editAndSend(ownerClient, () => {
    const qText = ownerClient.doc.getMap('questions').get(secondId).get('question');
    qText.insert(0, 'Online: ');
  });
  assert.equal(onlineAck.ok, true);

  offlineDoc.transact(() => {
    const qText = offlineDoc.getMap('questions').get(secondId).get('question');
    qText.insert(qText.length, ' + Offline');
  }, 'local');

  // Reconnect editor with its offline Y.Doc; owner receives editor's offline diff
  const ownerGetsOfflineDiff = waitForEvent(ownerClient.socket, 'yjs:update');
  const reconnectedEditor = await connectCollab(editor, set.id, editorClient.tabId, offlineDoc);
  await ownerGetsOfflineDiff;

  const mergedOnline = ownerClient.doc.getMap('questions').get(secondId).get('question').toString();
  const mergedOffline = reconnectedEditor.doc.getMap('questions').get(secondId).get('question').toString();
  assert.equal(mergedOnline, 'Online: Second + Offline');
  assert.equal(mergedOffline, mergedOnline);
  assert.equal((await bank(owner)).questions.find((q) => q.id === secondId)?.question, 'Online: Second + Offline');
  console.log('PASS offline reconnect CRDT merge converges and persists');

  // 7. Presence awareness broadcast + disconnect cleanup
  const editorTabForPresence = reconnectedEditor.tabId;
  const presenceUpdatePromise = waitForEvent(
    ownerClient.socket,
    'presence',
    (peers) => peers.some((p) => p.tabId === editorTabForPresence && p.route === 'chp' && p.anchorId === firstId && p.field === 'question' && p.typing === true),
  );
  reconnectedEditor.socket.emit('presence:update', {
    route: 'chp',
    subTab: 'list',
    anchorId: firstId,
    field: 'question',
    selection: { anchor: 'AQID', head: 'BAUG' },
    typing: true,
  });
  const peersWithEditor = await presenceUpdatePromise;
  const editorPresence = peersWithEditor.find((p) => p.tabId === editorTabForPresence);
  assert.equal(editorPresence.username, editor.username);
  assert.equal(editorPresence.access, 'editor');
  assert.equal(typeof editorPresence.colorIndex, 'number');
  assert.deepEqual(editorPresence.selection, { anchor: 'AQID', head: 'BAUG' });

  // Disconnect viewer and verify cleanup from presence
  const viewerTabId = viewerClient.tabId;
  const presenceAfterViewerLeft = waitForEvent(
    ownerClient.socket,
    'presence',
    (peers) => !peers.some((p) => p.tabId === viewerTabId),
  );
  viewerClient.socket.disconnect();
  await presenceAfterViewerLeft;
  console.log('PASS presence awareness broadcast and disconnect cleanup');

  // 8. Activity feed (join, activity:push, 8s edit dedup, activity:init)
  const actEventPromise = waitForEvent(
    reconnectedEditor.socket,
    'activity:event',
    (ev) => ev.kind === 'edit' && ev.anchorId === firstId && ev.summary === 'Edited CHP #1',
  );
  ownerClient.socket.emit('activity:push', {
    kind: 'edit',
    summary: 'Edited CHP #1',
    route: 'chp',
    anchorId: firstId,
  });
  const pushedEvent = await actEventPromise;
  assert.equal(pushedEvent.username, owner.username);
  assert.equal(typeof pushedEvent.id, 'string');

  // Duplicate 'edit' for same (accountId, anchorId) within 8s must be suppressed
  let dupReceived = false;
  const dupHandler = (ev) => {
    if (ev.kind === 'edit' && ev.anchorId === firstId && ev.summary === 'Edited CHP #1 again') dupReceived = true;
  };
  reconnectedEditor.socket.on('activity:event', dupHandler);
  ownerClient.socket.emit('activity:push', {
    kind: 'edit',
    summary: 'Edited CHP #1 again',
    route: 'chp',
    anchorId: firstId,
  });
  await new Promise((r) => setTimeout(r, 120));
  reconnectedEditor.socket.off('activity:event', dupHandler);
  assert.equal(dupReceived, false, 'Duplicate edit activity within 8s should be suppressed');

  // New socket receives activity:init containing join + edit events
  const viewer2 = await connectCollab(viewer, set.id);
  assert.ok(viewer2.initialActivities.some((ev) => ev.kind === 'join' && ev.username === owner.username));
  assert.ok(viewer2.initialActivities.some((ev) => ev.kind === 'edit' && ev.summary === 'Edited CHP #1'));
  viewer2.socket.disconnect();
  console.log('PASS activity feed push, 8s edit deduplication, and activity:init');

  // 9. Media upload without lease + MIME/magic-byte check + room creation reading live CRDT state
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
  const badForm = new FormData();
  badForm.set('kind', 'misc');
  badForm.set('file', new Blob(['<html>Not an image</html>'], { type: 'image/png' }), 'logo.png');
  await bank(owner, '/media', 400, 'POST', badForm);

  const validForm = new FormData();
  validForm.set('kind', 'misc');
  validForm.set('file', new Blob([png], { type: 'image/png' }), 'logo.html');
  await bank(viewer, '/media', 403, 'POST', validForm);
  const { name } = await bank(owner, '/media', 201, 'POST', validForm);
  assert.match(name, /^[\da-f-]+\.png$/i);

  const playerPhotoForm = new FormData();
  playerPhotoForm.set('kind', 'misc');
  playerPhotoForm.set('file', new Blob([png], { type: 'image/png' }), 'contestant1.png');
  const { name: playerPhoto } = await bank(owner, '/media', 201, 'POST', playerPhotoForm);
  assert.match(playerPhoto, /^[\da-f-]+\.png$/i);

  // Reference uploaded logo, contestant photo (playerImages), and change matchVersion via Yjs
  const settingsAck = await editAndSend(ownerClient, () => {
    const s = ownerClient.doc.getMap('settings');
    s.get('miscImageSrcNames').set('logo', name);
    const pImages = s.get('playerImages');
    assert.ok(pImages instanceof Y.Array, 'settings.playerImages should be a Y.Array');
    pImages.delete(0, 1);
    pImages.insert(0, [playerPhoto]);
    s.set('matchVersion', 25);
  });
  assert.equal(settingsAck.ok, true);

  // Persisted SQLite snapshot reflects miscImageSrcNames.players
  const ownerSnapWithPhotos = await bank(owner);
  assert.deepEqual(ownerSnapWithPhotos.settings.uiConfig.miscImageSrcNames.players, [playerPhoto, '', '', '']);

  // Unreferenced media check via Yjs must reject (both brand slots and playerImages)
  const badMediaScratch = new Y.Doc();
  Y.applyUpdate(badMediaScratch, Y.encodeStateAsUpdate(ownerClient.doc));
  const badMediaUpdate = captureUpdate(badMediaScratch, () => {
    badMediaScratch.getMap('settings').get('miscImageSrcNames').set('background', 'does-not-exist.png');
  });
  const badMediaAck = await sendUpdate(ownerClient.socket, badMediaUpdate);
  assert.equal(badMediaAck.ok, false);
  badMediaScratch.destroy();

  const badPlayerScratch = new Y.Doc();
  Y.applyUpdate(badPlayerScratch, Y.encodeStateAsUpdate(ownerClient.doc));
  const badPlayerUpdate = captureUpdate(badPlayerScratch, () => {
    const arr = badPlayerScratch.getMap('settings').get('playerImages');
    arr.delete(1, 1);
    arr.insert(1, ['missing-contestant.png']);
  });
  const badPlayerAck = await sendUpdate(ownerClient.socket, badPlayerUpdate);
  assert.equal(badPlayerAck.ok, false);
  badPlayerScratch.destroy();

  // Media streaming via Bearer header AND signed ?ticket= (including HTTP 206 Range + rejection cases)
  const mediaPath = setPath + '/media/misc/' + name;
  await request(mediaPath, 401);
  assert.deepEqual(await bank(viewer, '/media/misc/' + name), png);

  const viewerSnap = await bank(viewer);
  const editorSnap = await bank(editor);
  assert.equal(typeof viewerSnap.mediaTicket, 'string');
  assert.equal(typeof editorSnap.mediaTicket, 'string');

  const viewerTicketUrl = `${mediaPath}?ticket=${encodeURIComponent(viewerSnap.mediaTicket)}`;
  assert.deepEqual(await request(viewerTicketUrl, 200), png);
  if (process.env.BANK_E2E_STORAGE !== 'sqlite') {
    const partialBearer = await request(mediaPath, 206, { token: viewer.token, headers: { Range: 'bytes=0-7' } });
    assert.deepEqual(partialBearer, png.subarray(0, 8));
    const partialTicket = await request(viewerTicketUrl, 206, { headers: { Range: 'bytes=0-7' } });
    assert.deepEqual(partialTicket, png.subarray(0, 8));
  }

  // Tampered ticket -> 401
  const lastChar = viewerSnap.mediaTicket.at(-1);
  const tamperedTicket = viewerSnap.mediaTicket.slice(0, -1) + (lastChar === 'A' ? 'B' : 'A');
  await request(`${mediaPath}?ticket=${encodeURIComponent(tamperedTicket)}`, 401);

  // Wrong-set ticket -> 401
  const otherSet = await request('/api/bank', 201, { token: owner.token, method: 'POST', body: { name: 'Other Set' } });
  const otherSnap = await request('/api/bank/' + otherSet.id, 200, { token: owner.token });
  await request(`${mediaPath}?ticket=${encodeURIComponent(otherSnap.mediaTicket)}`, 401);
  await request('/api/bank/' + otherSet.id, 204, { token: owner.token, method: 'DELETE' });

  // Editor ticket works before revocation
  const editorTicketUrl = `${mediaPath}?ticket=${encodeURIComponent(editorSnap.mediaTicket)}`;
  assert.deepEqual(await request(editorTicketUrl, 200), png);
  console.log('PASS signed media tickets stream 200/206 and reject tampered or wrong-set tickets');

  // Room creation reads live CRDT state directly via beforeRead -> hub.flush (including contestant photos)
  const room = await request('/api/rooms', 201, { token: owner.token, method: 'POST', body: { bankItemId: set.id } });
  rooms.push(room.token);
  const roomConfig = await request('/api/config', 200, { token: room.token });
  const copiedLogo = roomConfig.ui.brand.logo;
  assert.deepEqual(roomConfig.rules.ttQuestionSeconds, [20, 20, 30, 30]);
  assert.equal(roomConfig.rules.obstacleValueByRevealedCount[0], 60);
  assert.deepEqual(await request(copiedLogo, 200), png);
  assert.deepEqual(await request(`/rooms/${room.roomId}/media/misc/${encodeURIComponent(playerPhoto)}`, 200), png);

  // Subsequent bank CRDT edit does NOT mutate already-created room
  assert.equal((await editAndSend(reconnectedEditor, () => {
    const qText = reconnectedEditor.doc.getMap('questions').get(firstId).get('question');
    qText.delete(0, qText.length);
    qText.insert(0, 'Library changed again');
  })).ok, true);
  const roomRound = await request('/api/rounds/chp', 200, { token: room.token });
  assert.deepEqual(roomRound.questions.map((q) => q.question), ['[Owner] Hello [Editor]', 'Online: Second + Offline']);

  const saved = await request('/api/rooms/current/save-to-bank', 201, { token: room.token, method: 'POST', body: { name: 'Room copy' } });
  const copyPath = '/api/bank/' + saved.id;
  try {
    const copy = await request(copyPath, 200, { token: owner.token });
    assert.deepEqual(copy.questions.filter((q) => q.pool === 'chp').map((q) => q.question), ['[Owner] Hello [Editor]', 'Online: Second + Offline']);
    assert.deepEqual(copy.settings.uiConfig.miscImageSrcNames.players, [playerPhoto, '', '', '']);
    assert.deepEqual(await request(copyPath + '/media/misc/' + name, 200, { token: owner.token }), png);
    assert.deepEqual(await request(copyPath + '/media/misc/' + playerPhoto, 200, { token: owner.token }), png);
  } finally {
    await request(copyPath, 204, { token: owner.token, method: 'DELETE' });
  }
  console.log('PASS lease-free media upload, contestant photos, MIME validation, and room snapshots round-trip');

  // 10. Access revocation disconnects /bank AND immediately invalidates signed media ticket
  const revoked = once(reconnectedEditor.socket, 'access-revoked', { signal: AbortSignal.timeout(5000) });
  await bank(owner, '/members', 200, 'POST', { username: editor.username, access: null });
  await revoked;
  await bank(editor, '', 404);
  await request(editorTicketUrl, 404);
  console.log('PASS access revocation disconnects /bank editors and invalidates signed media tickets');

  // 11. Private account search, authenticated link access, downgrade, and revocation
  const recipient = await signup('recipient');
  const search = '/sharing/accounts?q=' + encodeURIComponent(recipient.username.slice(0, 12));
  assert.ok((await bank(owner, search)).includes(recipient.username));
  await bank(viewer, search, 403);
  assert.deepEqual(await bank(owner, '/sharing/accounts?q=re'), []);
  assert.deepEqual((await bank(owner, '/sharing')).link, { mode: 'restricted' });
  const link = await bank(owner, '/sharing/link', 200, 'PUT', { mode: 'link', access: 'editor' });
  assert.equal(link.mode, 'link');
  assert.equal(typeof link.token, 'string');
  assert.deepEqual((await bank(viewer, '/sharing')).link, { mode: 'link', access: 'editor' });
  await request(setPath + '/sharing/open', 401, { method: 'POST', body: { token: link.token } });
  await bank(recipient, '', 404);
  await bank(recipient, '/sharing/open', 404, 'POST', { token: 'x'.repeat(43) });
  await bank(recipient, '/sharing/open', 204, 'POST', { token: link.token });
  assert.equal((await bank(recipient)).item.access, 'editor');

  const linkedClient = await connectCollab(recipient, set.id);
  await bank(owner, '/sharing/link', 200, 'PUT', { mode: 'link', access: 'viewer' });
  assert.equal((await bank(recipient)).item.access, 'viewer');

  // Downgraded link editor can no longer send Yjs updates
  const downgradeScratch = new Y.Doc();
  Y.applyUpdate(downgradeScratch, Y.encodeStateAsUpdate(linkedClient.doc));
  const downgradeUpdate = captureUpdate(downgradeScratch, () => {
    downgradeScratch.getMap('settings').get('matchName').insert(0, 'Nope ');
  });
  const downgradeAck = await sendUpdate(linkedClient.socket, downgradeUpdate);
  assert.equal(downgradeAck.ok, false);
  assert.equal(downgradeAck.error, 'View-only access');
  downgradeScratch.destroy();

  const linkRevoked = once(linkedClient.socket, 'access-revoked', { signal: AbortSignal.timeout(5000) });
  await bank(owner, '/sharing/link', 200, 'PUT', { mode: 'restricted' });
  await linkRevoked;
  await bank(recipient, '', 404);
  await bank(recipient, '/sharing/open', 404, 'POST', { token: link.token });
  assert.equal((await bank(viewer)).item.access, 'viewer');
  assert.ok(!(await request('/api/bank', 200, { token: recipient.token })).items.some(item => item.id === set.id));
  console.log('PASS private account search, authenticated link access, downgrade, and revocation');

  // 12. Export .legion archive, import as new set, and replace existing set emitting yjs:reset
  const exportRes = await fetch(base + setPath + '/export-legion', {
    headers: { Authorization: `Bearer ${owner.token}` },
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(exportRes.status, 200);
  const archiveBytes = Buffer.from(await exportRes.arrayBuffer());
  assert.ok(archiveBytes.length > 50, 'exported .legion archive should be non-empty');

  const importForm = new FormData();
  importForm.append('file', new Blob([archiveBytes], { type: 'application/zip' }), 'roundtrip.legion');
  const importedRes = await fetch(base + '/api/bank/import-legion', {
    method: 'POST',
    headers: { Authorization: `Bearer ${owner.token}` },
    body: importForm,
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(importedRes.status, 201);
  const imported = await importedRes.json();
  const importedSnap = await request(`/api/bank/${imported.id}`, 200, { token: owner.token });
  assert.ok(importedSnap.questions.length >= 1, 'imported .legion set should preserve questions');
  assert.deepEqual(importedSnap.settings.uiConfig.miscImageSrcNames.players, [playerPhoto, '', '', '']);

  // Connect to imported set, then replace it and verify yjs:reset is emitted with fresh state
  const importedClient = await connectCollab(owner, imported.id);
  const resetPromise = waitForEvent(importedClient.socket, 'yjs:reset');
  const replaceForm = new FormData();
  replaceForm.append('file', new Blob([archiveBytes], { type: 'application/zip' }), 'replace.legion');
  replaceForm.append('replaceId', imported.id);
  const replacedRes = await fetch(base + '/api/bank/import-legion', {
    method: 'POST',
    headers: { Authorization: `Bearer ${owner.token}` },
    body: replaceForm,
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(replacedRes.status, 200);
  const resetPayload = await resetPromise;
  assert.equal(typeof resetPayload?.epoch, 'number');
  assert.ok(resetPayload.epoch > importedClient.epoch, 'yjs:reset must increment epoch');
  const staleScratch = new Y.Doc();
  Y.applyUpdate(staleScratch, Y.encodeStateAsUpdate(importedClient.doc));
  const staleUpdate = captureUpdate(staleScratch, () => {
    staleScratch.getMap('settings').get('matchName').insert(0, 'Stale ');
  });
  const staleAck = await sendUpdate(importedClient.socket, { epoch: importedClient.epoch, update: staleUpdate });
  assert.equal(staleAck.ok, false);
  assert.equal(staleAck.code, 'stale-epoch');
  assert.equal(staleAck.reset?.epoch, resetPayload.epoch);
  assert.ok(staleAck.reset?.state);
  staleScratch.destroy();

  const resetDoc = new Y.Doc();
  Y.applyUpdate(resetDoc, toU8(resetPayload.state), 'remote');
  assert.equal(resetDoc.getMap('settings').get('matchVersion'), 25);
  assert.ok(resetDoc.getMap('pools').get('chp').length >= 2);
  resetDoc.destroy();
  importedClient.socket.disconnect();

  await request(`/api/bank/${imported.id}`, 204, { token: owner.token, method: 'DELETE' });
  console.log('PASS bank .legion export, import, and replace emitting yjs:reset with epoch guard');

  // 13. KD singleplayer import preservation
  const kdImport = await request('/api/bank', 201, {
    token: owner.token,
    method: 'POST',
    body: {
      editorData: {
        uid: 'kd-single-test',
        dateModified: Date.now(),
        uiConfig: { darkMode: true, pallette: 0, miscImageSrcNames: {} },
        matchData: {
          matchName: 'KD Single Test',
          matchVersion: 24,
          matchPos: 0,
          players: [{ name: 'A', score: 0, isReady: false }, { name: 'B', score: 0, isReady: false }, { name: 'C', score: 0, isReady: false }, { name: 'D', score: 0, isReady: false }],
        },
        questionBank: {
          kd: {
            o23Questions: [[], [], []],
            o24Questions: {
              singleplayer: [
                [{ question: 'SP P1 Q1', answer: 'A1', type: 0, value: 10 }],
                [{ question: 'SP P2 Q1', answer: 'A2', type: 0, value: 10 }],
                [],
                [],
              ],
              multiplayer: [{ question: 'MP Q1', answer: 'M1', type: 0, value: 10 }],
            },
          },
          vcnv: { cnv: '', cnvMediaSrcNames: [], questions: [] },
          tt: { questions: [] },
          vd: { questions: [[], [], [], []] },
          chp: { questions: [] },
        },
      },
    },
  });
  const kdSnap = await request(`/api/bank/${kdImport.id}`, 200, { token: owner.token });
  assert.equal(kdSnap.questions.filter(q => q.pool === 'kd-single-0').length, 1);
  assert.equal(kdSnap.questions.filter(q => q.pool === 'kd-single-1').length, 1);
  assert.equal(kdSnap.questions.filter(q => q.pool === 'kd-multi').length, 1);
  await request(`/api/bank/${kdImport.id}`, 204, { token: owner.token, method: 'DELETE' });
  console.log('PASS bank import preserves KD singleplayer when empty o23Questions is present');

  // 14. Presence coalescing + activity:push throttling
  const burstObserver = await connectCollab(viewer, set.id);
  const burstCountBefore = [];
  const onBurstPresence = (peers) => burstCountBefore.push(peers);
  burstObserver.socket.on('presence', onBurstPresence);
  for (let i = 0; i < 25; i++) {
    ownerClient.socket.emit('presence:update', {
      route: 'chp',
      subTab: 'list',
      anchorId: firstId,
      field: `burst-${i}`,
      typing: true,
    });
  }
  await new Promise((r) => setTimeout(r, 150));
  burstObserver.socket.off('presence', onBurstPresence);
  assert.ok(burstCountBefore.length <= 4, `Expected coalesced presence updates, got ${burstCountBefore.length}`);
  assert.ok(
    burstCountBefore.at(-1)?.some((p) => p.field === 'burst-24'),
    'Latest coalesced presence field must arrive',
  );

  const spamEvents = [];
  const onSpamActivity = (ev) => {
    if (ev.summary?.startsWith('Spam ')) spamEvents.push(ev);
  };
  burstObserver.socket.on('activity:event', onSpamActivity);
  for (let i = 0; i < 15; i++) {
    ownerClient.socket.emit('activity:push', {
      kind: 'add',
      summary: `Spam ${i}`,
      route: 'chp',
      anchorId: `spam-${i}`,
    });
  }
  await new Promise((r) => setTimeout(r, 150));
  burstObserver.socket.off('activity:event', onSpamActivity);
  burstObserver.socket.disconnect();
  assert.ok(spamEvents.length <= 5, `Expected activity:push throttled to <= 5/s, got ${spamEvents.length}`);
  console.log('PASS presence:update burst coalescing and activity:push throttling');

  // 15. Orphan bank media pruning, immediate hydration persist, and flushAll
  const pruneDir = mkdtempSync(join(tmpdir(), 'legendary-bank-prune-'));
  let pruneStore;
  try {
    let fakeNow = 1_000_000;
    pruneStore = new QuestionBankStore(pruneDir, 50, 10 * 1024 * 1024, 'file', () => fakeNow);
    const pruneHub = new BankDocHub(pruneStore);
    const pruneAccountId = 'prune-owner';
    const createdSet = pruneStore.create(pruneAccountId, 'Prune Set');
    assert.equal(pruneStore.loadYjsState(createdSet.id), null, 'Fresh SQL set starts with NULL yjs_state');
    const usageBefore = pruneStore.usage(pruneAccountId);

    const oldImg = pruneStore.uploadMedia(createdSet.id, pruneAccountId, 'misc', 'image/png', png);
    const playerImg = pruneStore.uploadMedia(createdSet.id, pruneAccountId, 'misc', 'image/png', png);
    assert.equal(pruneStore.usage(pruneAccountId), usageBefore + png.length * 2);

    const liveDoc = pruneHub.getOrLoad(createdSet.id);
    const persistedHydratedState = pruneStore.loadYjsState(createdSet.id);
    assert.ok(persistedHydratedState && persistedHydratedState.byteLength > 0, 'Hydrated NULL yjs_state must persist immediately');
    const clientDoc = new Y.Doc();
    Y.applyUpdate(clientDoc, Y.encodeStateAsUpdate(liveDoc));
    // Simulate reload without any client edit: state vector must stay identical (no random clientID churn)
    const reloadDoc = new Y.Doc();
    Y.applyUpdate(reloadDoc, persistedHydratedState);
    assert.deepEqual(Y.encodeStateVector(reloadDoc), Y.encodeStateVector(liveDoc));
    reloadDoc.destroy();

    // flushAll persists continuous edits immediately
    const flushUpdate = captureUpdate(clientDoc, () => {
      clientDoc.getMap('settings').get('matchName').insert(0, 'Flushed ');
    });
    assert.equal(pruneHub.applyClientUpdate(createdSet.id, pruneAccountId, flushUpdate).ok, true);
    pruneHub.flushAll();
    assert.ok(pruneStore.loadMaterialized(createdSet.id).settings.matchName.startsWith('Flushed '));

    // Reference oldImg as logo and playerImg as playerImages[0]
    const refUpdate = captureUpdate(clientDoc, () => {
      const s = clientDoc.getMap('settings');
      s.get('miscImageSrcNames').set('logo', oldImg);
      const arr = s.get('playerImages');
      arr.delete(0, 1);
      arr.insert(0, [playerImg]);
    });
    assert.equal(pruneHub.applyClientUpdate(createdSet.id, pruneAccountId, refUpdate).ok, true);
    pruneHub.flush(createdSet.id);

    // Replace logo with newImg within the 60s grace window -> oldImg must NOT be pruned yet
    fakeNow += 10_000;
    const newImg = pruneStore.uploadMedia(createdSet.id, pruneAccountId, 'misc', 'image/png', png);
    const replaceUpdate = captureUpdate(clientDoc, () => {
      clientDoc.getMap('settings').get('miscImageSrcNames').set('logo', newImg);
    });
    assert.equal(pruneHub.applyClientUpdate(createdSet.id, pruneAccountId, replaceUpdate).ok, true);
    pruneHub.flush(createdSet.id);
    assert.ok(pruneStore.media(createdSet.id, pruneAccountId, 'misc', oldImg), 'oldImg still within grace window');
    assert.equal(readdirSync(join(pruneDir, 'media')).length, 3);

    // Advance past 60s grace window and release when last editor leaves -> oldImg pruned from SQLite + disk
    fakeNow += 61_000;
    pruneHub.releaseIfUnused(createdSet.id, 0);
    assert.throws(() => pruneStore.media(createdSet.id, pruneAccountId, 'misc', oldImg));
    assert.ok(pruneStore.media(createdSet.id, pruneAccountId, 'misc', newImg));
    assert.ok(pruneStore.media(createdSet.id, pruneAccountId, 'misc', playerImg));
    assert.equal(readdirSync(join(pruneDir, 'media')).length, 2);

    // Upload an unreferenced orphan and verify explicit pruneUnreferencedMedia(setId, 0) reclaims quota immediately
    const usageWithTwo = pruneStore.usage(pruneAccountId);
    const orphanImg = pruneStore.uploadMedia(createdSet.id, pruneAccountId, 'tt', 'image/png', png);
    assert.equal(pruneStore.usage(pruneAccountId), usageWithTwo + png.length);
    const prunedCount = pruneStore.pruneUnreferencedMedia(createdSet.id, 0);
    assert.equal(prunedCount, 1);
    assert.equal(pruneStore.usage(pruneAccountId), usageWithTwo);
    assert.throws(() => pruneStore.media(createdSet.id, pruneAccountId, 'tt', orphanImg));
    assert.equal(readdirSync(join(pruneDir, 'media')).length, 2);

    clientDoc.destroy();
    console.log('PASS orphan bank media pruning respects grace window, cleans disk files, and reclaims quota');
  } finally {
    pruneStore?.close();
    if (existsSync(pruneDir)) rmSync(pruneDir, { recursive: true, force: true });
  }
} finally {
  for (const socket of sockets) socket.disconnect();
  for (const token of rooms) await request('/api/rooms/current', 204, { token, method: 'DELETE' });
  if (setPath) {
    await fetch(base + setPath, { method: 'DELETE', headers: { Authorization: `Bearer ${owner.token}` }, signal: AbortSignal.timeout(5000) });
  }
}
