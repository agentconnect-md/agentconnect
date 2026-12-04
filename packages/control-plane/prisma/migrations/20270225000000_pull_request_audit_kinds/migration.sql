-- A session pull request's merge and merge-when-ready arm/disarm are audited with the caller and credential kind.
ALTER TYPE "AuditKind" ADD VALUE 'pull_request_merge';
ALTER TYPE "AuditKind" ADD VALUE 'pull_request_auto_merge';
