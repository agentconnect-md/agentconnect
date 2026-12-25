'use client'

// Open session and Fork on the Artifacts page and the standalone page (artifacts.md §11.7, D29, D49); share pages never offer either.
import { RadioGroup, RadioItem } from '@/components/ui/RadioGroup'
import { useMemo, useState, type ReactNode } from 'react'
import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { Button, Icon } from '@/components/ui'
import { usePlayground } from '@/components/console/PlaygroundProvider'
import { createArtifactFork } from '@/lib/api'
import { artifactPath, type ArtifactDto, type ArtifactForkDto } from '@/lib/artifact'
import {
  artifactChatPath,
  artifactEditButton,
  artifactEditPrompt,
  forkRefusal,
  newForkKey,
  type ArtifactEditButton,
  type ArtifactEditPickReason,
  type ArtifactForkReason,
  type ForkRefusal
} from '@/lib/artifact-edit'
import { writeComposerDraft } from '@/lib/composer-draft'
import { agentLabel, type Agent } from '@/lib/data'
import { useConsoleData } from '@/lib/data-context'
import { useOrgs } from '@/lib/org-context'
import { useIsMobile } from '@/lib/use-is-mobile'
import { DialogError, DialogFrame } from './ArtifactManageDialogs'

/** What the button needs of an artifact: the CP's verdict on its latest revision. */
export type ArtifactEditSubject = Pick<ArtifactDto, 'id' | 'title' | 'latestRevision' | 'edit'>

/** A button's label and icon, or null where neither button shows; Open session has the Sessions entry's icon. */
export function useArtifactEditLabel(): (button: ArtifactEditButton) => { label: string; icon: string } | null {
  const t = useTranslations('Artifacts.edit')
  return (button) => {
    if (button.kind === 'none') return null
    return button.kind === 'edit'
      ? { label: t('openSession'), icon: 'messages-square' }
      : { label: t('fork'), icon: 'git-fork' }
  }
}

type Forking = { subject: ArtifactEditSubject; revision: number; reason: ArtifactForkReason; agentId: string | null }
type Picking = { subject: ArtifactEditSubject; reason: ArtifactEditPickReason }

/** Starts Open session or a Fork for an artifact at a shown revision, and renders the fork confirmation or agent picker it may need. */
export function useArtifactEdit(): {
  button: (subject: ArtifactEditSubject, revision: number) => ArtifactEditButton
  begin: (subject: ArtifactEditSubject, revision: number) => void
  dialog: ReactNode
} {
  const t = useTranslations('Artifacts.edit')
  const router = useRouter()
  const { orgPath, myRole } = useOrgs()
  const { agents } = useConsoleData()
  const { openPlayground, setPgInput } = usePlayground()
  const isMobile = useIsMobile()
  const [forking, setForking] = useState<Forking | null>(null)
  const [picking, setPicking] = useState<Picking | null>(null)

  // A new web session with the agent, its composer filled in but not sent; a desktop shows the artifact in the dock beside it.
  const openNew = (agent: Agent, artifact: { id: string; latestRevision: number }) => {
    const sessionId = openPlayground(agent)
    const text = artifactEditPrompt(t, artifact)
    setPgInput(sessionId, text)
    writeComposerDraft(sessionId, text)
    router.push(orgPath(artifactChatPath(sessionId, artifact.id, !isMobile)))
  }

  // An organization Viewer is read-only, so an older revision offers them no Fork either.
  const button = (subject: ArtifactEditSubject, revision: number): ArtifactEditButton => {
    const chosen = artifactEditButton(subject.edit, subject.latestRevision, revision)
    return chosen.kind === 'fork' && myRole === 'viewer' ? { kind: 'none' } : chosen
  }

  const begin = (subject: ArtifactEditSubject, revision: number) => {
    const chosen = button(subject, revision)
    if (chosen.kind === 'none') return
    if (chosen.kind === 'fork') {
      setForking({ subject, revision, reason: chosen.reason, agentId: chosen.agentId })
      return
    }
    // D49: back to the person's own last conversation on it, its composer as they left it.
    if (chosen.session) {
      router.push(orgPath(artifactChatPath(chosen.session.id, subject.id, !isMobile)))
      return
    }
    const agent = chosen.agentId ? agents.find((a) => a.id === chosen.agentId) : undefined
    // No default agent, or one missing from the roster: the person picks another they can use (§11.7).
    if (!agent) {
      setPicking({ subject, reason: chosen.reason ?? 'agent-unavailable' })
      return
    }
    openNew(agent, subject)
  }

  const onForked = (fork: ArtifactForkDto) => {
    const agent = agents.find((a) => a.id === fork.agentId)
    setForking(null)
    // Without the agent in the roster the fork still opens, on its own page.
    if (!agent) router.push(orgPath(artifactPath(fork.id)))
    else openNew(agent, fork)
  }

  const dialog = forking ? (
    <ArtifactForkDialog
      artifact={forking.subject}
      revision={forking.revision}
      reason={forking.reason}
      agentId={forking.agentId}
      agents={agents}
      onForked={onForked}
      onClose={() => setForking(null)}
    />
  ) : picking ? (
    <ArtifactEditAgentDialog
      artifact={picking.subject}
      reason={picking.reason}
      agents={agents}
      onPicked={(agent) => {
        setPicking(null)
        openNew(agent, picking.subject)
      }}
      onClose={() => setPicking(null)}
    />
  ) : null

  return { button, begin, dialog }
}

