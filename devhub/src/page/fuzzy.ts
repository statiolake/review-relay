/** Finding a file by some letters of its path. No DOM. */

export interface Match {
  readonly score: number;
  /** Where the letters are in the path. */
  readonly at: readonly number[];
}

/**
 * How well `path` has the query's letters in their order, better together,
 * after a separator and in the file's name; `null` when it has not. Each
 * place the first letter is at is tried, and the best one wins.
 */
export function fuzzyMatch(query: string, path: string): Match | null {
  const needle = query.toLowerCase().replaceAll(" ", "");
  if (needle === "") return { score: 0, at: [] };
  const lower = path.toLowerCase();
  const name = path.lastIndexOf("/") + 1;
  let best: Match | null = null;
  for (let start = lower.indexOf(needle[0]!); start >= 0; start = lower.indexOf(needle[0]!, start + 1)) {
    const at = [start];
    for (let k = 1; k < needle.length; k++) {
      const next = lower.indexOf(needle[k]!, at.at(-1)! + 1);
      if (next < 0) return best;
      at.push(next);
    }
    let score = -path.length * 0.02;
    at.forEach((i, k) => {
      score += 1;
      if (k > 0) score += i === at[k - 1]! + 1 ? 6 : -Math.min(i - at[k - 1]! - 1, 6);
      if (i === 0 || "/._-".includes(path[i - 1]!)) score += 5;
      if (i >= name) score += 3;
    });
    if (best === null || score > best.score) best = { score, at };
  }
  return best;
}
