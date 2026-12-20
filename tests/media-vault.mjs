/**
 * Encrypted eager media preload vault + time-gated fMP4 chunk key release test.
 * Run: node tests/media-vault.mjs <port>
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createDecipheriv } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { io as clientIo } from 'socket.io-client';

const port = process.argv[2] ?? '8080';
const base = `http://localhost:${port}`;

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

function hasFfmpeg() {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function makeTestMp4Bytes() {
  const dir = mkdtempSync(join(tmpdir(), 'vault-video-'));
  try {
    const out = join(dir, 'sample.mp4');
    execFileSync(
      'ffmpeg',
      [
        '-y',
        '-f',
        'lavfi',
        '-i',
        'testsrc=duration=6:size=320x180:rate=25',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:duration=6',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        out,
      ],
      { stdio: 'ignore' },
    );
    return readFileSync(out);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function decryptGcm(buf, keyB64, ivB64) {
  const key = Buffer.from(keyB64, 'base64');
  const iv = Buffer.from(ivB64, 'base64');
  const ciphertext = buf.subarray(0, buf.length - 16);
  const tag = buf.subarray(buf.length - 16);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

async function api(path, { method = 'GET', token, body, form } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(base + path, {
    method,
    headers,
    body: form ?? (body !== undefined ? JSON.stringify(body) : undefined),
  });
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text), headers: res.headers };
  } catch {
    return { status: res.status, body: text, headers: res.headers };
  }
}

function connectSocket(token) {
  return new Promise((resolve, reject) => {
    const s = clientIo(base, { auth: { token }, transports: ['websocket'], reconnection: false });
    s.once('connect', () => resolve(s));
    s.once('connect_error', reject);
  });
}

function waitForEvent(socket, event, predicate = () => true, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, handler);
      reject(new Error(`Timed out waiting for socket event "${event}"`));
    }, timeoutMs);
    const handler = (payload) => {
      if (!predicate(payload)) return;
      clearTimeout(timer);
      socket.off(event, handler);
      resolve(payload);
    };
    socket.on(event, handler);
  });
}

async function run() {
  const user = `vault_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const signup = await api('/api/accounts', {
    method: 'POST',
    body: { username: user, password: 'vault-password-123' },
  });
  assert.equal(signup.status, 201, `signup failed: ${JSON.stringify(signup)}`);

  const created = await api('/api/rooms', { method: 'POST', token: signup.body.token });
  assert.equal(created.status, 201);
  const room = created.body;
  assert.ok(room.mediaTicket, 'admin room creation should issue staff mediaTicket');

  const p1Join = await api('/api/rooms/join', {
    method: 'POST',
    body: { code: room.code, secret: room.secrets.players[0] },
  });
  assert.equal(p1Join.status, 200);
  const p1Token = p1Join.body.token;
  assert.equal(p1Join.body.mediaTicket, undefined, 'player should never receive staff mediaTicket');

  // Upload a TT image and (when ffmpeg is installed) a 6s TT video
  const imgForm = new FormData();
  imgForm.append('file', new Blob([PNG], { type: 'image/png' }), 'tt-secret-img.png');
  const upImg = await api('/api/media/tt', { method: 'POST', token: room.token, form: imgForm });
  assert.equal(upImg.status, 200);

  const ffmpegPresent = hasFfmpeg();
  let upVid = null;
  if (ffmpegPresent) {
    const mp4 = makeTestMp4Bytes();
    const vidForm = new FormData();
    vidForm.append('file', new Blob([mp4], { type: 'video/mp4' }), 'tt-secret-vid.mp4');
    upVid = await api('/api/media/tt', { method: 'POST', token: room.token, form: vidForm });
    assert.equal(upVid.status, 200);
  }

  // Write TT round referencing both assets
  const ttRes = await api('/api/rounds/tt', { method: 'GET', token: room.token });
  assert.equal(ttRes.status, 200);
  const ttRound = ttRes.body;
  ttRound.activeQuestionIndex = -1;
  ttRound.questions = [
    {
      id: 1,
      type: 'image',
      question: 'Secret image question',
      answer: 'A1',
      questionImage: upImg.body.fileName,
    },
    ...(upVid
      ? [
          {
            id: 2,
            type: 'video',
            question: 'Secret video question',
            answer: 'A2',
            videoFile: upVid.body.fileName,
          },
        ]
      : []),
  ];
  const putTt = await api('/api/rounds/tt', { method: 'PUT', token: room.token, body: ttRound });
  assert.equal(putTt.status, 200);

  // Poll preload manifest until packaging finishes
  let manifest;
  for (let i = 0; i < 60; i++) {
    const res = await api('/api/match/preload-manifest', { token: p1Token });
    assert.equal(res.status, 200);
    manifest = res.body;
    if (!manifest.packaging && manifest.assets.length >= (upVid ? 2 : 1)) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.equal(manifest.packaging, false, 'manifest should finish packaging');
  assert.equal(manifest.assets.length, upVid ? 2 : 1, 'manifest should contain all TT assets');

  // Verify zero-spoiler manifest: no original filenames or round hints leaked
  const manifestJson = JSON.stringify(manifest);
  assert.ok(!manifestJson.includes('tt-secret-img'), 'manifest must not leak image filename');
  assert.ok(!manifestJson.includes('tt-secret-vid'), 'manifest must not leak video filename');

  const wholeAsset = manifest.assets.find((a) => a.mode === 'whole');
  assert.ok(wholeAsset, 'image asset should be packaged in whole mode');

  // Unrevealed raw image denied to player (403), allowed to staff with ?ticket= (200)
  const rawImgPlayer = await fetch(base + upImg.body.url, {
    headers: { authorization: `Bearer ${p1Token}` },
  });
  assert.equal(rawImgPlayer.status, 403, 'unrevealed round image must return 403 to player');
  const rawImgTicket = await fetch(
    `${base}${upImg.body.url}?ticket=${encodeURIComponent(room.mediaTicket)}`,
  );
  assert.equal(rawImgTicket.status, 200, 'staff mediaTicket must serve round image');

  // Download encrypted image bundle and verify it is NOT plaintext PNG
  const encImgRes = await fetch(`${base}/api/match/preload/${wholeAsset.assetId}`, {
    headers: { authorization: `Bearer ${p1Token}` },
  });
  assert.equal(encImgRes.status, 200);
  const encImgBuf = Buffer.from(await encImgRes.arrayBuffer());
  assert.ok(!encImgBuf.equals(PNG), 'encrypted bundle must differ from plaintext PNG');

  // Connect Admin and Player sockets
  const adminSock = await connectSocket(room.token);
  const p1Sock = await connectSocket(p1Token);

  // Before reveal: live-state.mediaKeys must be empty
  const liveBefore = await api('/api/match/live-state', { token: p1Token });
  assert.equal(liveBefore.status, 200);
  assert.deepEqual(liveBefore.body.mediaKeys, [], 'no keys should be released before reveal');

  // Player reports preload completion -> Admin receives media-preload-summary
  const summaryPromise = waitForEvent(
    adminSock,
    'media-preload-summary',
    (s) => s.players?.[0]?.ready === true,
  );
  p1Sock.emit('media-preload-status', {
    manifestVersion: manifest.version,
    loadedAssets: manifest.assets.length,
    totalAssets: manifest.assets.length,
    loadedBytes: manifest.totalBytes,
    totalBytes: manifest.totalBytes,
    ready: true,
    failedAssets: 0,
  });
  const summary = await summaryPromise;
  assert.equal(summary.players[0].ready, true);
  assert.equal(summary.players[0].loadedAssets, manifest.assets.length);
  console.log('PASS  encrypted manifest, 403 spoiler gate, and admin preload summary');

  // Reveal TT question 1 (image) -> key arrives and decrypts byte-for-byte to original PNG
  const imgKeyPromise = waitForEvent(
    p1Sock,
    'media-keys',
    (grants) => grants.some((g) => g.fileName === upImg.body.fileName && g.mode === 'whole'),
  );
  adminSock.emit('broadcast-tt-question', 1);
  const imgGrants = await imgKeyPromise;
  const imgGrant = imgGrants.find((g) => g.fileName === upImg.body.fileName);
  const decryptedPng = decryptGcm(encImgBuf, imgGrant.keyB64, wholeAsset.ivB64);
  assert.ok(decryptedPng.equals(PNG), 'decrypted image must match original PNG byte-for-byte');
  console.log('PASS  image key released on reveal and decrypts byte-for-byte');

  if (ffmpegPresent && upVid) {
    const fmp4Asset = manifest.assets.find((a) => a.mode === 'fmp4');
    assert.ok(fmp4Asset, 'video asset should be packaged in fmp4 mode');
    assert.ok(fmp4Asset.chunks.length >= 3, `expected >= 3 chunks for 6s video, got ${fmp4Asset.chunks.length}`);
    assert.ok(fmp4Asset.mime.startsWith('video/mp4; codecs='), `unexpected mime: ${fmp4Asset.mime}`);

    // Byte-range fetch of encrypted init segment works (206)
    const rangeRes = await fetch(`${base}/api/match/preload/${fmp4Asset.assetId}`, {
      headers: {
        authorization: `Bearer ${p1Token}`,
        range: `bytes=${fmp4Asset.init.offset}-${fmp4Asset.init.offset + fmp4Asset.init.length - 1}`,
      },
    });
    assert.equal(rangeRes.status, 206, 'encrypted preload bundle must support 206 Range');
    const encInitBuf = Buffer.from(await rangeRes.arrayBuffer());
    assert.equal(encInitBuf.length, fmp4Asset.init.length);

    // Download full encrypted video bundle
    const encVidBuf = Buffer.from(
      await (
        await fetch(`${base}/api/match/preload/${fmp4Asset.assetId}`, {
          headers: { authorization: `Bearer ${p1Token}` },
        })
      ).arrayBuffer(),
    );

    // Reveal TT question 2 (video) while paused at 0s -> init key ONLY, ZERO chunk keys!
    const vidInitPromise = waitForEvent(
      p1Sock,
      'media-keys',
      (grants) => grants.some((g) => g.fileName === upVid.body.fileName && g.mode === 'fmp4'),
    );
    adminSock.emit('broadcast-tt-question', 2);
    const vidInitGrants = await vidInitPromise;
    const vidGrant = vidInitGrants.find((g) => g.fileName === upVid.body.fileName);
    assert.ok(vidGrant.initKeyB64, 'init key must be released on video reveal');
    assert.equal(
      vidGrant.chunkKeys?.length ?? 0,
      0,
      'zero chunk keys may be released before Play is pressed',
    );

    // Even AFTER reveal, raw video route must stay 403 to player!
    const rawVidPlayer = await fetch(base + upVid.body.url, {
      headers: { authorization: `Bearer ${p1Token}` },
    });
    assert.equal(rawVidPlayer.status, 403, 'raw chunked video URL must ALWAYS be 403 to player');

    // Decrypt init segment and verify ftyp box magic
    const plainInit = decryptGcm(encInitBuf, vidGrant.initKeyB64, fmp4Asset.init.ivB64);
    assert.equal(plainInit.subarray(4, 8).toString('ascii'), 'ftyp', 'decrypted init must start with ftyp');

    // Press Play -> chunk 0 key unlocks immediately, while last chunk (t >= 4s) is withheld!
    const playKeysPromise = waitForEvent(
      p1Sock,
      'media-keys',
      (grants) =>
        grants.some(
          (g) =>
            g.fileName === upVid.body.fileName &&
            g.chunkKeys?.some((ck) => ck.index === 0),
        ),
    );
    adminSock.emit('video-control', { target: 'tt', action: 'play' });
    const playGrants = await playKeysPromise;
    const playGrant = playGrants.find((g) => g.fileName === upVid.body.fileName);
    const chunk0Key = playGrant.chunkKeys.find((ck) => ck.index === 0);
    assert.ok(chunk0Key, 'chunk 0 key must release immediately on Play');
    const lastIdx = fmp4Asset.chunks.length - 1;
    assert.ok(
      !playGrant.chunkKeys.some((ck) => ck.index === lastIdx),
      'final chunk key must NOT be released at t=0 (blocks lookahead)',
    );

    // Decrypt chunk 0 and verify moof box magic
    const c0 = fmp4Asset.chunks[0];
    const plainC0 = decryptGcm(
      encVidBuf.subarray(c0.offset, c0.offset + c0.length),
      chunk0Key.keyB64,
      c0.ivB64,
    );
    assert.equal(plainC0.subarray(4, 8).toString('ascii'), 'moof', 'decrypted chunk 0 must start with moof');

    // Pause, then Admin seeks to 4.5s -> final chunk unlocks on demand!
    adminSock.emit('video-control', { target: 'tt', action: 'pause' });
    const seekKeyPromise = waitForEvent(
      p1Sock,
      'media-keys',
      (grants) =>
        grants.some(
          (g) =>
            g.fileName === upVid.body.fileName &&
            g.chunkKeys?.some((ck) => ck.index === lastIdx),
        ),
    );
    adminSock.emit('video-control', { target: 'tt', action: 'seek', value: 4.5 });
    await seekKeyPromise;
    console.log('PASS  fMP4 time-gated chunk release, raw 403 block, and seek unlock');
  } else {
    console.log('SKIP  ffmpeg not installed: skipped fMP4 video assertions');
  }

  adminSock.close();
  p1Sock.close();
  await api('/api/rooms/current', { method: 'DELETE', token: room.token });
  console.log('media-vault: ALL PASS');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
