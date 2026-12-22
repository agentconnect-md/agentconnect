-- GitLab group grants (docs/designs/gitlab-com-integration.md §8.3): installation grants accept GitLab, and an account records the groups it is a member of.
BEGIN;

ALTER TABLE "agent_installation_authorization" DROP CONSTRAINT "agent_installation_authorization_provider";
ALTER TABLE "agent_installation_authorization" ADD CONSTRAINT "agent_installation_authorization_provider" CHECK ("provider" IN ('github', 'gitlab'));

CREATE TABLE "gitlab_account_group_membership" (
    "accountId" UUID NOT NULL,
    "accountGeneration" BIGINT NOT NULL,
    "groupId" BIGINT NOT NULL,
    "accessLevel" INTEGER NOT NULL,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,
    CONSTRAINT "gitlab_account_group_membership_pkey" PRIMARY KEY ("accountId", "groupId")
);
CREATE INDEX "gitlab_account_group_membership_updatedAt_idx" ON "gitlab_account_group_membership"("updatedAt");
ALTER TABLE "gitlab_account_group_membership" ADD CONSTRAINT "gitlab_account_group_membership_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "gitlab_agent_account"("id") ON DELETE CASCADE ON UPDATE CASCADE;

COMMIT;
