import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {createApplication} from '../server/app';
import type {CompactAttempt, Content} from '../server/types';

const origin = 'http://127.0.0.1:4173';
const timeZone = 'America/New_York';
const firstDay = Date.parse('2026-03-08T05:30:00Z');
const nextDay = Date.parse('2026-03-09T04:00:00Z');
const words = ['apple', 'bread', 'coffee', 'door', 'egg'].map((meaning, index) => ({
  id: meaning, term: `λέξη ${index}`, meaning, termLang: 'el', meaningLang: 'en', image: null, audio: null
}));
const deck: Content['decks'][number] = {
  id: 'demo', title: 'Review demo', termLang: 'el', meaningLang: 'en',
  termDir: 'ltr', meaningDir: 'ltr', words
};

type Prompt = {id: string; wordId: string; stage: string; word: {id: string; term: string; meaning: string; termLang: string; meaningLang: string}};
type Today = {
  deckRevision: number;
  queue: {wordId: string; reason: string}[];
  details: Record<string, {recallDays: number; lastDifficulty: {outcome: string; at: number} | null; lastRecall: number | null; nextDue: number | null}>;
  prompt: Prompt | null;
};

async function fixture(t: {after: (cleanup: () => Promise<void>) => void}) {
  const directory = await mkdtemp(join(tmpdir(), 'meletio-today-'));
  const databasePath = join(directory, 'app.sqlite');
  let now = firstDay;
  const app = createApplication({databasePath, content: {uiLanguage: 'en', decks: [deck]}, origin, now: () => now, registration: 'open'});
  t.after(async () => {
    await app.close();
    await rm(directory, {recursive: true, force: true});
  });
  await new Promise<void>((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen(0, '127.0.0.1', resolve);
  });
  const address = app.server.address();
  assert(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  async function request<T>(path: string, cookie = '', body?: unknown, expected = 200) {
    const response = await fetch(base + path, {method: body === undefined ? 'GET' : 'POST',
      headers: {Cookie: cookie, ...(body === undefined ? {} : {Origin: origin, 'Content-Type': 'application/json'})},
      ...(body === undefined ? {} : {body: JSON.stringify(body)})});
    const text = await response.text();
    assert.equal(response.status, expected, `${path}: ${text}`);
    return {body: JSON.parse(text) as T, response};
  }
  async function authenticate(email: string, action: 'register' | 'login' = 'register') {
    const result = await request<{user: {id: string}}>(`/api/auth/${action}`, '', {email, password: 'synthetic review password'}, action === 'register' ? 201 : 200);
    return {id: result.body.user.id, cookie: result.response.headers.get('set-cookie')!.split(';')[0]};
  }
  function seed(owner: string, wordId: string, due: number) {
    const database = new DatabaseSync(databasePath);
    try {
      const word = words.find(entry => entry.id === wordId)!;
      const fingerprint = createHash('sha256').update(JSON.stringify([word.term, word.meaning, word.termLang, word.meaningLang])).digest('hex');
      database.prepare('INSERT INTO word_reviews (owner_id,deck_id,word_id,fingerprint,step,due_at,answered_at) VALUES (?,?,?,?,?,?,?)')
        .run(owner, deck.id, wordId, fingerprint, 1, due, firstDay - 86_400_000);
    } finally { database.close(); }
  }
  async function today(cookie: string, zone = timeZone) {
    return (await request<Today>(`/api/today?deckId=${deck.id}&timeZone=${zone}`, cookie)).body;
  }
  async function act(cookie: string, action: string, occurrenceId?: string) {
    return (await request<Today>('/api/today', cookie, {deckId: deck.id, timeZone, action, occurrenceId})).body;
  }
  async function ordinary(cookie: string, mode: 'lesson' | 'practice' = 'lesson') {
    return (await request<{attempt: CompactAttempt}>('/api/training?format=compact', cookie,
      {deckId: deck.id, mode, requestId: randomUUID()}, 201)).body.attempt;
  }
  async function choice(cookie: string, attempt: CompactAttempt, correct: boolean, target?: string) {
    const {body} = await request<{snapshot: {questions: {wordId: string; optionIds: string[]}[]}}>(`/api/training/${attempt.id}/snapshot?format=compact`, cookie);
    const index = target ? body.snapshot.questions.findIndex(question => question.wordId === target) : 0;
    assert.ok(index >= 0);
    const root = `/api/training/${attempt.id}`;
    for (let position = 0; position <= index; position++) {
      const question = body.snapshot.questions[position];
      const optionId = correct || position < index ? question.wordId : question.optionIds.find(id => id !== question.wordId)!;
      const payload = {position, revision: attempt.revision, optionId, requestId: randomUUID()};
      const path = `${root}/answer?format=compact`;
      const accepted = await request<{attempt: CompactAttempt}>(path, cookie, payload);
      assert.deepEqual((await request<{attempt: CompactAttempt}>(path, cookie, payload)).body, accepted.body);
      if (position === index) return {wordId: question.wordId, attempt: accepted.body.attempt};
      const next = await request<{attempt: CompactAttempt}>(`${root}/advance?format=compact`, cookie,
        {position, revision: accepted.body.attempt.revision, requestId: randomUUID()});
      attempt = next.body.attempt;
    }
    throw new Error('Target question was unavailable');
  }
  return {request, authenticate, seed, today, act, ordinary, choice, setNow: (value: number) => { now = value; }};
}

test('daily recall persists declaration across sessions, keeps accounts separate and recovers at local midnight across DST', async t => {
  const {request, authenticate, seed, today, act, ordinary, choice, setNow} = await fixture(t);
  const learner = await authenticate('daily@example.test');
  const other = await authenticate('other@example.test');
  const {cookie} = learner;
  seed(learner.id, 'apple', firstDay);
  seed(learner.id, 'bread', firstDay + 4 * 86_400_000);
  seed(other.id, 'apple', firstDay + 86_400_000);

  await request('/api/today?deckId=demo&timeZone=UTC', '', undefined, 401);
  await request('/api/today?deckId=demo&timeZone=Invalid%2FZone', cookie, undefined, 400);
  const initial = await today(cookie);
  assert.deepEqual(initial.queue, [{wordId: 'apple', reason: 'due'}]);
  assert.equal(initial.details.apple.recallDays, 0);
  assert.equal(initial.details.apple.nextDue, firstDay);
  assert.equal(initial.details.bread.nextDue, firstDay + 4 * 86_400_000);
  assert.deepEqual((await today(other.cookie)).queue, []);

  const lesson = await ordinary(cookie);
  const first = (await act(cookie, 'start')).prompt;
  assert.ok(first);
  assert.equal(first.wordId, 'apple');
  assert.equal(first.stage, 'question');
  await request('/api/today', other.cookie, {deckId: deck.id, timeZone, action: 'declare', occurrenceId: first.id}, 404);
  await request('/api/today', cookie, {deckId: deck.id, timeZone, action: 'confirm', occurrenceId: first.id}, 409);
  const assisted = await act(cookie, 'reveal', first.id);
  assert.equal(assisted.prompt?.stage, 'assisted');
  assert.deepEqual(assisted.queue, [{wordId: 'apple', reason: 'assisted'}]);
  assert.equal(assisted.details.apple.recallDays, 0);
  assert.deepEqual((await today(cookie)).prompt, assisted.prompt);
  const secondSession = await authenticate('daily@example.test', 'login');
  const retry = (await act(secondSession.cookie, 'next', first.id)).prompt;
  assert.ok(retry);
  assert.equal(retry.wordId, 'apple');
  assert.notEqual(retry.id, first.id);

  const declared = await act(cookie, 'declare', retry.id);
  assert.equal(declared.prompt?.stage, 'declared');
  assert.deepEqual((await today(secondSession.cookie)).prompt, declared.prompt);
  assert.equal(declared.details.apple.recallDays, 0);
  assert.equal(declared.queue[0]?.reason, 'assisted');
  const otherTab = await request<{attempt: CompactAttempt}>('/api/training?deckId=demo&format=compact', secondSession.cookie);
  assert.equal(otherTab.body.attempt.id, lesson.id);

  const recovered = await Promise.all([act(cookie, 'confirm', retry.id), act(secondSession.cookie, 'confirm', retry.id)]);
  for (const result of recovered) {
    assert.deepEqual(result.queue, []);
    assert.equal(result.details.apple.recallDays, 1);
    assert.equal(result.details.apple.lastRecall, firstDay);
    assert.equal(result.details.apple.nextDue, nextDay);
  }
  assert.equal((await today(other.cookie)).details.apple.recallDays, 0);
  await choice(cookie, lesson, false, 'apple');
  const sameDay = (await act(cookie, 'start')).prompt;
  assert.ok(sameDay);
  assert.notEqual(sameDay.id, retry.id);
  await act(cookie, 'declare', sameDay.id);
  const sameDayRecovery = await act(cookie, 'confirm', sameDay.id);
  assert.deepEqual(sameDayRecovery.queue, []);
  assert.equal(sameDayRecovery.details.apple.recallDays, 1);
  assert.equal(sameDayRecovery.details.apple.nextDue, nextDay);

  setNow(nextDay - 1);
  assert.deepEqual((await today(cookie)).queue, []);
  setNow(nextDay);
  assert.deepEqual((await today(cookie)).queue, [{wordId: 'apple', reason: 'due'}]);
  const tomorrow = (await act(cookie, 'start')).prompt;
  assert.ok(tomorrow);
  assert.notEqual(tomorrow.id, retry.id);
  await act(cookie, 'declare', tomorrow.id);
  const advanced = await act(cookie, 'confirm', tomorrow.id);
  assert.deepEqual(advanced.queue, []);
  assert.equal(advanced.details.apple.recallDays, 2);
  assert.equal(advanced.details.apple.nextDue, nextDay + 3 * 86_400_000);
});

test('a missed word waits behind two other due words and voluntary recognition does not clear it', async t => {
  const {authenticate, seed, today, act, ordinary, choice, setNow} = await fixture(t);
  const learner = await authenticate('rotation@example.test');
  const {cookie} = learner;
  const firstAnswer = await choice(cookie, await ordinary(cookie), false);
  const missed = firstAnswer.wordId;
  const otherWords = words.filter(word => word.id !== missed).slice(0, 2);
  for (const [index, word] of otherWords.entries()) seed(learner.id, word.id, firstDay - 5 + index);
  const initial = await today(cookie);
  assert.deepEqual(initial.queue, [{wordId: missed, reason: 'missed'}, ...otherWords.map(word => ({wordId: word.id, reason: 'due'}))]);
  const prompt = (await act(cookie, 'start')).prompt;
  assert.ok(prompt);
  assert.equal(prompt.wordId, missed);
  await act(cookie, 'declare', prompt.id);
  setNow(nextDay);
  assert.deepEqual((await today(cookie)).prompt, {...prompt, stage: 'declared'});
  const mistake = await act(cookie, 'miss', prompt.id);
  assert.equal(mistake.details[missed].recallDays, 0);
  assert.equal(mistake.queue[0].reason, 'missed');
  let next = mistake.prompt;
  for (const word of otherWords) {
    assert.ok(next);
    assert.equal(next.wordId, word.id);
    await act(cookie, 'declare', next.id);
    const success = await act(cookie, 'confirm', next.id);
    next = success.prompt;
  }
  assert.ok(next);
  assert.equal(next.wordId, missed);
  assert.notEqual(next.id, prompt.id);
  const recognition = await choice(cookie, await ordinary(cookie, 'practice'), true, missed);
  assert.equal(recognition.wordId, missed);
  const afterRecognition = await today(cookie);
  assert.deepEqual(afterRecognition.queue, [{wordId: missed, reason: 'missed'}]);
  assert.equal(afterRecognition.details[missed].recallDays, 0);
  assert.deepEqual(afterRecognition.prompt, next);
});


test('a revised word rejects confirmation of a stale prompt and supplies current prompt contents', async t => {
  const {request, authenticate, seed, today, act, ordinary, choice} = await fixture(t);
  const {id, cookie} = await authenticate('revision@example.test');
  seed(id, 'apple', firstDay);
  const previous = (await act(cookie, 'start')).prompt;
  assert.ok(previous);
  await act(cookie, 'declare', previous.id);

  const {body} = await request<{deck: {revision: number}}>('/api/decks/demo', cookie);
  const revised = {term: 'μήλο', meaning: 'an apple', revision: body.deck.revision, requestId: randomUUID()};
  const saved = await request<{revision: number}>('/api/decks/demo/words/apple/edit', cookie, revised);
  const current = await today(cookie);
  assert.equal(current.deckRevision, saved.body.revision);
  assert.notEqual(current.deckRevision, body.deck.revision);
  assert.equal(current.prompt, null);
  assert.deepEqual(current.queue, []);
  assert.deepEqual(current.details.apple, {recallDays: 0, lastDifficulty: null, lastRecall: null, nextDue: null});
  await request('/api/today', cookie, {deckId: deck.id, timeZone, action: 'confirm', occurrenceId: previous.id}, 409);

  await choice(cookie, await ordinary(cookie), false, 'apple');
  const next = (await act(cookie, 'start')).prompt;
  assert.ok(next);
  assert.notEqual(next.id, previous.id);
  assert.equal(next.wordId, 'apple');
  assert.equal(next.word.term, revised.term);
  assert.equal(next.word.meaning, revised.meaning);
  assert.equal(next.word.termLang, 'el');
  assert.equal(next.word.meaningLang, 'en');
});
