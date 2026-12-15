/**
 * Finding the few techniques (or product facts) that matter for a message.
 *
 * Hybrid ranking:
 *
 *   semantic  cosine similarity between embeddings, when both the query and
 *             the document have one;
 *   lexical   a BM25-style score over the candidate set, always.
 *
 * Embeddings are stored as JSON arrays and compared in-process. At the size
 * this knowledge base will realistically reach (hundreds to a few thousand
 * approved techniques) that is a few milliseconds, and it means SQLite in
 * development and Postgres in production rank identically. If the base ever
 * grows past ~20k entries, this is the single function to move onto pgvector.
 */

const STOPWORDS = new Set(
  "a an and are as at be but by for from has have i if in into is it its me my of on or our so that the their them then there they this to was we were what when which who will with you your just not no do does did can could would should about than too very".split(
    " "
  )
);

export function tokenize(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? [])
    .map((t) => t.replace(/'s$/, "").replace(/'/g, ""))
    .filter((t) => t.length > 1 && !STOPWORDS.has(t))
    .map(stem);
}

/** Deliberately crude: enough that "prices", "pricing" and "priced" meet. */
function stem(word: string): string {
  if (word.length <= 4) return word;
  for (const suffix of ["ations", "ation", "ings", "ing", "ied", "ies", "ed", "es", "ly", "s"]) {
    if (word.endsWith(suffix) && word.length - suffix.length >= 3) return word.slice(0, -suffix.length);
  }
  return word;
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export interface RankCandidate<T> {
  item: T;
  text: string;
  embedding: number[] | null;
  /** Added to the final score, e.g. for a category the analysis pointed at. */
  boost?: number;
}

export interface RankedResult<T> {
  item: T;
  score: number;
  semantic: number | null;
  lexical: number;
}

export function rankCandidates<T>(
  query: string,
  queryEmbedding: number[] | null,
  candidates: RankCandidate<T>[],
  limit: number
): RankedResult<T>[] {
  if (candidates.length === 0) return [];
  const queryTerms = [...new Set(tokenize(query))];
  const docs = candidates.map((c) => tokenize(c.text));
  const avgLength = docs.reduce((sum, d) => sum + d.length, 0) / docs.length || 1;

  const documentFrequency = new Map<string, number>();
  for (const doc of docs) {
    for (const term of new Set(doc)) documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1);
  }

  const k1 = 1.2;
  const b = 0.75;
  const lexicalScores = docs.map((doc) => {
    if (queryTerms.length === 0) return 0;
    const counts = new Map<string, number>();
    for (const term of doc) counts.set(term, (counts.get(term) ?? 0) + 1);
    let score = 0;
    for (const term of queryTerms) {
      const tf = counts.get(term) ?? 0;
      if (tf === 0) continue;
      const df = documentFrequency.get(term) ?? 0;
      const idf = Math.log(1 + (docs.length - df + 0.5) / (df + 0.5));
      score += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * doc.length) / avgLength)));
    }
    return score;
  });
  const maxLexical = Math.max(...lexicalScores, 0);

  const results = candidates.map((candidate, i) => {
    const lexical = maxLexical > 0 ? lexicalScores[i] / maxLexical : 0;
    const semantic =
      queryEmbedding && candidate.embedding ? Math.max(0, cosineSimilarity(queryEmbedding, candidate.embedding)) : null;
    // With both signals, meaning outweighs shared words; with only one, it is the score.
    const base = semantic === null ? lexical : 0.7 * semantic + 0.3 * lexical;
    return { item: candidate.item, score: base + (candidate.boost ?? 0), semantic, lexical };
  });

  return results
    .filter((r) => r.score > 0)
    .sort((x, y) => y.score - x.score)
    .slice(0, Math.max(0, limit));
}
