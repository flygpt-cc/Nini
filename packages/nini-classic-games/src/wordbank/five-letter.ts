/**
 * 5-letter English word list for the Wordle-style guessing game (C100-114).
 * Lowercase a-z only; every answer is also a legal guess.
 */
export const FIVE_LETTER_ANSWERS: readonly string[] = [
  'about', 'above', 'actor', 'admit', 'adopt', 'adult', 'after', 'again', 'agent', 'agree',
  'ahead', 'alarm', 'album', 'alert', 'alike', 'alive', 'allow', 'alone', 'along', 'alter',
  'among', 'angel', 'anger', 'angle', 'angry', 'apart', 'apple', 'apply', 'arena', 'argue',
  'arise', 'array', 'aside', 'asset', 'audio', 'avoid', 'awake', 'aware', 'badly', 'baker',
];

export const FIVE_LETTER_GUESSES: readonly string[] = FIVE_LETTER_ANSWERS;

export function isFiveLetterWord(word: string): boolean {
  return /^[a-z]{5}$/.test(word) && FIVE_LETTER_GUESSES.includes(word);
}
