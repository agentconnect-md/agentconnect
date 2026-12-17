-- CreateEnum
CREATE TYPE "meeting_state" AS ENUM ('joining', 'waiting', 'in_call', 'rejoining', 'ended', 'failed');

-- CreateEnum
CREATE TYPE "transcript_state" AS ENUM ('none', 'live', 'final', 'failed');

-- CreateEnum
CREATE TYPE "recording_state" AS ENUM ('none', 'recording', 'ready', 'partial', 'failed');

-- CreateEnum
CREATE TYPE "attempt_state" AS ENUM ('assigned', 'signing_in', 'joining', 'waiting', 'in_call', 'ended', 'failed');

-- CreateEnum
CREATE TYPE "history_actor" AS ENUM ('service', 'runner', 'agent', 'control_plane');

-- CreateEnum
CREATE TYPE "pod_state" AS ENUM ('starting', 'ready', 'draining', 'lost', 'deleted');

-- CreateEnum
CREATE TYPE "account_state" AS ENUM ('healthy', 'unhealthy', 'disabled');

-- CreateEnum
CREATE TYPE "saml_outcome" AS ENUM ('signed', 'refused');

-- CreateEnum
CREATE TYPE "transcript_version" AS ENUM ('live', 'final');

-- CreateEnum
CREATE TYPE "segment_kind" AS ENUM ('speech', 'gap');

-- CreateEnum
CREATE TYPE "file_kind" AS ENUM ('audio', 'transcript');

-- CreateEnum
CREATE TYPE "file_state" AS ENUM ('uploading', 'ready', 'partial', 'failed', 'deleted');

-- CreateEnum
CREATE TYPE "chat_kind" AS ENUM ('notice', 'agent');

-- CreateEnum
CREATE TYPE "chat_state" AS ENUM ('queued', 'sent', 'failed');

-- CreateEnum
CREATE TYPE "event_kind" AS ENUM ('admitted', 'failed', 'ended', 'ready', 'mentioned');

