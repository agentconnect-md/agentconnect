// What a log line may say about an error (google-meeting-service.md §16).
const OWN_ERRORS = new Set(['TranscribeError', 'CredentialError', 'OggError', 'ObjectStoreError', 'OutboxError'])

/** Only the service's own errors are logged with their message; another's, such as the database's, could quote what was written. */
export const errorName = (error: unknown): string => {
  if (!(error instanceof Error)) return 'error'
  if (OWN_ERRORS.has(error.name)) return `${error.name}: ${error.message}`.slice(0, 200)
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' ? `${error.name} ${code}` : error.name
}
