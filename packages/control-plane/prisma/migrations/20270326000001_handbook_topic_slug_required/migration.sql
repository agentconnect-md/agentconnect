-- organization-handbook.md §7: a topic page is read by name, so a topic row carries a slug; no release has written a topic row yet, and Prisma cannot express a CHECK.
ALTER TABLE "organization_knowledge"
  ADD CONSTRAINT "organization_knowledge_topic_slug_check" CHECK ("kind" <> 'topic' OR ("slug" IS NOT NULL AND "slug" <> ''));
