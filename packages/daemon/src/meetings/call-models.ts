// Which models may answer in a call without their name said (google-meeting-service.md §8.5).

/** The models measured to tell a question for them from one for a colleague (§8.5); any other answers only to a name. Add one only after §18's measurement. */
export const JUDGING_MODELS: ReadonlySet<string> = new Set(['claude-opus-5-6', 'claude-sonnet-5-6', 'gpt-6-3-astra'])

/** Whether a session on `model` may answer without its name said: the model as the runtime reported it, a provider's prefix and a variant or date after it aside. */
export function judgesUnnamed(model: string | null | undefined): boolean {
  const id = (model ?? '').trim().toLowerCase().split('/').at(-1)!
  return JUDGING_MODELS.has(
    id
      .replace(/\[[^\]]*\]$/, '')
      .replace(/[-@]\d{8}$/, '')
      .replaceAll('.', '-')
  )
}
