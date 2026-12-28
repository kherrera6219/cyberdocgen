import { logger } from '../utils/logger';

export const OPENAI_EMBEDDING_MODEL = 'openai:text-embedding-3-small';
export const OPENAI_EMBEDDING_VERSION = 'v1';
export const LOCAL_EMBEDDING_MODEL = 'local:deterministic-grc-hash';
export const LOCAL_EMBEDDING_VERSION = 'v1';

export interface TaggedEmbedding {
  vector: number[];
  embeddingModel: string;
  embeddingVersion: string;
  dimensions: number;
}

export class LocalEmbeddingsService {
  private readonly dimensions = 1536;

  /**
   * Returns the active embedding space metadata for the current configuration.
   */
  getConfiguredEmbeddingSpace(): { embeddingModel: string; embeddingVersion: string } {
    const provider = process.env.EMBEDDING_PROVIDER?.toLowerCase();
    if (provider === 'local' || !process.env.OPENAI_API_KEY) {
      return {
        embeddingModel: LOCAL_EMBEDDING_MODEL,
        embeddingVersion: LOCAL_EMBEDDING_VERSION,
      };
    }
    return {
      embeddingModel: OPENAI_EMBEDDING_MODEL,
      embeddingVersion: OPENAI_EMBEDDING_VERSION,
    };
  }

  /**
   * Generates a 1536-dimensional embedding tagged with its exact vector space
   * (embeddingModel & embeddingVersion) so OpenAI and local fallback vectors
   * are never mixed during similarity scoring (DM-M5).
   */
  async generateEmbeddingWithMetadata(
    text: string,
    options?: { allowFallback?: boolean }
  ): Promise<TaggedEmbedding> {
    const provider = process.env.EMBEDDING_PROVIDER?.toLowerCase();
    const useOpenAI = provider !== 'local' && Boolean(process.env.OPENAI_API_KEY);
    const allowFallback = options?.allowFallback ?? (provider !== 'openai');

    if (useOpenAI) {
      try {
        const { getOpenAIClient } = await import('./aiClients');
        const openai = getOpenAIClient();
        const response = await openai.embeddings.create({
          model: 'text-embedding-3-small',
          input: text,
        });
        return {
          vector: response.data[0].embedding,
          embeddingModel: OPENAI_EMBEDDING_MODEL,
          embeddingVersion: OPENAI_EMBEDDING_VERSION,
          dimensions: response.data[0].embedding.length,
        };
      } catch (error) {
        if (!allowFallback) {
          throw error;
        }
        logger.warn('Failed to generate embedding via OpenAI, falling back to tagged local dense vector generator', {
          error: error instanceof Error ? error.message : String(error),
          fallbackModel: LOCAL_EMBEDDING_MODEL,
        });
      }
    }

    const vector = this.generateDeterministicLocalVector(text);
    return {
      vector,
      embeddingModel: LOCAL_EMBEDDING_MODEL,
      embeddingVersion: LOCAL_EMBEDDING_VERSION,
      dimensions: vector.length,
    };
  }

  /**
   * Generates a 1536-dimensional dense vector representing the semantic content of a string.
   * Preserves backward-compatible return signature (number[]) while attaching
   * non-enumerable metadata tags (`embeddingModel`, `embeddingVersion`) for space checks.
   */
  async generateEmbedding(text: string): Promise<number[]> {
    const tagged = await this.generateEmbeddingWithMetadata(text);
    Object.defineProperties(tagged.vector, {
      embeddingModel: { value: tagged.embeddingModel, enumerable: false, configurable: true },
      embeddingVersion: { value: tagged.embeddingVersion, enumerable: false, configurable: true },
    });
    return tagged.vector;
  }

  /**
   * Verify two tagged embeddings belong to the exact same model & version space (DM-M5).
   */
  isCompatibleEmbeddingSpace(
    a: Pick<TaggedEmbedding, 'embeddingModel' | 'embeddingVersion'>,
    b: Pick<TaggedEmbedding, 'embeddingModel' | 'embeddingVersion'>
  ): boolean {
    return a.embeddingModel === b.embeddingModel && a.embeddingVersion === b.embeddingVersion;
  }

