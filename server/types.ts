export interface Word {
  id: string;
  term: string;
  meaning: string;
  termLang?: string;
  meaningLang?: string;
  image: string | null;
  audio: string | null;
}

export interface Deck {
  id: string;
  title: string;
  termLang: string;
  meaningLang: string;
  termDir: string;
  meaningDir: string;
  words: Word[];
}

export interface Content {
  uiLanguage: string;
  decks: Deck[];
}

export interface Question {
  word: Word;
  options: Word[];
}

export type RecallGrade = 'got_it' | 'review_again';

export interface Attempt {
  id: string;
  deckId: string;
  mode?: 'lesson';
  exercise?: 'recall';
  status: 'active' | 'completed' | 'superseded';
  revision: number;
  deck: Deck;
  questions: Question[];
  answers: {word: Word; optionId: string; correct: boolean}[];
  position: number;
  selected: string | null;
  createdAt: number;
  completedAt: number | null;
}

export interface User {
  id: string;
  email: string;
}

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

export function invalid(message = 'Invalid request.'): never {
  throw new ApiError(400, 'invalid_request', message);
}

export function stringField(value: unknown, name: string, max = 256): string {
  if (typeof value !== 'string' || !value.length || value.length > max) invalid(`Invalid ${name}.`);
  return value;
}

export function fields(body: Record<string, unknown>, allowed: string[]) {
  if (Object.keys(body).some(key => !allowed.includes(key))) invalid('Unexpected request field.');
}

export function languageField(value: unknown) {
  const tag = stringField(value, 'language', 64);
  if (!/^[A-Za-z]{2,8}(?:-[A-Za-z]{4})?(?:-(?:[A-Za-z]{2}|[0-9]{3}))?(?:-(?:[A-Za-z0-9]{5,8}|[0-9][A-Za-z0-9]{3}))*$/.test(tag)) invalid('Use a valid language tag.');
  try { Intl.getCanonicalLocales(tag); } catch { invalid('Use a valid language tag.'); }
  return tag;
}

export interface DeckMetadata {
  id: string;
  title: string;
  termLang: string;
  meaningLang: string;
  termDir: string;
  meaningDir: string;
  wordCount: number;
  revision: number;
  imported: boolean;
  editable: boolean;
  authored?: boolean;
}

export interface TrainingAnswer {
  grade?: RecallGrade;
  position: number;
  wordId: string;
  optionId: string | null;
  correct: boolean;
}

export interface TrainingSnapshot {
  deck: DeckMetadata;
  words: Word[];
  questions: {wordId: string; optionIds: string[]}[];
}

export interface CompactAttempt {
  id: string;
  deckId: string;
  mode?: 'lesson';
  exercise?: 'recall';
  status: Attempt['status'];
  revision: number;
  snapshotId: string;
  position: number;
  selected: string | null;
  answerCount: number;
  correct: number;
  total: number;
  lastAnswer: TrainingAnswer | null;
  createdAt: number;
  completedAt: number | null;
}
