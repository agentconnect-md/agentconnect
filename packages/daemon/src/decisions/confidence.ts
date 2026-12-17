// One confidence formula for every provider, computed from the returned distribution (decisions.md §7.3).
// Six decimals keep float noise out of evidence text and stored answers.
const unit = (value: number): number => Math.round(Math.min(1, Math.max(0, value)) * 1e6) / 1e6

/** The top probability rescaled so an even split is 0 and certainty is 1. */
export function choiceConfidence(probabilities: readonly number[]): number {
  const n = probabilities.length
  if (n < 2) return n
  return unit((Math.max(...probabilities) - 1 / n) / (1 - 1 / n))
}

/** One minus the mean distance from the most likely level, relative to that of an even spread around the midpoint. */
export function scoreConfidence(probabilities: readonly number[]): number {
  const n = probabilities.length
  if (n < 2) return n
  const peak = probabilities.indexOf(Math.max(...probabilities))
  const spread = probabilities.reduce((sum, probability, level) => sum + probability * Math.abs(level - peak), 0)
  const evenSpread = probabilities.reduce((sum, _, level) => sum + Math.abs(level - (n - 1) / 2), 0) / n
  return unit(1 - spread / evenSpread)
}
