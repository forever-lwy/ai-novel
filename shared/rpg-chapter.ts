import { renderRule, runtimeRules } from './prompt-runtime.js';

/** RPG chapter targets count visible prose characters, without whitespace. */
export function normalizeChapterWords(value?: number): number {
  const requested = typeof value === 'number' && Number.isFinite(value) && value !== 0 ? Math.trunc(value) : 2000;
  return Math.min(20000, Math.max(100, requested));
}

export function countProseWords(text: string): number {
  // Import previews can contain a whole unchaptered novel; avoid a character array.
  const whitespace = /\s/u;
  let words = 0;
  for (const character of text) if (!whitespace.test(character)) words++;
  return words;
}

export function chapterBudgetReached(text: string, targetWords: number): boolean {
  return countProseWords(text) >= normalizeChapterWords(targetWords);
}

export function chapterBudgetInstruction(text: string, targetWords: number, template = runtimeRules.budget.content): string {
  const target = normalizeChapterWords(targetWords), written = countProseWords(text), remaining = Math.max(0, target - written);
  const closing = written >= target * 0.85;
  return renderRule(template, { targetWords: target, writtenWords: written, remainingWords: remaining }, { closing, ongoing: !closing });
}