/** The agents a person can pick, sorted by name, as one radio group. */
function AgentChoices({
  agents,
  label,
  empty,
  picked,
  disabled,
  onPick
}: {
  agents: readonly Agent[]
  label: string
  empty: string
  picked: string | null
  disabled: boolean
  onPick: (agentId: string) => void
}) {
  const choices = useMemo(() => [...agents].sort((a, b) => agentLabel(a).localeCompare(agentLabel(b))), [agents])
  return (
    <div className="mt-3">
      <div className="fldlbl mb-2">{label}</div>
      {choices.length === 0 ? (
        <p className="m-0 font-sans text-[13px] font-normal leading-normal text-(--text-tertiary)">{empty}</p>
      ) : (
        <RadioGroup
          value={picked ?? null}
          aria-label={label}
          className="flex max-h-[240px] flex-col gap-[6px] overflow-y-auto"
        >
          {choices.map((agent) => (
            <RadioItem
              value={agent.id}
              key={agent.id}
              disabled={disabled}
              data-pick-agent={agent.id}
              className={`flex w-full cursor-pointer items-center gap-3 rounded-[10px] border px-3 py-[10px] text-left transition-colors disabled:cursor-default ${
                picked === agent.id
                  ? 'border-(--border-strong) bg-(--surface-hover)'
                  : 'border-(--border-default) bg-(--surface-card) hover:border-(--border-strong)'
              }`}
              onClick={() => onPick(agent.id)}
            >
              <Icon name="bot" size={16} color="var(--text-secondary)" />
              <span className="min-w-0 flex-1 truncate font-sans text-[13.5px] font-medium leading-normal text-(--text-primary)">
                {agentLabel(agent)}
              </span>
              {picked === agent.id ? <Icon name="check" size={15} color="var(--text-secondary)" /> : null}
            </RadioItem>
          ))}
        </RadioGroup>
      )}
    </div>
  )
}

/** A new session with no default agent: why, and the agent to open it with. */
export function ArtifactEditAgentDialog({
  artifact,
  reason,
  agents,
  onPicked,
  onClose
}: {
  artifact: Pick<ArtifactDto, 'id' | 'title'>
  reason: ArtifactEditPickReason
  agents: readonly Agent[]
  onPicked: (agent: Agent) => void
  onClose: () => void
}) {
  const t = useTranslations('Artifacts.edit')
  const tm = useTranslations('Artifacts.manage')
  const [picked, setPicked] = useState<string | null>(null)
  const agent = picked ? agents.find((a) => a.id === picked) : undefined
  return (
    <DialogFrame
      title={t('editDialog.title', { title: artifact.title })}
      onClose={onClose}
      testId="edit-agent"
      footer={
        <>
          <div className="flex-1" />
          <Button variant="ghost" onClick={onClose}>
            {tm('actions.cancel')}
          </Button>
          <Button disabled={!agent} onClick={() => agent && onPicked(agent)}>
            {t('editDialog.open')}
          </Button>
        </>
      }
    >
      <p className="m-0 font-sans text-[13.5px] font-normal leading-[1.55] text-(--text-secondary)">
        {t(`editDialog.${reason}`)}
      </p>
      <AgentChoices
        agents={agents}
        label={t('editDialog.pick')}
        empty={t('editDialog.noAgents')}
        picked={picked}
        disabled={false}
        onPick={setPicked}
      />
    </DialogFrame>
  )
}

