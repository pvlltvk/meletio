import {createHash} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import {invalid, stringField, type Deck, type Word} from './types';

interface Review {word_id: string; fingerprint: string; step: number; due_at: number}
const intervals = [1, 3, 7, 14, 30];
const lessonSize = 10;

export function fingerprint(deck: Pick<Deck, 'termLang' | 'meaningLang'>, word: Word) {
  return createHash('sha256').update(JSON.stringify([word.term, word.meaning, word.termLang || deck.termLang, word.meaningLang || deck.meaningLang])).digest('hex');
}

export function practiceCalendar(zone: unknown) {
  const timeZone = stringField(zone, 'time zone', 128);
  try {
    return new Intl.DateTimeFormat('en-CA', {timeZone, year: 'numeric', month: '2-digit', day: '2-digit'});
  } catch {
    return invalid('Invalid time zone.');
  }
}

// Find the next local date boundary, including shortened or lengthened DST days.
function nextLocalDay(now: number, calendar: Intl.DateTimeFormat) {
  const day = calendar.format(now);
  let low = now;
  let high = now + 48 * 3600000;
  while (low + 1 < high) {
    const middle = Math.floor((high + low) / 2);
    if (calendar.format(middle) === day) low = middle;
    else high = middle;
  }
  return high;
}

type Outcome = 'recognized' | 'self_graded' | 'missed' | 'assisted' | 'recalled';

export class Reviews {
  constructor(private db: DatabaseSync) {}

  private words(userId: string, deck: Deck, eligible: Word[], now: number) {
    const stored = this.db.prepare('SELECT word_id, fingerprint, step, due_at FROM word_reviews WHERE owner_id = ? AND deck_id = ?').all(userId, deck.id) as unknown as Review[];
    const reviews = new Map(stored.map(review => [review.word_id, review]));
    const due: {word: Word; at: number}[] = [];
    const unseen: Word[] = [];
    let nextDue: number | null = null;
    for (const word of eligible) {
      const review = reviews.get(word.id);
      if (!review || review.fingerprint !== fingerprint(deck, word)) unseen.push(word);
      else if (review.due_at <= now) due.push({word, at: review.due_at});
      else nextDue = nextDue === null ? review.due_at : Math.min(nextDue, review.due_at);
    }
    due.sort((a, b) => a.at - b.at);
    return {due, unseen, nextDue};
  }

  summary(userId: string, deck: Deck, eligible: Word[], now: number) {
    const {due, unseen, nextDue} = this.words(userId, deck, eligible, now);
    return {due: due.length, new: unseen.length, nextDue, lessonSize, asOf: now};
  }

  select(userId: string, deck: Deck, eligible: Word[], now: number) {
    const {due, unseen} = this.words(userId, deck, eligible, now);
    const dueCount = Math.min(due.length, Math.max(lessonSize / 2, lessonSize - unseen.length));
    const newCount = Math.min(unseen.length, lessonSize - dueCount);
    return new Set([...due.slice(0, dueCount).map(entry => entry.word), ...unseen.slice(0, newCount)].map(word => word.id));
  }

  record(userId: string, deck: Deck, word: Word, outcome: Outcome, submission: string, now: number,
    calendar: Intl.DateTimeFormat, schedule: 'none' | 'lesson' | 'recovery') {
    const content = fingerprint(deck, word);
    this.db.prepare(`INSERT INTO review_evidence (owner_id,deck_id,word_id,fingerprint,submission,outcome,practice_day,answered_at)
      VALUES (?,?,?,?,?,?,?,?)`).run(userId, deck.id, word.id, content, submission, outcome, calendar.format(now), now);
    if (schedule === 'none') return;
    const previous = this.db.prepare('SELECT fingerprint, step FROM word_reviews WHERE owner_id = ? AND deck_id = ? AND word_id = ?').get(userId, deck.id, word.id) as {fingerprint: string; step: number} | undefined;
    const previousStep = previous?.fingerprint === content ? previous.step : 0;
    const correct = outcome !== 'missed' && outcome !== 'assisted';
    const step = schedule === 'recovery' ? 1 : correct ? Math.min(previousStep + 1, intervals.length) : 0;
    const due = schedule === 'recovery' ? nextLocalDay(now, calendar) : now + (step ? intervals[step - 1] * 86400000 : 600000);
    this.db.prepare(`INSERT INTO word_reviews (owner_id, deck_id, word_id, fingerprint, step, due_at, answered_at) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(owner_id,deck_id,word_id) DO UPDATE SET fingerprint=excluded.fingerprint, step=excluded.step, due_at=excluded.due_at, answered_at=excluded.answered_at`)
      .run(userId, deck.id, word.id, content, step, due, now);
  }
}
