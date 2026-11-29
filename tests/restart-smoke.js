const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {randomUUID} = require('node:crypto');
const {mkdtemp, mkdir, rm} = require('node:fs/promises');
const {makePackage, png, wav} = require('../dist/tests/helpers/anki-package.js');
const {createServer} = require('node:net');
const {tmpdir} = require('node:os');
const {join, resolve} = require('node:path');
const {once} = require('node:events');

async function main() {
  const directory = await mkdtemp(join(tmpdir(), 'meletio-restart-'));
  const reserve = createServer();
  await new Promise(resolve => reserve.listen(0, '127.0.0.1', resolve));
  const port = reserve.address().port;
  await new Promise(resolve => reserve.close(resolve));
  const origin = `http://127.0.0.1:${port}`;
  let child;
  let cookie;
  async function start(registration = 'closed') {
    child = spawn(process.execPath, [resolve('dist/server/index.js')], {
      env: {...process.env, HOST: '127.0.0.1', PORT: String(port), APP_ORIGIN: origin,
        DATABASE_PATH: join(directory, 'app.sqlite'), SECURE_COOKIES: 'false', REGISTRATION: registration},
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Server did not become ready')), 10000);
      child.once('error', error => { clearTimeout(timeout); reject(error); });
      child.once('exit', () => { clearTimeout(timeout); reject(new Error('Server exited before becoming ready')); });
      child.stdout.on('data', data => {
        if (String(data).includes('Meletio:')) { clearTimeout(timeout); resolve(); }
      });
    });
  }
  async function stop() {
    if (!child || child.exitCode !== null) return;
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    const timeout = setTimeout(() => child.kill('SIGKILL'), 5000);
    try { await exited; } finally { clearTimeout(timeout); child = undefined; }
  }
  async function request(path, body) {
    const response = await fetch(origin + path, {method: body === undefined ? 'GET' : 'POST',
      headers: {Origin: origin, 'Content-Type': 'application/json', ...(cookie ? {Cookie: cookie} : {})},
      body: body === undefined ? undefined : JSON.stringify(body)});
    const result = await response.json();
    assert(response.ok, `HTTP ${response.status}: ${result.error?.code || 'request failed'}`);
    const session = response.headers.get('set-cookie');
    if (session) cookie = session.split(';')[0];
    return result;
  }
  try {
    await start('open');
    const index = await fetch(origin);
    assert.equal(index.status, 200);
    assert.match(await index.text(), /data-server="true"/);
    await request('/api/auth/register', {email: 'restart@example.com', password: 'a process restart password'});
    const {attempt} = await request('/api/training', {deckId: 'everyday-el', requestId: randomUUID()});
    const body = {position: 0, revision: attempt.revision, optionId: attempt.questions[0].word.id, requestId: randomUUID()};
    const {attempt: answered} = await request(`/api/training/${attempt.id}/answer`, body);
    const previousCookie = cookie;
    assert.deepEqual(await request('/api/account/password', {
      currentPassword: 'a process restart password', newPassword: 'a replaced process password'
    }), {changed: true});
    assert.equal(cookie, previousCookie);
    await stop();
    await start();
    assert.deepEqual(await request('/api/auth/config'), {registrationOpen: false});
    await request('/api/auth/me');
    const oldLogin = await fetch(origin + '/api/auth/login', {method: 'POST',
      headers: {Origin: origin, 'Content-Type': 'application/json'},
      body: JSON.stringify({email: 'restart@example.com', password: 'a process restart password'})});
    assert.equal(oldLogin.status, 401);
    await request('/api/auth/login', {email: 'restart@example.com', password: 'a replaced process password'});
    const resumed = await request('/api/training?deckId=everyday-el');
    assert.deepEqual(resumed.attempt, answered);
    const replay = await request(`/api/training/${attempt.id}/answer`, body);
    assert.deepEqual(replay.attempt, answered);
    const advanced = await request(`/api/training/${attempt.id}/advance`, {
      position: 0, revision: answered.revision, requestId: randomUUID(),
    });
    assert.equal(advanced.attempt.position, 1);
    assert.equal(advanced.attempt.answers.length, 1);
    console.log('PASS: spawned server restart preserves SQLite session, question order, feedback and mutation receipts');
    console.log('PASS: changed password and retained session survive restart with registration closed');
    const sourceDirectory = join(directory, 'source-package');
    await mkdir(sourceDirectory);
    const archive = await makePackage(sourceDirectory, {
      notes: Array.from({length: 4}, (_, index) => ({guid: `restart-guid-${index}`,
        fields: [`word ${index}`, `meaning ${index}<img src="book.png">`, '[sound:voice.wav]']})),
      media: {'book.png': png, 'voice.wav': wav()},
    });
    const uploadResponse = await fetch(origin + '/api/imports/uploads', {method: 'POST',
      headers: {Origin: origin, Cookie: cookie, 'Content-Type': 'application/octet-stream',
        'X-Import-Request-Id': randomUUID(), 'X-Import-Filename': 'restart.apkg'}, body: archive.bytes});
    assert(uploadResponse.ok, 'Import upload failed during process smoke');
    const staged = await uploadResponse.json();
    const preview = await request(`/api/imports/${staged.uploadId}/preview`, {
      sourceDeckId: '1', noteTypeId: '100', includeChildren: false, title: 'Restart private vocabulary',
      mapping: {term: 'Term', meaning: 'Meaning', image: 'Meaning', audio: 'Audio'},
      termLang: 'el', meaningLang: 'en', termDir: 'ltr', meaningDir: 'ltr',
    });
    const commitBody = {previewId: preview.previewId, requestId: randomUUID(), acceptSkipped: false};
    const committed = await request(`/api/imports/${staged.uploadId}/commit`, commitBody);
    const importedDeck = (await request(`/api/decks/${committed.deckId}`)).deck;
    const importedAttempt = (await request('/api/training?format=compact', {deckId: committed.deckId, requestId: randomUUID()})).attempt;
    const importedSnapshot = (await request(`/api/training/${importedAttempt.id}/snapshot`)).snapshot;
    await stop();
    await start();
    assert.deepEqual((await request(`/api/decks/${committed.deckId}`)).deck, importedDeck);
    assert.deepEqual((await request(`/api/training/${importedAttempt.id}/snapshot`)).snapshot, importedSnapshot);
    const committedReplay = await request(`/api/imports/${staged.uploadId}/commit`, commitBody);
    assert.deepEqual(committedReplay, committed);
    for (const [mediaPath, expected] of [[importedDeck.words[0].image, png], [importedDeck.words[0].audio, wav()]]) {
      const response = await fetch(origin + mediaPath, {headers: {Cookie: cookie}});
      assert.equal(response.status, 200);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), expected);
    }
    console.log('PASS: private imported deck, media, training snapshot and commit receipt survive a real process restart');

    const lesson = (await request('/api/training?format=compact', {deckId: 'everyday-el', mode: 'lesson', requestId: randomUUID()})).attempt;
    assert.equal(lesson.mode, 'lesson');
    const lessonSnapshot = (await request(`/api/training/${lesson.id}/snapshot`)).snapshot;
    const lessonAnswer = {position: 0, revision: 0, optionId: lessonSnapshot.questions[0].wordId, requestId: randomUUID()};
    const savedLesson = (await request(`/api/training/${lesson.id}/answer?format=compact`, lessonAnswer)).attempt;
    const reviewBefore = (await request('/api/training?deckId=everyday-el&format=compact')).review;
    assert.equal(reviewBefore.new, 9);
    assert.equal(reviewBefore.due, 0);
    assert(reviewBefore.nextDue > reviewBefore.asOf);
    await stop();
    await start();
    const restoredLesson = await request('/api/training?deckId=everyday-el&format=compact');
    assert.deepEqual(restoredLesson.attempt, savedLesson);
    assert.deepEqual((await request(`/api/training/${lesson.id}/snapshot`)).snapshot, lessonSnapshot);
    assert.deepEqual((await request(`/api/training/${lesson.id}/answer?format=compact`, lessonAnswer)).attempt, savedLesson);
    const reviewAfter = (await request('/api/training?deckId=everyday-el&format=compact')).review;
    for (const field of ['new', 'due', 'nextDue', 'lessonSize']) assert.equal(reviewAfter[field], reviewBefore[field]);
    console.log('PASS: lesson snapshot, saved feedback, review dates and answer replay survive a real process restart');

    const access = await request('/api/account/tokens', {name: 'Restart authoring', currentPassword: 'a replaced process password'});
    async function author(path, body) {
      const response = await fetch(origin + path, {method: body === undefined ? 'GET' : 'POST',
        headers: {Authorization: `Bearer ${access.token}`, ...(body === undefined ? {} : {'Content-Type': 'application/json'})},
        body: body === undefined ? undefined : JSON.stringify(body)});
      const result = await response.json();
      assert(response.ok, `Authoring HTTP ${response.status}: ${result.error?.code || 'request failed'}`);
      return result;
    }
    const nativeBody = {requestId: randomUUID(), title: 'Authored restart vocabulary',
      termLang: 'el', meaningLang: 'en', termDir: 'ltr', meaningDir: 'ltr'};
    const native = await author('/api/authoring/decks', nativeBody);
    const mediaRequestId = randomUUID();
    async function uploadPicture() {
      const response = await fetch(origin + '/api/authoring/media', {method: 'POST',
        headers: {Authorization: `Bearer ${access.token}`, 'Content-Type': 'application/octet-stream',
          'X-Request-Id': mediaRequestId, 'X-Media-Filename': 'picture.png'}, body: png});
      assert.equal(response.status, 201);
      return response.json();
    }
    const nativeMedia = await uploadPicture();
    const nativeBatch = {requestId: randomUUID(), revision: native.deck.revision,
      words: Array.from({length: 4}, (_, index) => ({term: `native ${index}`, meaning: `meaning ${index}`, imageMediaId: nativeMedia.id}))};
    const nativeWords = await author(`/api/authoring/decks/${native.deck.id}/words`, nativeBatch);
    const nativeDeck = await author(`/api/authoring/decks/${native.deck.id}`);
    await stop();
    await start();
    assert.deepEqual(await author(`/api/authoring/decks/${native.deck.id}`), nativeDeck);
    assert.deepEqual(await author('/api/authoring/decks', nativeBody), native);
    assert.deepEqual(await uploadPicture(), nativeMedia);
    assert.deepEqual(await author(`/api/authoring/decks/${native.deck.id}/words`, nativeBatch), nativeWords);
    assert.equal((await author(`/api/authoring/decks/${native.deck.id}`)).deck.words.length, 4);
    const nativeBytes = await fetch(origin + `/api/authoring/media/${nativeMedia.id}`, {headers: {Authorization: `Bearer ${access.token}`}});
    assert.equal(nativeBytes.status, 200);
    assert.deepEqual(Buffer.from(await nativeBytes.arrayBuffer()), png);
    await request(`/api/account/tokens/${access.id}/revoke`, {});
    await stop();
    await start();
    const revoked = await fetch(origin + '/api/authoring/decks', {headers: {Authorization: `Bearer ${access.token}`}});
    assert.equal(revoked.status, 401);
    console.log('PASS: native vocabulary, private media, authoring tokens, revocation and all write receipts survive real process restarts');

    const {attempt: recall} = await request('/api/training?format=compact',
      {deckId: native.deck.id, mode: 'lesson', exercise: 'recall', requestId: randomUUID()});
    assert.equal(recall.exercise, 'recall');
    await stop();
    await start();
    assert.deepEqual((await request(`/api/training/${recall.id}?format=compact`)).attempt, recall);
    const recallAnswer = `/api/training/${recall.id}/answer?format=compact`;
    const competingGrades = ['got_it', 'review_again'].map(grade => ({position: 0, revision: 0, grade, requestId: randomUUID()}));
    const replies = await Promise.all(competingGrades.map(body => fetch(origin + recallAnswer, {method: 'POST',
      headers: {Origin: origin, 'Content-Type': 'application/json', Cookie: cookie}, body: JSON.stringify(body)})));
    assert.deepEqual(replies.map(reply => reply.status).sort(), [200, 409]);
    const winner = replies.findIndex(reply => reply.ok);
    const loser = 1 - winner;
    assert.equal((await replies[loser].json()).error.code, 'stale_session');
    const {attempt: graded} = await replies[winner].json();
    const recallBody = competingGrades[winner];
    const review = await request(`/api/training?deckId=${native.deck.id}&format=compact`);
    assert.equal(review.recallReview.new, 3);
    const delay = recallBody.grade === 'got_it' ? 86_400_000 : 600_000;
    assert.ok(review.recallReview.nextDue <= review.recallReview.asOf + delay && review.recallReview.nextDue > review.recallReview.asOf + delay - 10_000);
    await stop();
    await start();
    assert.deepEqual((await request(`/api/training/${recall.id}?format=compact`)).attempt, graded);
    assert.deepEqual(await request(`/api/training/${recall.id}/answer?format=compact`, recallBody), {attempt: graded});
    const history = await request(`/api/training/${recall.id}/answers?format=compact`);
    assert.equal(history.answers.length, 1);
    assert.equal(history.answers[0].grade, recallBody.grade);
    console.log('PASS: recall format, first grade and saved feedback survive real process restarts');


  } finally { await stop(); await rm(directory, {recursive: true, force: true}); }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
