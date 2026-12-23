// The app's store-knowledge search (spec 013): the real Postgres searches (spec 023) and Cohere,
// built on first use from the agent config.

import { getAgentConfig } from '../config.js';
import { createRetrievalDeps, searchKnowledge, type KnowledgeResult, type RetrievalDeps } from './retrieve.js';
import { createCohere } from './cohere.js';

let deps: RetrievalDeps | null = null;

export function askKnowledge(question: string): Promise<KnowledgeResult> {
  deps ??= createRetrievalDeps(createCohere(getAgentConfig().cohereApiKey));
  return searchKnowledge(question, deps);
}
