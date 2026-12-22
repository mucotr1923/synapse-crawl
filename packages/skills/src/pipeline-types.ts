import type { ExtractedRecord, JsonSchema, PageSnapshot } from '@synapsecrawl/core';
export interface SemanticExtractorLike {
  extract(snapshot: PageSnapshot, schema: JsonSchema): Promise<ExtractedRecord[]>;
}
