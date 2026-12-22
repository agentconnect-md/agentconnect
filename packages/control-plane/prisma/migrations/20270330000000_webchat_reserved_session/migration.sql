-- The session id a console meeting join fixed for this conversation before the session exists.
ALTER TABLE "webchat_conversation" ADD COLUMN "reservedSessionId" TEXT;
CREATE UNIQUE INDEX "webchat_conversation_reservedSessionId_key" ON "webchat_conversation"("reservedSessionId");