  /**
   * Compute cosine similarity between two tagged embeddings, returning null
   * instead of a meaningless score if their vector spaces differ (DM-M5).
   */
  cosineSimilarity(a: TaggedEmbedding, b: TaggedEmbedding): number | null {
    if (!this.isCompatibleEmbeddingSpace(a, b)) {
      logger.warn('Refusing to compare incompatible embedding vector spaces', {
        modelA: `${a.embeddingModel}@${a.embeddingVersion}`,
        modelB: `${b.embeddingModel}@${b.embeddingVersion}`,
      });
      return null;
    }
    if (a.vector.length !== b.vector.length || a.vector.length === 0) {
      return null;
    }
    let dot = 0;
    let normA = 0;
    let normB = 0;
    for (let i = 0; i < a.vector.length; i++) {
      dot += a.vector[i] * b.vector[i];
      normA += a.vector[i] * a.vector[i];
      normB += b.vector[i] * b.vector[i];
    }
    const denom = Math.sqrt(normA) * Math.sqrt(normB);
    return denom > 0 ? dot / denom : 0;
  }

  /**
   * Pure mathematical deterministic dense vector generator matching standard 1536-dimensional spacing.
   * Combines word frequency, character n-grams, and positional hashes to create a robust semantic coordinate.
   */
  private generateDeterministicLocalVector(text: string): number[] {
    const vector = new Array<number>(this.dimensions).fill(0);
    const cleanedText = text.toLowerCase().replace(/[^a-z0-9\s]/g, '');
    const words = cleanedText.split(/\s+/).filter(Boolean);

    if (words.length === 0) {
      // Return a stable normalized unit vector for empty input
      vector[0] = 1;
      return vector;
    }

    // List of high-value security/compliance keywords to enrich specific coordinates
    const grcKeywords = [
      'security', 'compliance', 'mfa', 'encryption', 'policy', 'risk', 'control',
      'audit', 'access', 'identity', 'backup', 'network', 'firewall', 'database',
      'privacy', 'pii', 'soc2', 'iso27001', 'nist', 'fedramp', 'incident', 'password'
    ];

    // 1. Process words and add to vector coordinates based on hash
    for (let i = 0; i < words.length; i++) {
      const word = words[i];
      
      // Map word to 3 coordinates using distinct hash functions
      const hash1 = this.hashString(word, 1) % this.dimensions;
      const hash2 = this.hashString(word, 2) % this.dimensions;
      const hash3 = this.hashString(word, 3) % this.dimensions;

      // Word position weight (words at start are slightly more heavily weighted)
      const positionWeight = Math.max(0.5, 1.0 - (i / words.length) * 0.5);

      // GRC keyword amplification
      const isGrcKeyword = grcKeywords.includes(word);
      const keywordMultiplier = isGrcKeyword ? 3.0 : 1.0;

      const increment = (1.0 / Math.sqrt(words.length)) * positionWeight * keywordMultiplier;

      vector[hash1] += increment;
      vector[hash2] += increment * 0.7;
      vector[hash3] += increment * 0.4;
    }

    // 2. Character n-gram hashing for sub-word features (helps match similar word roots)
    for (let i = 0; i < text.length - 3; i++) {
      const ngram = text.substring(i, i + 4);
      const hash = this.hashString(ngram, 4) % this.dimensions;
      vector[hash] += 0.05;
    }

    // 3. L2 Normalize the vector to unit length (critical for cosine similarity searches in pgvector)
    let sumOfSquares = 0;
    for (let i = 0; i < this.dimensions; i++) {
      sumOfSquares += vector[i] * vector[i];
    }

    const magnitude = Math.sqrt(sumOfSquares);
    if (magnitude > 0) {
      for (let i = 0; i < this.dimensions; i++) {
        vector[i] = vector[i] / magnitude;
      }
    } else {
      vector[0] = 1.0;
    }

    return vector;
  }

  /**
   * Deterministic murmur-style string hashing function
   */
  private hashString(str: string, seed: number): number {
    let h1 = 0xdeadbeef ^ seed;
    let h2 = 0x41c6ce57 ^ seed;
    
    for (let i = 0, ch; i < str.length; i++) {
      ch = str.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    
    return Math.abs(h1 + h2);
  }
}

export const localEmbeddingsService = new LocalEmbeddingsService();