-- CreateTable
CREATE TABLE "meeting" (
    "id" UUID NOT NULL,
    "org_id" TEXT NOT NULL,
    "agent_id" UUID NOT NULL,
    "session_id" TEXT NOT NULL,
    "requester_user_id" TEXT NOT NULL,
    "agent_name" TEXT NOT NULL,
    "route_ticket" TEXT NOT NULL,
    "meeting_code" TEXT NOT NULL,
    "idempotency_key" TEXT,
    "state" "meeting_state" NOT NULL,
    "reason" TEXT,
    "current_attempt_id" UUID,
    "restarts" INTEGER NOT NULL DEFAULT 0,
    "transcript_state" "transcript_state" NOT NULL DEFAULT 'none',
    "recording_state" "recording_state" NOT NULL DEFAULT 'none',
    "finalize_attempts" INTEGER NOT NULL DEFAULT 0,
    "last_event_seq" INTEGER NOT NULL DEFAULT 0,
    "chat_sent_count" INTEGER NOT NULL DEFAULT 0,
    "last_chat_at" TIMESTAMPTZ(3),
    "last_mention_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "admitted_at" TIMESTAMPTZ(3),
    "ended_at" TIMESTAMPTZ(3),
    "ready_at" TIMESTAMPTZ(3),
    "in_call_seconds" INTEGER NOT NULL DEFAULT 0,
    "expires_at" TIMESTAMPTZ(3),
    "purged_at" TIMESTAMPTZ(3),

    CONSTRAINT "meeting_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "meeting_attempt" (
    "id" UUID NOT NULL,
    "meeting_id" UUID NOT NULL,
    "part" INTEGER NOT NULL,
    "meeting_code" TEXT NOT NULL,
    "pod_id" UUID NOT NULL,
    "slot" INTEGER NOT NULL,
    "account_id" UUID NOT NULL,
    "state" "attempt_state" NOT NULL,
    "reason" TEXT,
    "egress_ip" INET,
    "clock_offset_ms" INTEGER NOT NULL DEFAULT 0,
    "last_audio_seq" INTEGER NOT NULL DEFAULT -1,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "signed_in_at" TIMESTAMPTZ(3),
    "in_call_at" TIMESTAMPTZ(3),
    "ended_at" TIMESTAMPTZ(3),

    CONSTRAINT "meeting_attempt_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "meeting_state_history" (
    "id" BIGSERIAL NOT NULL,
    "meeting_id" UUID NOT NULL,
    "attempt_id" UUID,
    "from_state" TEXT,
    "to_state" TEXT NOT NULL,
    "reason" TEXT,
    "actor" "history_actor" NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "meeting_state_history_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pod" (
    "id" UUID NOT NULL,
    "claim_name" TEXT NOT NULL,
    "pod_name" TEXT,
    "pod_uid" TEXT,
    "node_name" TEXT,
    "pod_ip" INET,
    "image" TEXT,
    "slots" INTEGER NOT NULL DEFAULT 0,
    "state" "pod_state" NOT NULL,
    "meetings_served" INTEGER NOT NULL DEFAULT 0,
    "consecutive_crashes" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ready_at" TIMESTAMPTZ(3),
    "deleted_at" TIMESTAMPTZ(3),

    CONSTRAINT "pod_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pod_slot" (
    "pod_id" UUID NOT NULL,
    "slot" INTEGER NOT NULL,
    "runner_ack" BIGINT NOT NULL DEFAULT 0,
    "connected_at" TIMESTAMPTZ(3),
    "last_seen_at" TIMESTAMPTZ(3),

    CONSTRAINT "pod_slot_pkey" PRIMARY KEY ("pod_id","slot")
);

-- CreateTable
CREATE TABLE "bot_account" (
    "id" UUID NOT NULL,
    "email" TEXT NOT NULL,
    "domain" TEXT NOT NULL,
    "display_name" TEXT NOT NULL,
    "state" "account_state" NOT NULL DEFAULT 'healthy',
    "unhealthy_reason" TEXT,
    "unhealthy_at" TIMESTAMPTZ(3),
    "max_meetings" INTEGER,
    "consecutive_failures" INTEGER NOT NULL DEFAULT 0,
    "last_sign_in_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "bot_account_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sign_in_ticket" (
    "id" UUID NOT NULL,
    "token_hash" BYTEA NOT NULL,
    "attempt_id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "pod_ip" INET NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "consumed_at" TIMESTAMPTZ(3),

    CONSTRAINT "sign_in_ticket_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "saml_audit" (
    "id" BIGSERIAL NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "outcome" "saml_outcome" NOT NULL,
    "refuse_reason" TEXT,
    "ticket_id" UUID,
    "attempt_id" UUID,
    "account_id" UUID,
    "source_ip" INET NOT NULL,
    "request_id" TEXT,
    "acs_url" TEXT,
    "assertion_id" TEXT,

    CONSTRAINT "saml_audit_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "transcript_segment" (
    "id" BIGSERIAL NOT NULL,
    "meeting_id" UUID NOT NULL,
    "version" "transcript_version" NOT NULL,
    "seq" INTEGER NOT NULL,
    "kind" "segment_kind" NOT NULL,
    "start_ms" INTEGER NOT NULL,
    "end_ms" INTEGER NOT NULL,
    "speaker" TEXT,
    "text" TEXT,
    "gap_reason" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "transcript_segment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "meeting_participant" (
    "meeting_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "first_seen_at" TIMESTAMPTZ(3) NOT NULL,
    "last_seen_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "meeting_participant_pkey" PRIMARY KEY ("meeting_id","name")
);

-- CreateTable
CREATE TABLE "recording_file" (
    "id" UUID NOT NULL,
    "meeting_id" UUID NOT NULL,
    "attempt_id" UUID,
    "kind" "file_kind" NOT NULL,
    "part" INTEGER NOT NULL,
    "start_ms" INTEGER,
    "end_ms" INTEGER,
    "object_key" TEXT NOT NULL,
    "content_type" TEXT NOT NULL,
    "upload_id" TEXT,
    "parts" JSONB NOT NULL DEFAULT '[]',
    "bytes" BIGINT NOT NULL DEFAULT 0,
    "state" "file_state" NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMPTZ(3),

    CONSTRAINT "recording_file_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "chat_message" (
    "id" UUID NOT NULL,
    "meeting_id" UUID NOT NULL,
    "kind" "chat_kind" NOT NULL,
    "text" TEXT NOT NULL,
    "state" "chat_state" NOT NULL,
    "fail_code" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sent_at" TIMESTAMPTZ(3),

    CONSTRAINT "chat_message_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "event_outbox" (
    "id" UUID NOT NULL,
    "meeting_id" UUID NOT NULL,
    "seq" INTEGER NOT NULL,
    "kind" "event_kind" NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "delivered_at" TIMESTAMPTZ(3),
    "dropped_reason" TEXT,

    CONSTRAINT "event_outbox_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "meeting_usage" (
    "meeting_id" UUID NOT NULL,
    "org_id" TEXT NOT NULL,
    "agent_id" UUID NOT NULL,
    "admitted_at" TIMESTAMPTZ(3) NOT NULL,
    "ended_at" TIMESTAMPTZ(3) NOT NULL,
    "in_call_seconds" INTEGER NOT NULL,
    "audio_seconds" INTEGER NOT NULL,
    "transcribe_calls" INTEGER NOT NULL,

    CONSTRAINT "meeting_usage_pkey" PRIMARY KEY ("meeting_id")
);

-- CreateTable
CREATE TABLE "idp_tls_key" (
    "spki" TEXT NOT NULL,
    "seen_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "idp_tls_key_pkey" PRIMARY KEY ("spki")
);

-- CreateIndex
CREATE INDEX "meeting_org_id_agent_id_created_at_idx" ON "meeting"("org_id", "agent_id", "created_at");

-- CreateIndex
CREATE INDEX "meeting_state_idx" ON "meeting"("state");

-- CreateIndex
CREATE UNIQUE INDEX "meeting_attempt_meeting_id_part_key" ON "meeting_attempt"("meeting_id", "part");

-- CreateIndex
CREATE INDEX "meeting_state_history_meeting_id_at_idx" ON "meeting_state_history"("meeting_id", "at");

-- CreateIndex
CREATE UNIQUE INDEX "pod_claim_name_key" ON "pod"("claim_name");

-- CreateIndex
CREATE INDEX "pod_state_idx" ON "pod"("state");

-- CreateIndex
CREATE UNIQUE INDEX "bot_account_email_key" ON "bot_account"("email");

-- CreateIndex
CREATE UNIQUE INDEX "sign_in_ticket_token_hash_key" ON "sign_in_ticket"("token_hash");

-- CreateIndex
CREATE INDEX "sign_in_ticket_expires_at_idx" ON "sign_in_ticket"("expires_at");

-- CreateIndex
CREATE INDEX "saml_audit_at_idx" ON "saml_audit"("at");

-- CreateIndex
CREATE INDEX "saml_audit_account_id_at_idx" ON "saml_audit"("account_id", "at");

-- CreateIndex
CREATE UNIQUE INDEX "transcript_segment_meeting_id_version_seq_key" ON "transcript_segment"("meeting_id", "version", "seq");

-- CreateIndex
CREATE UNIQUE INDEX "recording_file_meeting_id_kind_part_key" ON "recording_file"("meeting_id", "kind", "part");

-- CreateIndex
CREATE INDEX "chat_message_meeting_id_created_at_idx" ON "chat_message"("meeting_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "event_outbox_meeting_id_seq_key" ON "event_outbox"("meeting_id", "seq");

-- CreateIndex
CREATE INDEX "meeting_usage_org_id_ended_at_idx" ON "meeting_usage"("org_id", "ended_at");

-- CreateIndex
CREATE INDEX "idp_tls_key_seen_at_idx" ON "idp_tls_key"("seen_at");

-- AddForeignKey
ALTER TABLE "meeting_attempt" ADD CONSTRAINT "meeting_attempt_meeting_id_fkey" FOREIGN KEY ("meeting_id") REFERENCES "meeting"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "meeting_attempt" ADD CONSTRAINT "meeting_attempt_pod_id_fkey" FOREIGN KEY ("pod_id") REFERENCES "pod"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "meeting_attempt" ADD CONSTRAINT "meeting_attempt_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "bot_account"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "meeting_state_history" ADD CONSTRAINT "meeting_state_history_meeting_id_fkey" FOREIGN KEY ("meeting_id") REFERENCES "meeting"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pod_slot" ADD CONSTRAINT "pod_slot_pod_id_fkey" FOREIGN KEY ("pod_id") REFERENCES "pod"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sign_in_ticket" ADD CONSTRAINT "sign_in_ticket_attempt_id_fkey" FOREIGN KEY ("attempt_id") REFERENCES "meeting_attempt"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sign_in_ticket" ADD CONSTRAINT "sign_in_ticket_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "bot_account"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "transcript_segment" ADD CONSTRAINT "transcript_segment_meeting_id_fkey" FOREIGN KEY ("meeting_id") REFERENCES "meeting"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "meeting_participant" ADD CONSTRAINT "meeting_participant_meeting_id_fkey" FOREIGN KEY ("meeting_id") REFERENCES "meeting"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "recording_file" ADD CONSTRAINT "recording_file_meeting_id_fkey" FOREIGN KEY ("meeting_id") REFERENCES "meeting"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "recording_file" ADD CONSTRAINT "recording_file_attempt_id_fkey" FOREIGN KEY ("attempt_id") REFERENCES "meeting_attempt"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chat_message" ADD CONSTRAINT "chat_message_meeting_id_fkey" FOREIGN KEY ("meeting_id") REFERENCES "meeting"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "event_outbox" ADD CONSTRAINT "event_outbox_meeting_id_fkey" FOREIGN KEY ("meeting_id") REFERENCES "meeting"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Hand-written: the partial indexes Prisma cannot express (google-meeting-service.md §10.1); "live" is a meeting in joining, waiting, in_call or rejoining, or an attempt not ended or failed.
CREATE UNIQUE INDEX "meeting_live_org_code_key" ON "meeting"("org_id", "meeting_code") WHERE "state" IN ('joining', 'waiting', 'in_call', 'rejoining');
CREATE UNIQUE INDEX "meeting_session_idempotency_key" ON "meeting"("session_id", "idempotency_key") WHERE "idempotency_key" IS NOT NULL;
CREATE INDEX "meeting_expires_at_idx" ON "meeting"("expires_at") WHERE "purged_at" IS NULL;
CREATE UNIQUE INDEX "meeting_attempt_live_account_code_key" ON "meeting_attempt"("account_id", "meeting_code") WHERE "state" NOT IN ('ended', 'failed');
CREATE UNIQUE INDEX "meeting_attempt_live_pod_slot_key" ON "meeting_attempt"("pod_id", "slot") WHERE "state" NOT IN ('ended', 'failed');
CREATE INDEX "meeting_attempt_live_account_idx" ON "meeting_attempt"("account_id") WHERE "state" NOT IN ('ended', 'failed');
CREATE INDEX "event_outbox_due_idx" ON "event_outbox"("next_attempt_at") WHERE "delivered_at" IS NULL AND "dropped_reason" IS NULL;
