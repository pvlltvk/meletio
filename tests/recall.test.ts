import assert from 'node:assert/strict';
import {test} from 'node:test';
import {openDatabase} from '../server/database';
import {Training} from '../server/training';
import type {CompactAttempt, Content} from '../server/types';

function fixture() {
  const db = openDatabase(':memory:');
  for (const id of ['one', 'two']) db.prepare('INSERT INTO users VALUES (?,?,?,?)').run(id, id + '@example.test', 'hash', 0);
  const words = Array.from({length: 4}, (_, index) => ({id: 'word-' + index, term: 'λέξη ' + index, meaning: 'term ' + index, image: null, audio: null}));
  const deck = {id: 'single', title: 'Single word', termLang: 'el', meaningLang: 'en', termDir: 'ltr', meaningDir: 'ltr', words: words.slice(0, 1)};
  const content: Content = {uiLanguage: 'en', decks: [deck, {...deck, id: 'empty', words: []}, {...deck, id: 'many', words}]};
  const now = 1_800_000_000_000;
  return {db, content, training: new Training(db, content, () => now), now};
}

function start(training: Training, deckId = 'single', requestId = 'start') {
  return training.mutate('one', 'start', undefined, {deckId, mode: 'lesson', exercise: 'recall', requestId}, true).attempt as CompactAttempt;
}

test('recall eligibility includes one word and respects the compact format boundary', () => {
  const {db, training} = fixture();
  try {
    assert.equal(training.current('one', 'single', true).recallReview?.new, 1);
    assert.equal(training.current('one', 'single', true).review.new, 0);
    const legacySummary = training.current('one', 'single');
    assert.throws(() => start(training, 'empty'), {code: 'lesson_unavailable'});
    const attempt = start(training);
    assert.equal(attempt.exercise, 'recall');
    assert.equal(attempt.mode, 'lesson');
    assert.deepEqual(training.snapshot('one', attempt.id, true).questions, [{wordId: 'word-0', optionIds: []}]);
    assert.deepEqual(training.current('one', 'single', true).attempt, attempt);
    assert.deepEqual(training.current('one', 'single'), {...legacySummary, activeExercise: 'recall'});
    assert.throws(() => training.owned('two', attempt.id, true), {code: 'not_found'});
    assert.throws(() => training.owned('one', attempt.id), {code: 'compact_required'});
    assert.throws(() => training.snapshot('one', attempt.id, false), {code: 'compact_required'});
    assert.throws(() => training.history('one', attempt.id, undefined, false), {code: 'compact_required'});
    assert.throws(() => training.mutate('one', 'start', undefined, {deckId: 'single', mode: 'lesson', exercise: 'recall', requestId: 'start'}), {code: 'compact_required'});
    assert.throws(() => training.mutate('one', 'start', undefined, {deckId: 'single', mode: 'lesson', exercise: 'recall', requestId: 'fresh-legacy-start'}), {code: 'compact_required'});
    assert.deepEqual(training.current('one', 'single', true).attempt, attempt);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM training_attempts').get()?.count, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM training_snapshots').get()?.count, 1);
  } finally { db.close(); }
});

test('self-grade persists once, resumes before advance and keeps recall retries unscheduled', () => {
  const {db, training, now} = fixture();
  try {
    const attempt = start(training);
    const body = {position: 0, revision: 0, grade: 'review_again', requestId: 'grade'};
    assert.throws(() => training.mutate('one', 'answer', attempt.id, {...body, optionId: 'word-0'}, true), {code: 'invalid_request'});
    const accepted = training.mutate('one', 'answer', attempt.id, body, true).attempt as CompactAttempt;
    assert.deepEqual(training.mutate('one', 'answer', attempt.id, body, true).attempt, accepted);
    assert.throws(() => training.mutate('one', 'answer', attempt.id, {...body, grade: 'got_it', requestId: 'stale'}, true), {code: 'stale_session'});
    assert.throws(() => training.mutate('one', 'answer', attempt.id, {...body, grade: 'got_it'}, true), {code: 'request_conflict'});
    assert.deepEqual(training.history('one', attempt.id, undefined, true).answers,
      [{position: 0, wordId: 'word-0', optionId: null, correct: false, grade: 'review_again'}]);
    assert.equal(accepted.selected, null);
    assert.equal(accepted.lastAnswer?.optionId, null);
    assert.equal(accepted.lastAnswer?.grade, 'review_again');
    assert.equal(accepted.correct, 0);
    assert.deepEqual(training.current('one', 'single', true).attempt, accepted);
    assert.equal(training.current('one', 'single', true).recallReview?.nextDue, now + 600_000);
    training.mutate('one', 'advance', attempt.id, {position: 0, revision: 1, requestId: 'advance'}, true);
    assert.equal(training.results('one', 'single')[0].exercise, 'recall');
    const retry = training.mutate('one', 'retry', attempt.id, {requestId: 'retry'}, true).attempt as CompactAttempt;
    assert.equal(retry.exercise, 'recall');
    assert.equal(retry.mode, undefined);
    const correct = training.mutate('one', 'answer', retry.id, {...body, grade: 'got_it', requestId: 'correct'}, true).attempt as CompactAttempt;
    assert.equal(correct.correct, 1);
    assert.equal(training.current('one', 'single', true).recallReview?.nextDue, now + 600_000);
    assert.equal(training.current('two', 'single', true).recallReview?.new, 1);
  } finally { db.close(); }
});

test('recall success updates the review schedule shared with multiple choice', () => {
  const {db, training, now} = fixture();
  try {
    const attempt = start(training, 'many');
    training.mutate('one', 'answer', attempt.id, {position: 0, revision: 0, grade: 'got_it', requestId: 'grade'}, true);
    const result = training.current('one', 'many', true);
    assert.equal(result.recallReview?.new, 3);
    assert.equal(result.review.new, 3);
    assert.equal(result.review.nextDue, now + 86_400_000);
    const choice = training.mutate('one', 'start', undefined, {deckId: 'many', mode: 'lesson', requestId: 'choice'}, false).attempt;
    assert.equal(choice.exercise, undefined);
    assert.throws(() => training.mutate('one', 'answer', choice.id, {position: 0, revision: 0, grade: 'got_it', requestId: 'wrong-format'}, true), {code: 'invalid_request'});
    const choiceWord = training.snapshot('one', choice.id).questions[0].wordId;
    training.mutate('one', 'answer', choice.id, {position: 0, revision: 0, optionId: choiceWord, requestId: 'right-format'}, true);
    assert.equal(training.current('one', 'many', true).recallReview?.new, 2);
  } finally { db.close(); }
});

test('a stale recall snapshot can save feedback without scheduling a changed or deleted word', () => {
  for (const deleted of [false, true]) {
    const {db, content, training} = fixture();
    try {
      const attempt = start(training);
      const deck = content.decks[0];
      if (deleted) deck.words = [];
      else deck.words = [{...deck.words[0], term: 'updated term'}];
      const result = training.mutate('one', 'answer', attempt.id, {position: 0, revision: 0, grade: 'got_it', requestId: 'grade'}, true).attempt as CompactAttempt;
      assert.equal(result.lastAnswer?.grade, 'got_it');
      assert.equal(training.snapshot('one', attempt.id, true).words[0].term, 'λέξη 0');
      assert.equal(training.current('one', 'single', true).recallReview?.nextDue, null);
    } finally { db.close(); }
  }
});
