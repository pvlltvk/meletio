import {createHash, randomUUID} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import {ContentRepository, deckMetadata} from './content';
import {transaction} from './database';
import {fingerprint, practiceCalendar, Reviews} from './reviews';
import {ApiError, fields, invalid, stringField, type Deck, type Word} from './types';

type Difficulty = 'missed' | 'assisted';
type Stage = 'question' | 'declared' | 'assisted';
interface Prompt {id: string; wordId: string; stage: Stage}
interface StoredPrompt extends Prompt {fingerprint: string; finished: string | null}
interface Entry {wordId: string; reason: Difficulty | 'due'}
interface Detail {recallDays: number; lastDifficulty: {outcome: Difficulty; at: number} | null; lastRecall: number | null; nextDue: number | null}
interface Evidence {word_id: string; fingerprint: string; days: number; recalled_at: number | null; difficulty_at: number | null; outcome: Difficulty | null; unresolved: number}

function publicPrompt(prompt: Prompt, deck: Deck, word: Word) {
  return {id: prompt.id, wordId: word.id, stage: prompt.stage,
    word: {id: word.id, term: word.term, meaning: word.meaning, audio: word.audio,
      termLang: word.termLang || deck.termLang, meaningLang: word.meaningLang || deck.meaningLang,
      termDir: deck.termDir, meaningDir: deck.meaningDir}};
}

export class DailyPractice {
  private reviews: Reviews;

  constructor(private db: DatabaseSync, private content: ContentRepository, private now: () => number) {
    this.reviews = new Reviews(db);
  }

  private view(userId: string, deck: Deck, now: number) {
    const versions = new Map(deck.words.map(word => [word.id, fingerprint(deck, word)]));
    const details: Record<string, Detail> = Object.create(null);
    const difficulties: Entry[] = [];
    const due: Entry[] = [];
    for (const word of deck.words) details[word.id] = {recallDays: 0, lastDifficulty: null, lastRecall: null, nextDue: null};
    const evidence = this.db.prepare(`WITH summary AS (
      SELECT word_id, fingerprint, COUNT(DISTINCT CASE WHEN outcome = 'recalled' THEN practice_day END) AS days,
        MAX(CASE WHEN outcome = 'recalled' THEN rowid END) AS recall,
        MAX(CASE WHEN outcome IN ('missed','assisted') THEN rowid END) AS difficulty
      FROM review_evidence WHERE owner_id = ? AND deck_id = ? GROUP BY word_id, fingerprint
    )
    SELECT s.word_id, s.fingerprint, s.days, r.answered_at AS recalled_at, d.answered_at AS difficulty_at,
      d.outcome, s.difficulty > COALESCE(s.recall, 0) AS unresolved FROM summary s
    LEFT JOIN review_evidence r ON r.rowid = s.recall LEFT JOIN review_evidence d ON d.rowid = s.difficulty
    ORDER BY s.difficulty DESC`).all(userId, deck.id) as unknown as Evidence[];
    for (const row of evidence) {
      if (versions.get(row.word_id) !== row.fingerprint) continue;
      const detail = details[row.word_id];
      detail.recallDays = row.days;
      detail.lastRecall = row.recalled_at;
      if (row.outcome && row.difficulty_at !== null) {
        detail.lastDifficulty = {outcome: row.outcome, at: row.difficulty_at};
        if (row.unresolved) difficulties.push({wordId: row.word_id, reason: row.outcome});
      }
    }
    const unresolved = new Set(difficulties.map(row => row.wordId));
    const schedules = this.db.prepare('SELECT word_id, fingerprint, due_at FROM word_reviews WHERE owner_id = ? AND deck_id = ? ORDER BY due_at, word_id')
      .all(userId, deck.id) as unknown as {word_id: string; fingerprint: string; due_at: number}[];
    for (const row of schedules) {
      if (versions.get(row.word_id) !== row.fingerprint) continue;
      details[row.word_id].nextDue = row.due_at;
      if (row.due_at <= now && !unresolved.has(row.word_id)) due.push({wordId: row.word_id, reason: 'due'});
    }
    const queue = [...difficulties, ...due];
    const active = this.db.prepare('SELECT id, word_id AS wordId, stage, fingerprint FROM daily_prompts WHERE owner_id = ? AND deck_id = ? AND finished IS NULL')
      .get(userId, deck.id) as StoredPrompt | undefined;
    const prompt = active && versions.get(active.wordId) === active.fingerprint && queue.some(entry => entry.wordId === active.wordId)
      ? publicPrompt(active, deck, deck.words.find(word => word.id === active.wordId)!) : null;
    return {queue, details, prompt, deckRevision: deckMetadata(deck).revision};
  }

  current(userId: string, deckId: string, zone: unknown) {
    practiceCalendar(zone);
    return this.view(userId, this.content.deck(userId, deckId), this.now());
  }

