-- organization-handbook.md §7: `topic` and `promotion` become readable one release before any row carries them. Their own migration, since a new enum value cannot be used in the transaction that adds it.
ALTER TYPE "OrganizationKnowledgeKind" ADD VALUE 'topic';
ALTER TYPE "OrganizationArtifactSource" ADD VALUE 'promotion';