/** The fork confirmation: why it is a fork, an agent when one must be picked, and retries that reuse this confirmation's key. */
export function ArtifactForkDialog({
  artifact,
  revision,
  reason,
  agentId,
  agents,
  onForked,
  onClose
}: {
  artifact: Pick<ArtifactDto, 'id' | 'title'>
  revision: number
  reason: ArtifactForkReason
  /** The fork's agent; null when the person picks one. */
  agentId: string | null
  agents: readonly Agent[]
  onForked: (fork: ArtifactForkDto) => void
  onClose: () => void
}) {
  const t = useTranslations('Artifacts.edit')
  const tm = useTranslations('Artifacts.manage')
  const [key, setKey] = useState(newForkKey)
  // A refusal can ask for a picker the verdict did not, when the agent became unavailable meanwhile.
  const [mustPick, setMustPick] = useState(agentId === null)
  const [picked, setPicked] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [refused, setRefused] = useState<ForkRefusal | null>(null)
  const producer = agentId ? agents.find((a) => a.id === agentId) : undefined
  const refusalText = (message: ForkRefusal['message']) =>
    message === 'notEnabled'
      ? tm('notEnabledBody')
      : message === 'conflict'
        ? tm('errors.failed')
        : t(`errors.${message}`)
  const blocked = refused !== null && !refused.retry
  const canConfirm = !busy && !blocked && (!mustPick || picked !== null)

  const confirm = async () => {
    if (!canConfirm) return
    setBusy(true)
    setRefused(null)
    try {
      const fork = await createArtifactFork(artifact.id, {
        revision,
        ...(mustPick && picked ? { agentId: picked } : {}),
        idempotencyKey: key
      })
      onForked(fork)
    } catch (error) {
      const next = forkRefusal(error)
      if (next.newKey) setKey(newForkKey())
      if (next.pick) setMustPick(true)
      setRefused(next)
    } finally {
      setBusy(false)
    }
  }

  return (
    <DialogFrame
      title={t('forkDialog.title', { title: artifact.title })}
      busy={busy}
      onClose={onClose}
      testId="fork"
      footer={
        <>
          <div className="flex-1" />
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            {tm('actions.cancel')}
          </Button>
          <Button disabled={!canConfirm} onClick={() => void confirm()}>
            {busy ? t('forkDialog.forking') : refused?.retry ? tm('retry') : t('fork')}
          </Button>
        </>
      }
    >
      <p className="m-0 font-sans text-[13.5px] font-normal leading-[1.55] text-(--text-secondary)">
        {t(`forkDialog.${reason}`, { number: revision })}
      </p>
      {mustPick ? (
        <AgentChoices
          agents={agents}
          label={t('forkDialog.pick')}
          empty={t('forkDialog.noAgents')}
          picked={picked}
          disabled={busy}
          onPick={setPicked}
        />
      ) : (
        <p className="mt-2 mb-0 font-sans text-[12.5px] font-normal leading-[1.5] text-(--text-tertiary)">
          {producer ? t('forkDialog.opensWith', { agent: agentLabel(producer) }) : t('forkDialog.opensBeside')}
        </p>
      )}
      <DialogError message={refused ? refusalText(refused.message) : null} />
    </DialogFrame>
  )
}

/** The standalone page's header button; nothing when the person may neither edit nor fork. */
export function ArtifactEditHeaderButton({ artifact, revision }: { artifact: ArtifactEditSubject; revision: number }) {
  const edit = useArtifactEdit()
  const chosen = edit.button(artifact, revision)
  const label = useArtifactEditLabel()(chosen)
  if (!label) return null
  return (
    <>
      <span className="flex flex-none" data-artifact-edit={chosen.kind}>
        <Button
          variant="secondary"
          size="sm"
          {...(chosen.kind === 'fork' || (chosen.kind === 'edit' && !chosen.session && !chosen.agentId)
            ? { ariaHasPopup: 'dialog' as const }
            : {})}
          ariaLabel={label.label}
          onClick={() => edit.begin(artifact, revision)}
        >
          <Icon name={label.icon} size={14} />
          {/* A phone's header keeps only the icon, as it does for the actions beside it. */}
          <span className="max-desktop:hidden">{label.label}</span>
        </Button>
      </span>
      {edit.dialog}
    </>
  )
}