  private start(userId: string, deck: Deck, now: number, calendar: Intl.DateTimeFormat) {
    const view = this.view(userId, deck, now);
    if (view.prompt) return view;
    this.db.prepare("UPDATE daily_prompts SET finished = 'obsolete' WHERE owner_id = ? AND deck_id = ? AND finished IS NULL").run(userId, deck.id);
    if (!view.queue.length) return view;
    const day = calendar.format(now);
    const seen = this.db.prepare('SELECT word_id, MAX(rowid) AS last FROM daily_prompts WHERE owner_id = ? AND deck_id = ? AND practice_day = ? GROUP BY word_id')
      .all(userId, deck.id, day) as unknown as {word_id: string; last: number}[];
    const order = new Map(seen.map(row => [row.word_id, row.last]));
    const next = view.queue.reduce((best, entry) => (order.get(entry.wordId) || 0) < (order.get(best.wordId) || 0) ? entry : best);
    const word = deck.words.find(word => word.id === next.wordId)!;
    const prompt: Prompt = {id: randomUUID(), wordId: word.id, stage: 'question'};
    this.db.prepare('INSERT INTO daily_prompts (id,owner_id,deck_id,word_id,fingerprint,practice_day,stage) VALUES (?,?,?,?,?,?,?)')
      .run(prompt.id, userId, deck.id, word.id, fingerprint(deck, word), day, prompt.stage);
    return {...view, prompt: publicPrompt(prompt, deck, word)};
  }

  private apply(userId: string, deck: Deck, now: number, calendar: Intl.DateTimeFormat, action: string, id: string) {
    const row = this.db.prepare('SELECT id, word_id AS wordId, stage, finished, fingerprint FROM daily_prompts WHERE owner_id = ? AND deck_id = ? AND id = ?')
      .get(userId, deck.id, id) as StoredPrompt | undefined;
    if (!row) throw new ApiError(404, 'not_found', 'Daily practice question not found.');
    const view = this.view(userId, deck, now);
    const alreadyApplied = row.finished === action || (row.stage === 'declared' && action === 'declare') || (row.stage === 'assisted' && action === 'reveal');
    if (alreadyApplied && row.finished !== 'obsolete') return view;
    if (view.prompt?.id !== id) throw new ApiError(409, 'stale_session', 'Daily practice changed. Reload to resume.');
    const word = deck.words.find(word => word.id === row.wordId)!;
    if (row.stage === 'question' && (action === 'declare' || action === 'reveal')) {
      const stage = action === 'declare' ? 'declared' : 'assisted';
      this.db.prepare('UPDATE daily_prompts SET stage = ? WHERE id = ?').run(stage, id);
      if (stage === 'assisted') this.reviews.record(userId, deck, word, 'assisted', id, now, calendar, 'lesson');
      return this.view(userId, deck, now);
    }
    if (row.stage === 'declared' && (action === 'confirm' || action === 'miss')) {
      const recovery = view.queue.some(entry => entry.wordId === word.id && entry.reason !== 'due');
      this.reviews.record(userId, deck, word, action === 'confirm' ? 'recalled' : 'missed', id, now, calendar, action === 'confirm' && recovery ? 'recovery' : 'lesson');
    } else if (row.stage !== 'assisted' || action !== 'next') {
      throw new ApiError(409, 'stale_session', 'Daily practice changed. Reload to resume.');
    }
    this.db.prepare('UPDATE daily_prompts SET finished = ?, practice_day = ? WHERE id = ?').run(action, calendar.format(now), id);
    return this.start(userId, deck, now, calendar);
  }

  mutate(userId: string, body: Record<string, unknown>) {
    fields(body, ['action', 'deckId', 'timeZone', 'occurrenceId', 'requestId']);
    const deckId = stringField(body.deckId, 'learning set');
    const calendar = practiceCalendar(body.timeZone);
    const action = stringField(body.action, 'daily practice action');
    if (!['start','declare','reveal','confirm','miss','next'].includes(action)) invalid('Invalid daily practice action.');
    const id = action === 'start' ? null : stringField(body.occurrenceId, 'daily practice question');
    if (action === 'start' && body.occurrenceId !== undefined) invalid('Unexpected daily practice question.');
    const requestId = body.requestId === undefined ? null : stringField(body.requestId, 'request ID', 128);
    const digest = createHash('sha256').update(JSON.stringify(['today', deckId, action, id, body.timeZone])).digest('hex');
    return transaction(this.db, () => {
      const deck = this.content.deck(userId, deckId);
      const now = this.now();
      if (requestId) {
        const receipt = this.db.prepare('SELECT fingerprint FROM mutation_receipts WHERE user_id = ? AND request_id = ?').get(userId, requestId);
        if (receipt) {
          if (receipt.fingerprint !== digest) throw new ApiError(409, 'request_conflict', 'Request ID was already used for another action.');
          return this.view(userId, deck, now);
        }
      }
      const result = id === null ? this.start(userId, deck, now, calendar) : this.apply(userId, deck, now, calendar, action, id);
      if (requestId) this.db.prepare('INSERT INTO mutation_receipts VALUES (?,?,?,?,?)').run(userId, requestId, digest, '{}', now);
      return result;
    });
  }
}
