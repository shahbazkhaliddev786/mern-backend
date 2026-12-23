// The two Cohere calls store knowledge needs (spec 013): embeddings and rerank.
// Everything that uses them takes these functions as parameters, so tests never call Cohere.

import { CohereClientV2 } from 'cohere-ai';
import { KNOWLEDGE } from '../config.js';

export type EmbedFn = (texts: string[], inputType: 'document' | 'query') => Promise<number[][]>;
export type RerankFn = (query: string, documents: string[], topK: number) => Promise<{ index: number; score: number }[]>;

export function createCohere(apiKey: string): { embed: EmbedFn; rerank: RerankFn } {
  const client = new CohereClientV2({ token: apiKey });
  return {
    embed: async (texts, inputType) => {
      const response = await client.embed({
        texts,
        model: KNOWLEDGE.embedModel,
        // Cohere distinguishes the corpus from the query, like Voyage's inputType.
        inputType: inputType === 'query' ? 'search_query' : 'search_document',
        embeddingTypes: ['float'],
      });
      const embeddings = response.embeddings.float;
      if (!embeddings || embeddings.length !== texts.length) throw new Error('Cohere returned an incomplete embedding response');
      return embeddings;
    },
    rerank: async (query, documents, topK) => {
      if (documents.length === 0) return [];
      const response = await client.rerank({ query, documents, model: KNOWLEDGE.rerankModel, topN: topK });
      return response.results.map((item) => ({ index: item.index, score: item.relevanceScore }));
    },
  };
}
