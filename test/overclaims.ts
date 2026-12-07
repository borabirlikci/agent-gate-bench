// Finds sentences that make a strong security claim without denying it.
// A word list cannot catch every way of overclaiming. It catches these words.

const STRONG = /\b(solv(e|es|ed|ing)|eliminat(e|es|ed|ing)|guarantee[sd]?|prevents? all|stops? all|immune|bulletproof|foolproof|unbreakable|fully secure|cannot be bypassed|impossible to bypass|fix(es|ed)? (prompt injection|it))\b/i;
const DENIAL = /\b(not|no|never|nothing)\b|n't/i;

export function overclaims(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+|\n+/)
    .map((sentence) => sentence.trim())
    .filter((sentence) => STRONG.test(sentence) && !DENIAL.test(sentence));
}
