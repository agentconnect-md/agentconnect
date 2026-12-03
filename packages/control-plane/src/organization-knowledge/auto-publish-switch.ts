/** What a non-owner is told when a save would turn `autoPublishKnowledge` on (organization-knowledge.md §16.2). */
export const AUTO_PUBLISH_KNOWLEDGE_OWNER_ONLY =
  'only an organization owner can let an agent publish knowledge without review'

/** Thrown inside the row-locked agent write when a non-owner's save would turn the switch on. */
export class AutoPublishKnowledgeOwnerOnly extends Error {
  constructor() {
    super(AUTO_PUBLISH_KNOWLEDGE_OWNER_ONLY)
    this.name = 'AutoPublishKnowledgeOwnerOnly'
  }
}
