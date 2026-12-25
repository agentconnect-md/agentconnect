# Artifacts

**Status:** Steps 1 to 5, the concurrent-update rule (§5.6), the share links of D27 (§8.3)
and the forks of D28 (§7.4) are implemented (#4442). For editing with the agent (D29, §11.7),
the Control Plane's button state and fork route are implemented; the console's buttons are not
yet built.
Product decisions recorded 2026-11-24 and 2026-11-26 (§3); the open questions are in §13
and the rollout in §14.

**The sharing and folder model** (D30 to D41, decided 2026-12-07 and 2026-12-08) rewrites §6
(ownership and sharing), §7.2 to §7.4 (what an agent can do, and forks), §8.3 (share links) and
§11.7 (editing with the agent), and adds folders (§15), the migration of existing artifacts
(§16) and its phases (§14.1); §16.2 lists what changed. The sharing model is implemented
(#4747): the Control Plane's roles and migration (#4748, #4750), the agent side (#4751, #4763),
the sharing interfaces (#4752), the console's Share dialog (#4756) and the Artifacts page's
places with the new Edit and Fork (#4757). The mobile app's share panel and folders (§15) are
not yet built. §6.6 records the rules settled while building it.

**Revisions** (D45, D46, decided 2026-12-09): no link stays on one revision, and the owner and
editors restore an earlier revision as the new latest (§8.3, §11.4).

**Simpler actions** (D48, decided 2026-12-09): Edit with agent became New session, which always
opened a new web session; the session an artifact was created in moved to Details, and the
Artifacts page's row menu lost Revisions and its link to that session (§11.3, §11.5, §11.7).
**Open session** (D49, decided the same day) replaces New session: it returns the person to
their own last session on the artifact and starts a new one only when there is none (§11.7).

**Uploads** (D56, decided 2026-12-23): a person adds a file of any type to the Artifacts page
themselves, without an agent (§5.3, §11.5).

**Builds on:** [agent-authored-attachments.md](agent-authored-attachments.md) (`shareFile`
and the session snapshot), [source-cache-file-transfer.md](source-cache-file-transfer.md)
(the transfer bucket and its trust model),
[inbound-file-attachments.md](inbound-file-attachments.md) (the session files directory),
[session-visibility.md](session-visibility.md) (session audiences and the share-by-link
shape of §8), [webchat-mcp-apps.md](webchat-mcp-apps.md) (the console's sandboxed frame),
and [webchat-side-panels.md](webchat-side-panels.md) (the session dock).

## 1. Background and goals

Agents produce reports, dashboards, charts and documents. Today those reach a person in
one of two ways:

- As a file posted into the current conversation with `shareFile`. In the console it is
  an image card or a download chip; HTML is never rendered.
- As a file left in the session's `outputs/` directory, listed in the dock only while the
  daemon is online and the directory has not been reclaimed.

Neither gives the work an identity. There is no version history, no way to open an
interactive page in place, and no way to hand one revision to someone outside the
session.

An **artifact** is that identity: a deliverable the agent publishes, a person opens in
the console, the agent revises on request, and anyone with access can share.

**Goals**

1. An agent can publish a file or a directory as an artifact, then fetch, update, delete
   and share it.
2. An artifact may be an interactive page made of many files, not one inlined HTML file.
3. Inside a session, a person can always view and download its artifacts in the console.
4. An artifact can be shared as one link that always opens its latest revision, and the link can
   be turned off and on again; an earlier revision can be viewed and restored (D45, D46).
5. Artifacts outlive the session and the agent that made them, and have their own place
   in the console.

**Non-goals**

- Editing an artifact in the console. People view and download; changes go through the
  agent, which publishes a new revision. Restoring an earlier revision (D46) is the one change
  made in the console, and it publishes content that already exists.
- Artifacts with a backend. An artifact is static files: no server process, port or
  database.
- Building source in the browser. The agent has a full execution environment and builds
  before it publishes.
- Faithful rendering of office documents (see §9 for the alternative).
- An organization-wide switch that disables public sharing.

## 2. Concepts

| Layer           | What it is                                                                             | Owner and lifetime                                                      |
| --------------- | -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Workspace       | The code and data the agent works in (checkout, repositories)                          | Allocated per the agent's configuration and session; mutable; reclaimed |
| Session outputs | Working files a session produced (`files/<leaf>/outputs/`)                             | The session; reclaimed with its workspace (7 days by default)           |
| Artifact        | An explicitly published deliverable with revisions, rendered in the console, shareable | A person or the organization; kept until deleted                        |

- An **artifact** has a title, an owner, a list of people with access and a general access
  setting (§6), and may sit in a folder (§15). Its identity is not a file path.
- A **revision** is the complete content of one publication and never changes. Changing an
  artifact means appending a revision.
- **Outputs are the draft, the artifact is the publication.** The agent works in
  `outputs/`; publishing copies content into a revision; fetching puts a revision back into
  `outputs/` to keep working. Outputs stay a plain file list. Anything that must render,
  persist or be shared has to be published; nothing is published implicitly.
- **The workspace definition does not change.** It is where the work happens; an artifact
  is what leaves it.

### 2.1 Relation to `shareFile`

`shareFile` posts one workspace file into the current conversation: one file per call, no
destination argument, and HTML, SVG and scripts only ever as downloads. On a chat platform
it becomes that platform's own file message; with a transfer bucket the bytes are also kept
as the session's snapshot for the session's lifetime.

The two run side by side and `shareFile` does not change. `shareFile` delivers a file into
the conversation; the artifact tools register an openable, versioned deliverable. An agent
may do both for the same report. Whether `shareFile` should change is revisited once
artifacts exist.

## 3. Decisions

| #   | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | Interactive pages made of many files are supported                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| D2  | Artifacts require a wildcard content domain on a registrable domain of its own; without one the feature is off. The managed service provides one (§5.5, §12)                                                                                                                                                                                                                                                                                                                                                                                                      |
| D3  | An agent can always revise the artifacts it produced. **Superseded by D30 (2026-12-07)**                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| D4  | Inside a session, a person can always view and download its artifacts in the console. **Amended by D31:** as their role allows; an artifact of a shared session may be Restricted to one person (§6.2)                                                                                                                                                                                                                                                                                                                                                            |
| D5  | An artifact is shared as one link that follows its latest revision, or one revision as a link of its own (D27); a link's audience is `public` (anyone with the link) or `org` (signed-in members), and it can be turned off. **The `latest` link is superseded by D31:** it is the address of Anyone with the link (§8.3); revision links are superseded by D45                                                                                                                                                                                                   |
| D6  | An artifact link the agent writes anywhere opens through the console, after sign-in and the artifact's access check                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| D7  | A file uploaded to a chat platform belongs to that platform and is out of scope                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| D8  | Agents also get tools to delete, share and unshare                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| D9  | An artifact belongs to a person, not to the agent, and survives the agent's deletion; every revision records the agent that produced it                                                                                                                                                                                                                                                                                                                                                                                                                           |
| D10 | An artifact from a private session belongs to that person; one from a non-private session is visible to whoever can see that session, always within the organization. **Superseded by D31, D32 and D34**                                                                                                                                                                                                                                                                                                                                                          |
| D11 | A headless cron or hook makes artifacts private to the person who set it up; one with a target conversation follows that session's audience. **Superseded by D31 and D34** (§6.2)                                                                                                                                                                                                                                                                                                                                                                                 |
| D12 | Old revisions are kept for the session retention window; the latest revision is always kept, and so is every revision with a live link of its own. **Superseded by D45:** no link keeps a revision                                                                                                                                                                                                                                                                                                                                                                |
| D13 | Deletion is immediate and final                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| D14 | The console has a top-level Artifacts page                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| D15 | The first version added no rendering library; previews now use the libraries of [artifact-file-preview.md](artifact-file-preview.md), loaded only inside the content frame (§9)                                                                                                                                                                                                                                                                                                                                                                                   |
| D16 | The share page shows the artifact only; changing a link's audience keeps the link; a revision link stays on its revision. **"A revision link stays on its revision" is superseded by D45:** there are no revision links                                                                                                                                                                                                                                                                                                                                           |
| D17 | `shareFile` stays as it is                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| D18 | No organization-wide switch for public sharing                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| D19 | A revision may be appended from a session whose audience is narrower than the artifact's, by someone who may change the artifact (D28; since D30, an editor or the owner, §6.1); the person asking for it is responsible                                                                                                                                                                                                                                                                                                                                          |
| D20 | Artifact pages may make outbound requests; isolation comes from the content domain and the sandboxed frame (§5.5)                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| D21 | When a member leaves the organization, their artifacts pass to the organization owners                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| D22 | The viewer has three places: the right dock, the left conversation pane, and a standalone page; it opens on the side opposite the card (§11.2)                                                                                                                                                                                                                                                                                                                                                                                                                    |
| D23 | On desktop, the viewer opens by itself when the agent publishes in the session being watched. **Superseded by D52:** nothing opens the viewer by itself                                                                                                                                                                                                                                                                                                                                                                                                           |
| D24 | Rollout in five steps (§14)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| D25 | An update names the revision it was built on; one built on a superseded revision is refused, and the agent merges and publishes again (§5.6)                                                                                                                                                                                                                                                                                                                                                                                                                      |
| D26 | The content domain is served by the existing web service, which answers only the shim and its service worker on that domain; there is no separate artifact server. The console's viewer files reach a revision origin over its port, not from the web service                                                                                                                                                                                                                                                                                                     |
| D27 | Sharing gives the artifact's one latest link by default; sharing while viewing an older revision gives that revision's one link. Each link is copied at any time and switched between `org` and `public`; turning a link off and sharing again brings the same link back (2026-11-30, replaces one link per share). **The `latest` link is superseded by D31:** it is turned on and off through general access (§8.3); **revision links are superseded by D45**                                                                                                   |
| D28 | An update lands on the artifact only when the person behind the turn may change it: an organization member who can view it, or an organization owner. Another member's update becomes a fork, an artifact of their own that records its source; a non-member's or an unlinked sender's update fails; a cron or hook run counts as its creator. The original and its links are untouched (§7.4; 2026-11-30). **Superseded by D30 and D31:** an update from someone who is not an editor or the owner is refused, and nothing forks by itself (§7.4)                |
| D29 | The Artifacts page and the standalone page offer "Edit with agent" to someone who can view the artifact: it opens the producing agent on the latest revision, in the last session when the person may continue it, else in a new web session. On an older revision, or when the producing agent is deleted or unavailable to the person, it is Fork: a confirmation, then the fork is made and opened beside a chat session (§11.7; 2026-11-30). **Superseded by D30 and D31:** Edit with agent is for the owner and editors, with any agent they can use (§11.7) |
| D30 | (2026-12-07) An agent has no permissions of its own; when it changes an artifact, the permissions of the person who started the turn apply (§7.2)                                                                                                                                                                                                                                                                                                                                                                                                                 |
| D31 | (2026-12-08) The permission model discussed until then is set aside and sharing is designed from scratch the Google Docs way: one owner, a list of people with access, and one general access per file: Restricted, the organization, or Anyone with the link, the last two with a choice of role (§6)                                                                                                                                                                                                                                                            |
| D32 | (2026-12-08) An artifact or folder created in a channel conversation is owned by the person who created it; everyone else is a viewer (§6.2)                                                                                                                                                                                                                                                                                                                                                                                                                      |
| D33 | (2026-12-08) A chat identity not yet linked to an account is written `<im>:<uid>` and can be used once it is linked (§6.1)                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| D34 | (2026-12-08) General access gains the tier Anyone in the conversation, Viewer by default. A new artifact in a channel uses it to say "everyone else is a viewer", and its list holds only the owner (§6.2)                                                                                                                                                                                                                                                                                                                                                        |
| D35 | (2026-12-08) Folders follow Google Drive (§15)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| D36 | (2026-12-08) The person a turn acts as is its initiator; when that cannot be determined, it is found by walking back from the session's initiator (§7.3). A new artifact in a session whose audience is the agent's editors is owned the same way, is Restricted, and has the agent's editors as a group at Editor on its list (§6.2; settles P17)                                                                                                                                                                                                                |
| D37 | (2026-12-08) Reads are not bounded by the session's audience: an agent fetches and lists what the person it acts as can view, and the consequences are accepted (§7.3)                                                                                                                                                                                                                                                                                                                                                                                            |
| D38 | (2026-12-08) The new rules and the migration go live as each phase ships, with no switch; the interval in which nobody can yet grant Editor is accepted (§14.1)                                                                                                                                                                                                                                                                                                                                                                                                   |
| D39 | (2026-12-08) Organization owners look after a not-yet-linked owner's artifacts only with the rights that need no view; on a platform with no account linking, the gap is accepted for now (§6.2)                                                                                                                                                                                                                                                                                                                                                                  |
| D40 | (2026-12-08) Organization owners keep deleting any member's artifact as moderation, an exception to "only the owner deletes" (§6.3; settles P18)                                                                                                                                                                                                                                                                                                                                                                                                                  |
| D41 | (2026-12-08) When §7.3's walk reaches no person, the turn fails for artifacts, publishing a new one included, with a reason the agent passes on (settles P19)                                                                                                                                                                                                                                                                                                                                                                                                     |
| D42 | (2026-12-09) Editors never change who has access: only the owner changes the list and general access and turns links on, and there is no "Editors can change permissions and share" switch. A deliberate departure from Google, decided by the owner after trying the dialog; moving, renaming and Edit with agent stay with editors (§6.1)                                                                                                                                                                                                                       |
| D43 | (2026-12-09) There is no "Listed on the Artifacts page" switch: whoever has access sees the artifact on the Artifacts page, so an artifact whose general access is the organization is under Organization for every member (§6.2, §11.5); **where the page shows it is superseded by D47**                                                                                                                                                                                                                                                                        |
| D44 | (2026-12-09) General access is exactly one choice with one role, and changing it replaces the last. The organization and the conversation an artifact was made in are General access choices only, never rows on the list, and nothing is added to the list by itself; the list holds people and, from an `editors` session, that agent's editors (§6.1, §6.4, §16.1)                                                                                                                                                                                             |
| D45 | (2026-12-09) No link stays on one revision: sharing always shows the latest revision. Creating or turning on a revision link is refused, and a migration turned every revision link off, those made before D27 included. Revisions are kept to be viewed and restored, never shared on their own (§8.3); supersedes D5's and D27's revision links, D16's "a revision link stays on its revision" and D12's "every revision with a live link of its own"                                                                                                           |
| D46 | (2026-12-09) The owner and editors restore an earlier revision: a new latest revision whose content is that revision's, copied inside the bucket like the fork made at the click, with the latest revision as its base (§5.6, §11.4). Viewers still see every kept revision in the revision menu                                                                                                                                                                                                                                                                  |
| D47 | (2026-12-09) The Artifacts page has two places, My artifacts and Shared with me. Shared with me also holds what the organization tier gives a member and is not theirs, so where something is found does not depend on how it reached the person; their own organization-wide items stay in My artifacts. The list route keeps `place=org` for the organization tier alone, and an ownerless item names the organization (§11.5)                                                                                                                                  |
| D48 | (2026-12-09) The owner and editors get one action, New session: it always opens a new web session with the producing agent, or one they pick, its composer filled in, and never reopens a session (amends P12). The session an artifact was created in is provenance and moves to Details; the Artifacts page's row menu drops Revisions and Open session (§11.3, §11.5, §11.7). **The action is amended by D49:** it is Open session and returns to the person's own last session                                                                                |
| D49 | (2026-12-09) The owner and editors' one action is Open session, with the Sessions entry's icon. It returns the person to their own last session on the artifact: the web conversation of the newest revision they started, a task thread, sub-session or background work climbed to its conversation, while they own it and can continue it. Only with none does it start a new web session as D48's did. People expect to continue where they last worked on an artifact; there is no second action for a new session (amends D48 and P12; §11.7)                |
| D50 | (2026-12-09) Only the three sharing changes a person cannot undo themselves ask first: making an item Anyone with the link, transferring ownership, and removing yourself. Each asks in one sentence, in the console's standard confirmation dialog stacked over the Share dialog; narrowing general access and removing someone else apply at once. Decided by the owner after reviewing the dialog; replaces the notices §8.3 required before Anyone with the link (§6.4, §8.3)                                                                                 |
| D51 | (2026-12-09) Restore this revision applies at once, without a confirmation: every revision stays in the history, so the person can restore the one that was latest before. Only a change a person cannot undo themselves asks first, across the console (amends D46; §11.4)                                                                                                                                                                                                                                                                                       |
| D52 | (2026-12-09) The viewer never opens by itself: it opens when the person opens a card, and a new revision of the artifact it shows still moves it to that revision. Replaces D23 (§11.2, §11.4)                                                                                                                                                                                                                                                                                                                                                                    |
| D53 | (2026-12-10) General access is one effective choice. Without an override an item inherits its parent folder’s tier, role and conversation scope; only its owner can override it, including Restricted. Ancestor General access never adds another grant around an override. A real move clears the moved item’s setting, inheriting its destination or becoming Restricted at root; a same-parent move changes nothing. Named People with access and ownership keep their existing rules (§6.1, §6.2, §15, §16.1).                                                |
| D54 | (2026-12-10) Name the effective conversation in General access when the reader may see its metadata. New root artifacts and folders in a platform-confirmed open channel default to Anyone with the link · Viewer (superseded by D55); private, restricted and unknown conversations keep the existing scoped fallback. Platform facts, not model arguments or names, select the default. Owner overrides, folder inheritance and move resets take precedence; old records and later channel visibility changes do not silently change existing sharing (§6.2).   |
| D55 | (2026-12-11) Correct D54's confirmed open-channel default to Organization · Viewer, for both artifacts and folders across all covered platforms. No automatic anonymous link; explicit owner sharing, inheritance and move resets remain. New wire metadata safely falls back on an old CP, and new CPs interpret the old metadata as organization access. Historical default-vs-owner intent was not recorded, so existing links need owner review before remediation (§6.2).                                                                                    |
| D56 | (2026-12-23) A person can upload a file of any type from the Artifacts page, at My artifacts' top level or into a folder they can add to. The uploader owns it; in a folder it has no General access of its own and follows the folder (D53), at the top level it is Restricted. It uses the publish states, bucket, limits and clean-up of §5 and has no producing agent and no session, so Open session and Fork ask the person to pick an agent. No resumable upload, no folder upload, and no upload over an existing artifact (§5.3, §11.5, §11.7).          |
| D57 | (2026-12-25) The organization’s read-only Viewer role applies to artifacts and folders: a Viewer makes no write to them in the console or over the API, on their own items included, and an agent acting for them is refused the same; the agent still publishes and revises in their conversations (§6.1)                                                                                                                                                                                                                                                        |
| D58 | (2026-12-25) Uploading asks first where a file would be open to more people than its uploader may expect, since what others have already opened cannot be taken back (D51): into an Anyone with the link folder always, and into any place other people can open for a file named like a key or password file. The console asks; the CP does not refuse (§5.3, §11.5).                                                                                                                                                                                            |
| D59 | (2026-12-24) The Artifacts page opens on a third place, All artifacts, so what others share is seen without switching. It holds My artifacts' top level together with Shared with me; what is in the person's own folders is found by opening them, so nothing shows both beside its folder and in it. My artifacts and Shared with me stay as they are (amends D47; §11.5)                                                                                                                                                                                       |
| D60 | (2026-12-25) Whoever runs a deployment can close public access: to one artifact or folder, a block its owner cannot lift, or to all of them. A share page names a file that can run or unpack something, and where it comes from, before it is saved, and links to the deployment's abuse contact when one is set. Nothing is scanned for malware yet (§8.5).                                                                                                                                                                                                     |
| D61 | (2026-12-25) An agent never turns on Anyone with the link, whoever asks: a person does, in the Share dialog. An agent can be steered by text it reads, and a downloaded copy cannot be taken back. It still sets the other tiers, and what it publishes into a public folder or a public artifact is public at once. There is no approval card, since a runtime's tool approval can be off or answered by others. A person's own API key is outside this rule (§7.2, §7.3).                                                                                       |
| D62 | (2026-12-25) Whoever can talk to an agent's WeCom bot is taken to be inside the organization, since WeCom has no account linking. They get what General access gives the organization: the agent reads for them, and publishes a revision where that role is Editor. For an artifact they own, the agent also reads, revises and, once they approve it in the chat, changes General access. An entry on the list gives them nothing. On for every WeCom bot; an enterprise larger than the organization is accepted. Replaces D33 for WeCom (§7.2)                |

Also settled, with details in their sections: every file is read through a short-lived
presigned URL fetched by the console, and nothing in the bucket is publicly readable (§5.2);
the feature requires an object store and a content domain (§12); an agent's link pins its revision (§8.2); the conversation
behind Anyone in the conversation is recorded at creation (§6.2; before D34 the session's
audience was copied); an agent acts as the person who started the turn, not only on its own
artifacts (§7.2, D30); an over-limit publish is refused rather than evicting old content (§10.2);
a multi-file download is zipped in the browser (§8.1).

## 4. Data model

The Control Plane stores metadata only, never file bytes.

**Artifact**

| Field                                        | Meaning                                                                                                                                                                                                           |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`, `orgId`                                | Belongs to one organization                                                                                                                                                                                       |
| `title`                                      | Given at publication; may be renamed                                                                                                                                                                              |
| `ownerIdentity`                              | The owner as a namespaced identity, as `session_meta.ownerIdentity` (§6.1): `user:<id>` or `<im>:<uid>`; null means organization owners act as owner (D21)                                                        |
| `visibility`, audience scope                 | `private`, `org`, `external` with its recorded source scope, or `editors` with its agent. Replaced by general access and list entries at migration (§16) and unused after; the recorded source scope stays (§4.1) |
| `originSessionId`                            | The session it was created in; used for the back link only, and may dangle after a purge                                                                                                                          |
| `latestRevision`                             | Number of the newest ready revision; it only moves forward (§5.6)                                                                                                                                                 |
| `producedByAgentId`                          | The agent that created it, which Open session starts a new session with by default (§11.7); kept after revision 1 is pruned; null for a file a person uploaded (D56)                                              |
| `forkedFromArtifactId`, `forkedFromRevision` | For a fork, its source and the revision it was built on (§7.4); the source may since be gone                                                                                                                      |

**Revision**

| Field                                    | Meaning                                                                                                                                                                                                 |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `artifactId`, `number`                   | Numbered from 1 and increasing; a number can be skipped (§5.6)                                                                                                                                          |
| `state`                                  | `pending` while uploading, then `ready`, or `closed` if refused (§5.6)                                                                                                                                  |
| `baseRevision`                           | The revision an update was built on; null for revision 1 and a replacement; for a restore, the latest revision the person saw                                                                           |
| `manifest`                               | Entry path, and each file's relative path, SHA-256, size and media type                                                                                                                                 |
| `storageMode`, `storagePrefix`           | Where the bytes live (§5.2); every revision is `signed` today                                                                                                                                           |
| `producedByAgentId`, agent name snapshot | The producer; the snapshot keeps the name readable after the agent is deleted. For an upload (D56) the id is null and the name is the uploader's                                                        |
| `producedInSessionId`, `initiatedBy`     | The session and the identity that started the turn that published it; no session for a fork made at the click (§11.7), a restore (§11.4) or an upload (§5.3), whose initiator is the person who clicked |
| `createdAt`, `totalBytes`, `fileCount`   | For retention and limits                                                                                                                                                                                |

**Share**

The shape [session-visibility.md](session-visibility.md) §8 reserved for share-by-link:

| Field                                         | Meaning                                                                                                                                                                                          |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `artifactId`, `kind`                          | `latest`: follows the newest ready revision; `revision`: stayed on one revision, and every such row is off since D45. One row per artifact, kind and revision, live or off, under a unique index |
| `revisionNumber`                              | Set for a `revision` row; null for `latest`                                                                                                                                                      |
| `tokenHash`, `displayTail`                    | A random token stored encrypted through the CP's secrets provider (§8.3), so it can be shown again; the hash serves lookups                                                                      |
| `legacy`                                      | A link made before D27, whose token was never stored; a `revision` link, off since D45                                                                                                           |
| `audience`                                    | `public` or `org`                                                                                                                                                                                |
| `enabledByIdentity`, `createdAt`, `revokedAt` | Who last turned it on; `revokedAt` set means off. "Public" is the existence of a live `public` link, not a state on the artifact                                                                 |

Where the manifest is stored is open question P1.

### 4.1 Sharing and folders (D31 to D35)

The details are settled in the implementing changes; this is the shape.

- **The artifact row** keeps `ownerIdentity` (`user:<id>` or `<im>:<uid>`; null means
  organization owners act as owner). It gains the general access tier and its role, "listed on
  the Artifacts page", "editors can share", and `folderId`. The channel scope recorded at
  creation (`externalProvider`, `externalScopeId`) stays as provenance for scoped defaults;
  D55's organization-channel default keeps any recorded creation scope as well. D53 adds
  `generalAccessOverride` and materialized effective `generalAccessProvider`,
  `generalAccessScopeId`, and `generalAccessSourceId`; the existing tier and role fields now
  carry the effective choice. `false` means inherit, while an explicit Restricted is `true`. `visibility` and `editorsAgentId` are replaced by the new fields and
  list entries at migration (§16) and no longer used.
- **People with access** (a new table): each row is an object (an artifact or a folder), who,
  and a role. Who is an identity (`user:<id>`, `<im>:<uid>`) or a group (the whole
  organization, one channel scope, or one agent's editors; the last comes from migration and
  from an `editors` session, D36).
- **Folder** (a new table): owner, parent, name, and the same general access fields and channel
  scope as an artifact.
- **Links:** the existing `artifact_share` stays. The `latest` public row is the address of
  Anyone with the link; revision rows are all off (D45); a folder's public address is a new row of
  the same shape.
- **The decision:** one pure function gives a person's role on an object (the highest of §6.1's
  sources). It replaces the audience check and the session comparison used before D30; list queries use
  the same rule in SQL, and tests keep the two aligned; that test is an acceptance item of
  §14.1's phase 1.
- **Interfaces:** read and write an object's list and general access, and transfer ownership;
  create, rename, move and delete a folder; list by My artifacts, Shared with me and
  Organization, and by folder; a read-only interface for a folder's public page. Artifacts and
  folders share one set of sharing interfaces.
- **Compatibility:** the CP applies the new rules to every daemon and app version. The old
  `audience` field is still returned, derived from the new fields, and an old client that
  writes it is mapped to the matching tier. The agent tools' new parameters sit behind a new CP
  feature, and an older daemon does not offer them.
- **Settled in the implementing phases:** the role an old client's write of `org` maps to, and
  that the derived `audience` never reads narrower than the truth; what an organization owner's
  "turn off" on the public-links review page sets general access to; what deleting a folder does
  with its subfolders; which channels can be added to a list as a group, and whether the person
  adding one must be in it.

## 5. Storage and the byte path

### 5.1 What exists

- The browser already uploads to and downloads from the object store directly, through
  presigned URLs the CP signs; a download URL lives 30 minutes by default.
- The store's public origin is not the console's: a separate host in the Helm chart, a
  separate port on the console's host in the Compose HTTPS overlay.
- Every download GET is signed with `attachment` and `application/octet-stream`, so nothing
  renders on the bucket's origin
  ([source-cache-file-transfer.md](source-cache-file-transfer.md) §3).
- The bucket's CORS rule admits only the console origin.
- The `icon/` prefix, and only it, is publicly readable
  ([icon-uploads.md](icon-uploads.md)).
- Session snapshots are content-addressed, recorded in `session_file_snapshot`, and deleted
  by the CP once the session is purged.
- The console already has a sandboxed frame (the MCP App card): `srcdoc` with one inline
  HTML document, `allow-scripts allow-forms`, and a `<meta>` CSP. It withholds
  `allow-same-origin` because the console's sign-in state is in `localStorage`.

### 5.2 Storage

Every file is stored under its revision's prefix and its manifest path, and is read only
through a presigned GET the CP signs after the access check (§8.1). Nothing in the bucket
is publicly readable, its CORS rule still admits only the console origin, and the
`attachment` / `octet-stream` download signature is unchanged: bytes never render on the
bucket's origin. Each revision is a full copy; nothing is deduplicated across revisions.

Objects are tagged `ac-cache=live`, which no lifecycle rule collects; the CP deletes them
under §10, and when the organization is deleted. Keys are organization-scoped beside the
existing transfer keys:

```
<prefix>/src/<org>/artifact/<artifactId>/<revision>/<path>
```

Revoking access is immediate: no new URLs are signed, and signed ones expire within their
lifetime. A viewer who loses access stops getting URLs on their next open.

Artifact bytes are kept until deleted, unlike session snapshots. For an organization whose
daemons are self-hosted on a managed Control Plane, published deliverables therefore live
in the operator's bucket indefinitely; publishing is the explicit act that puts them there.

### 5.3 Publishing

1. The agent calls the publish tool with a path, a title and, for a directory, an entry
   file.
2. The daemon resolves the path with `shareFile`'s resolver and fence (the checkout or the
   session files directory; `.git`, escapes and symlink escapes refused), lists the files,
   checks §10.2's limits and §5.4's path rules, and hashes every file.
3. The daemon sends the manifest to the CP. The CP checks that the daemon is placed on the
   agent, that the session belongs to the agent, that the organization's limit is not
   reached and, for an update, that its base is still the latest revision (§5.6). It records
   a pending revision under the next number and returns one PUT per file, signed for its
   length and checksum.
4. The daemon uploads. A sandboxed agent's files travel over the existing shim channel; the
   pod holds no credentials.
5. The daemon reports completion. The CP checks every object against the manifest and, for
   an update, checks the base again while holding the artifact's row lock (§5.6). It then
   marks the revision ready and returns the artifact id, revision number and console link.

Bytes go daemon → bucket → browser; the CP only signs and records, as for every other
transfer. The publish, complete and fetch frames are advertised under a CP feature,
`artifacts-v1`, as `file-transfer-v2` is, so an older daemon offers no artifact tools and
an older CP refuses them cleanly. A retried publish carries the same idempotency key and gets the same revision
back rather than a second one.

**A person's upload (D56).** The browser takes the daemon's part, and everything after step 2 is
the same path: one pending revision, one signed PUT, one check, then ready.

1. The console refuses an empty file and one over the limit (§10.2) before it sends anything,
   then hashes the file.
2. `POST /orgs/:orgId/artifacts/uploads` names the file, its length and SHA-256, the folder and
   an idempotency key. The CP checks that the person can add to the folder (`AddTo`, §6.1 rule 10) and the limits, records a new artifact with a pending revision 1 of that one file, and
   signs its PUT. The answer's `generalAccess` is who will be able to open the file, with what its
   folder and the folders above give.
3. The browser PUTs the file straight to the private transfer bucket and shows its progress.
4. `POST /orgs/:orgId/artifacts/uploads/:artifactId/complete`, open only to the person who
   started it, checks the object against the manifest and marks the revision ready.

**Asking before a file is shared.** A file put in a folder is open to whoever the folder is open
to as soon as step 4 is done, so the console asks first where that can surprise. Into a folder that
is Anyone with the link, its own setting or an inherited one, it asks before any upload, and the
finished file's row says that anyone with the link can open it. Into any other place someone else
may open, it asks only for names keys and passwords are usually kept under (`.env`, `*.pem`,
`*.key`, `*.p12`, `id_rsa` and its siblings, `credentials*.json`); a folder inside another counts
as such a place, because the people the folders above name can open it too. The folder's answer says
that it is inside one (`nested`) without naming a folder the viewer cannot view. When the
folder turned public after the page read it, step 2's answer says so, and the console stops before
step 3 until the person goes on. These are questions in the console, not refusals by the CP.

The title is the file's name. The media type comes from the name's extension, by the table the
daemon uses, and from the browser only when the name says nothing; how a file is shown or
isolated follows from the type as for any artifact (§5.5, §9). Until step 4 the artifact is
neither listed nor readable, so a failed or abandoned upload leaves nothing in the list, and
§10.1 removes it. Trying again reuses the key, which is scoped to the organization and the
person, so a lost answer never makes a second artifact. There is no publishing daemon, so an
upload's revision is kept when an agent later publishes a newer one (§10.1).

### 5.4 Path rules

Manifest paths are relative POSIX paths. Absolute paths, `.` and `..` segments, `.git`
components, backslashes, NUL, and two paths that collide after Unicode normalization or
case folding are refused, as is a file inside another file's path. The entry must be one of the
paths. Empty files are not carried: a PUT is signed for its checksum and a positive length.

Paths under `__ac/` are reserved for the shim and the console's viewers on the content domain (§5.5) and
are refused.
Because each revision renders at the root of its own origin, root-relative references such
as `/assets/app.js` resolve inside the revision, and no build setting is required.

### 5.5 Where a page runs: the content domain

Non-HTML entries render in the console from bytes it fetched (§9): images from typed `blob:`
URLs, PDF likewise where the browser has a PDF viewer of its own, SVG from a `data:` URL,
Markdown and source as text. An HTML entry, single file or site, runs on the **content
domain**. So does a PDF on the phone layout or in a browser without a PDF viewer, and a DOCX,
a PPTX, a workbook or a delimited file everywhere: the console's own viewer page draws it there
([artifact-file-preview.md](artifact-file-preview.md) §7).

**The content domain.** A wildcard domain on a registrable domain of its own, for example
`*.example-usercontent.net`, never a subdomain of the console's site: a same-site host would
receive and could set the console site's cookies. The managed service's content domain is
also submitted to the Public Suffix List, so that every label under it is a separate site.
The CP refuses to enable artifacts with a content domain that is same-site with any origin
the deployment knows: the console, the CP and API host, the relay, the MCP host, the
identity provider and the object store. The content domain must be a DNS name under a public
suffix; an IP address, a single-label name or `localhost` is refused, since the Public
Suffix List cannot classify it.

Without a Public Suffix List entry, as on a self-hosted deployment, revisions are still
separate origins, so their storage, service workers and DOM stay apart; what they share is
the content domain's site, so one artifact could set a cookie the others receive. No
artifact feature uses cookies on the content domain.

**Who serves it.** The existing web service, behind a route of its own. The edge, not web,
decides what reaches a host: the console's route sends `/cp` (and, in Compose, `/relay`) to
other backends before web sees the request. So the content domain gets its own HTTPRoute in
the chart and its own site block in Compose, with web as the only backend; it is never added
to the console's route. Web's request proxy checks the `Host` first and covers every path on
the content domain, including `_next` and the icon paths its matcher skips today: it answers
only `/__ac/shim` and `/__ac/sw.js`, with their own strict headers and no cookies, and 404 for
everything else. The shim carries `frame-ancestors` naming the console's origin. The worker
script carries `Service-Worker-Allowed: /`, without which a script under `/__ac/` may only
control `/__ac/`. The identity provider's redirect URIs never include the content domain, so
a sign-in cannot complete on it even if a page were served by mistake.

**One origin per revision.** Revision `r` of artifact `a` renders at
`https://a<artifact id without dashes>r<r>.<content domain>/`, so two artifacts, or two
revisions of one artifact, never share an origin or its storage. The label is not secret:
access is decided when the console fetches the bytes, not by the origin.

**How a page loads.**

1. The console embeds `https://<label>.<content domain>/__ac/shim` in an iframe with
   `sandbox="allow-scripts allow-same-origin"`. `allow-same-origin` is what lets the shim
   register a service worker; it does not let the page read the console, which is cross-site.
   It does let the page frame other sites at their real origin, including the console under
   a top-level page that is the console, where a browser's storage partitioning decides
   whether that frame is signed in. So the console and the share pages refuse to be framed by
   anything but their own origin (`Content-Security-Policy: frame-ancestors 'self'`, with
   `X-Frame-Options: SAMEORIGIN` for older browsers). `allow-top-navigation`, `allow-popups`
   and `allow-forms` stay withheld.
2. The shim accepts messages only from the console's origin. It registers `/__ac/sw.js` with
   scope `/` and tells the console it is ready.
3. The console answers with a message port bound to the revision and the path to open. The
   shim hands the port to the worker and loads that path in a nested frame of the same origin
   once the worker acknowledges the port, so the first navigation never races it. Every
   request the nested frame makes for that origin, including navigations, goes to the worker,
   which asks the console for the path over the port. The worker leaves `/__ac/shim` and
   `/__ac/sw.js` to the network: a reload of the shim is itself in its scope. It asks the port
   for paths under `/__ac/viewer/`, the console's viewer files.
4. The console trusts nothing that arrives on the port: the shim, the worker and the
   artifact share one origin. It binds the port to the revision it embedded and answers only
   paths in that revision's manifest, fetching the bytes through their signed URLs, as for a
   download; the worker returns them typed by the manifest. Beside the manifest it answers its
   own viewer files under `/__ac/viewer/`, read from its own origin; every tab showing the
   revision answers them, since the worker asks whichever tab's port it holds.
   A navigation to a path that is not in the manifest returns the entry, so a single-page app
   with history routing works; any other missing path is a 404. The worker passes a `Range`
   header through, and the console answers it with a 206, taking the size from the manifest
   and capping an open-ended range so media streams in pieces. It must also answer an
   unranged request whole: Chromium opens media with `bytes=0-`, but WebKit's first requests
   carry no range.
5. The shim reports the nested frame's path. The console checks that it is a path outside
   `/__ac/` (a history route need not be in the manifest), coalesces rapid changes so a page
   cannot flood its history, and keeps it in its own URL, so back, forward and reload work.
6. A worker loses its ports when the browser stops it while idle, and a port whose console
   went away, after a reload or a closed tab, fails silently. So the worker drops a port once
   its shim is gone, gives each request a timeout and one retry, and when it holds no live
   port asks every shim of its origin for one (`clients.matchAll`, including uncontrolled
   clients). The console acknowledges a request as it starts answering it, so a large file
   fetched whole waits on a longer deadline instead of counting as a dead port. That shim asks the console, which issues a fresh port bound to the same revision.
   Any shim's port will do, because an origin is one revision.

Multi-page sites, relative and root-relative references, ES modules and `fetch` of local
files all work, because each revision is a whole origin.

**Opened directly.** The worker never answers a top-level navigation, and keeps no bytes, so
a content-domain address opened in its own tab falls through to the web service, which
answers 404, whether or not the browser partitions service workers. A worker cannot tell
which frame created a client: the fetch event for the shim's own navigation of the nested
frame carries no client id in any engine. So a foreign page that frames a content-domain
address is stopped by a header instead: every navigation response the worker builds carries
`Content-Security-Policy: frame-ancestors 'self' <console origin>`. With partitioned workers,
as all three engines ship them, that foreign frame finds no worker and gets the 404 anyway;
with partitioning off, the console's worker answered it, and only the header kept the page
out. No artifact page runs outside the console's frame.

**A browser without third-party service workers** gets the entry rendered as `srcdoc` in a
sandboxed frame, as in step 1, with a notice that the rest of the site cannot load in that
browser (only when the revision has more than one file, and not inside the mobile app's host page,
where the app shows its own), and download stays available. The shim tells the console when it has no
`navigator.serviceWorker` or registration fails, as where a browser or a policy turns service
workers off.

Pages may make outbound requests (D20); no CSP limits what a revision's own page loads, and
`frame-ancestors` is the only policy the worker adds to it. A viewer file is the exception: every
response under `/__ac/viewer/` carries a policy that admits only its own origin
([artifact-file-preview.md](artifact-file-preview.md) §7.3). With the console and share pages refusing foreign
framing, what that leaves open is limited to the artifact and its viewer:

| Risk                 | Description                                                                                                                                                |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Content exfiltration | A page steered by content the agent read, or a tampered third-party script, can send the artifact's own data, and what the viewer types into it, elsewhere |
| Viewer tracking      | A third party sees the viewer's IP address, browser and time of visit                                                                                      |
| Phishing             | A page can draw a fake sign-in form inside the console's frame or on a `public` share page, which makes it more credible than an ordinary phishing page    |
| Viewer resource use  | For example, a mining script                                                                                                                               |

These are accepted for the first version with two mitigations: a `public` share page
always frames the artifact with a "user-generated content" notice naming the source
organization, and organization owners can turn off and reset any public link and delete any
artifact (§6.3, D40).

### 5.6 Concurrent updates

People never edit an artifact's content; only an agent acting for its owner or an editor
appends to it (§7.2). Agents serve many sessions and people, though, so two sessions can fetch
the same revision, change it separately and publish. Revisions are immutable, so no bytes are
overwritten either way. What can be lost is a change: without a rule, the later revision
becomes the latest without the other session's work, and nobody is told. So an update
states what it was built on (D25).

**The rule.** A publish to an existing artifact carries one of two things:

- A **base revision**: the revision the agent fetched, or last published, and then changed.
  The publish is accepted only while that revision is still the latest.
- **Replace**: the content was not derived from the current revision and is meant to stand
  in for it, such as a report a cron job regenerates. No base is compared.

The CP checks twice:

| When                                             | Check                                                                                            | Why                                                       |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------ | --------------------------------------------------------- |
| At step 3, before any PUT is signed              | A base equals `latestRevision`                                                                   | A publish that is already stale uploads nothing           |
| At step 5, while holding the artifact's row lock | A base still equals `latestRevision`; a replacement finds no ready revision with a higher number | Two publishes that both passed step 3 cannot both succeed |

Of two concurrent updates, the one that completes first becomes the latest and the other is
refused. Revisions therefore become ready in number order, and `latestRevision` only moves
forward. A number is taken at step 3, under the same row lock, from a counter on the artifact
that removing a revision never lowers, which also gives each publish its own storage prefix. A publish that is refused at step 5, or abandoned, leaves
its number unused, so numbers can skip.

**What the refusal carries.** It names the rule and describes the revision that got there
first: its number, the agent that produced it and when. The CP holds both manifests, so it
also lists the paths added, changed and removed between the base and the latest, up to a
cap. If the base is no longer kept (§10.1), only the latest is described.

On the wire the refusal is an `error` reply whose `details.reason` is `stale-base`; the rest
of `details` is the protocol's `ArtifactStaleBase`: the base named, the latest revision's
number, producing agent id and name and creation time, and `changes`. A path is changed when
its SHA-256 differs. The cap is 50 paths across the three lists (`ARTIFACT_STALE_PATHS_MAX`),
filled added first, then changed, then removed, with a count of the paths left out. A
replacement refused at step 5 has no base, so it too describes only the latest. A base on an
artifact with no ready revision yet is refused as `not-found`.

**What the agent does.** It fetches the latest revision, reapplies its own change to it,
and publishes again with that revision as the base. A fetch lands in a directory of its own
per revision (§7.1), so it never replaces the files the agent was working on. If the person
wants their version to stand regardless, the agent publishes it as a replacement. Nothing
is merged automatically: content never reaches the CP, and the agent is the one that knows
what its change meant.

**Other races.**

- **Retries.** A replayed idempotency key is answered from the revision it recorded before
  any comparison, so retrying a publish that already succeeded returns that revision, not a
  refusal. The key names the base too: the same key with another base is an
  `idempotency-conflict`. A revision refused at step 5 is closed, its state `closed` and its
  key cleared, so publishing the same content again starts a new revision. A closed revision
  never opens, stops counting toward the organization total at once, and is removed with
  the other unfinished revisions (§10.1); a repeated completion of it is refused again.
- **Deletion.** Deleting an artifact wins over a publish still uploading to it: its
  completion finds no artifact and is refused. PUTs signed before the deletion can still
  land afterwards, so the deletion is recorded and the artifact's prefix is cleared once
  more after those URLs have expired.
- **Limits.** A pending revision's bytes count toward the organization total from step 3,
  so concurrent publishes cannot pass the limit together.
- **Title and sharing.** The title, the list and general access are changed by people; the
  last write wins.
- **Restore.** Restoring a revision (D46, §11.4) is an update whose base is the latest revision
  the person saw, checked at the start and at completion like an agent's: a publish that got there
  first refuses it as `stale-base`, and the console says which revision is now the latest.

**Compatibility.** The base and the replace mark travel in the publish frame behind a CP
feature of their own, `artifact-base-v1`, so a daemon sends them only to a CP that checks
them. A publish that carries neither is treated as a replacement, which is what a daemon
older than this rule sends.

**The object store takes no part.** Three of its mechanisms were considered and left out:

- _Bucket versioning_ versions one object at a time, while a revision is a set of files
  that must agree. It is also a switch on the whole bucket, which the Source Cache and file
  transfers share, and it turns every delete into a marker, which breaks D13.
- _Conditional writes_ would add nothing: every PUT is already signed for its length and
  checksum, under a prefix only that publish uses.
- _Server-side copies of unchanged files_ would save upload bandwidth, not correctness. It
  can be added later by having step 3 return PUTs only for the files that changed.

## 6. Ownership and sharing

This section was rewritten for D30 to D35 (2026-12-08). Sharing copies Google Docs, and
folders (§15) copy Google Drive's My Drive: one owner, one list and one general access, and an
agent is an app that acts for a person.

Until this rewrite, access was decided by an audience copied from the session at creation
(private, the organization, a channel's members, or an agent's editors), which could later only
be switched between private and the organization. Share links were a separate set of rules;
anyone who could view an artifact could have the agent change it, and an update from someone
who could not was saved as a fork by itself; and what an agent could reach was a comparison of
session audiences. Each rule held on its own, but together they were hard to explain, and there
was no way to group artifacts.

**Goals**

1. Replace those rules with a model most people already know: Google Docs' owner, roles, list
   and general access.
2. Copy what can be copied, without improving it. Only what this product has and Google does
   not is designed separately, and is marked as such (§6.5).
3. Add folders with the same model, behaving as Google Drive's folders do.
4. After migration, an existing artifact still allows as much as possible of what it allows
   today.

**Not in scope:** a trash, requesting access, shared drives and comments (§6.5 says what happens
instead and what adding each later costs).

### 6.1 The model

1. Each artifact has **one owner**: the person who started the turn that created it. Ownership
   can be transferred to someone on the list.
2. Everyone else has one of two roles: **Viewer** (view, download, make a copy) and **Editor**
   (also has the agent change the content, renames and moves; editors never share, D42).
3. **People with access:** a list of people, each entry with a role (and, from an `editors`
   session, that agent's editors, D36). A chat identity not yet linked to an account is written
   `<im>:<uid>`; it can be put on the list first and takes effect once linked. The organization
   and the conversation are General access choices, never list rows (D44).
4. **General access** is one of four: **Restricted** (only the people on the list), **Anyone in
   the conversation**, **the organization**, and **Anyone with the link**; the last three also
   pick Viewer or Editor.
5. Only the owner changes the list and general access, deletes and transfers ownership; editors
   never share (D42, which replaces Google's "Editors can change permissions and share").
6. **An agent is what a third-party app is in Google:** it acts as the person who started the
   turn, can do what that person can, and which agent is used makes no difference.
7. A new artifact belongs to the person who created it. One created in a channel conversation
   gets the general access "Anyone in the conversation · Viewer" by default, with only the owner
   on the list; one created in a private session is Restricted.
8. **A folder is like an artifact:** it has its own owner, list and general access, and uses the
   same share dialog.
9. An item without a General access override inherits its parent’s effective tier, role and
   conversation scope. Its owner may override that choice, including Restricted; the ancestors’
   General access then grants nothing on that item (D53). Named People with access and folder
   ownership still inherit independently.
10. Someone who can edit a folder can create in it, put things in, organize them and move them
    out. Whoever creates something owns it; the folder's owner does not become its owner, but can
    edit it.
11. A move needs rights at both ends: edit on what is moved, and edit on the destination folder.
    A real move clears the moved item’s General access setting and old public address, then
    inherits the destination’s choice; at root it becomes Restricted. Moving to the same parent
    is a no-op. Direct named entries and ownership stay; inherited named entries follow the new
    folder ancestry (D53).
12. Only the owner can delete their own things. A folder's editor can only move someone else's
    item out of the folder, and it goes back to its owner's top level.

Rules 1, 2, 4, 6 and 8 to 12 began with Google; D53 replaces General access inheritance and move reset semantics. Anyone in the conversation in rule 4, rule 7,
the second half of rule 3, and rule 5's editors who never share (D42) are this product's own.

**A person's role on an artifact** is the highest of: whether they are its owner; their own
entry on the list, or the entry of a group they belong to; what general access gives them; and
the named entries and ownership of each folder above it. General access is evaluated once,
using the item’s effective choice, never as a union of ancestor tiers.

| Can                                                                                              | Viewer | Editor | Owner |
| ------------------------------------------------------------------------------------------------ | ------ | ------ | ----- |
| View, download, see revisions, make a copy (Fork)                                                | ✔      | ✔      | ✔     |
| Have the agent publish a new revision (via Open session), restore a revision (D46), rename, move |        | ✔      | ✔     |
| Change the list and general access, turn links on (D42)                                          |        |        | ✔     |
| Delete, transfer ownership                                                                       |        |        | ✔     |

**The organization's own Viewer role** is a separate limit, checked before this table (D57). A
member with that role is read-only in the console, so every write route refuses them with 403,
whatever their role on the item, items they own included: uploading, forking, restoring,
renaming, moving, deleting, transferring, creating a folder, changing the list or general access,
and turning a link on, off or resetting it. They keep viewing, downloading and copying a link
that is already on. An agent acting for them (rule 6) is refused the same changes; what stays is
the conversation itself, in which the agent still publishes a new artifact and new revisions of
one they may edit.

An identity grants these rights only to a viewer whose identity set contains it, and an
identity set is only ever built for a signed-in member, so `<im>:<uid>` holds nothing until it
is linked ([session-visibility.md](session-visibility.md) §2). WeCom is the exception: D62 gives its
senders the organization's general access, and part of an owner's rights on what they own (§7.2).

### 6.2 General access

| Tier                       | Who can open it                                                                               | Role             | In Google?                    |
| -------------------------- | --------------------------------------------------------------------------------------------- | ---------------- | ----------------------------- |
| Restricted                 | Only the owner and the people on the list                                                     | None             | Yes                           |
| Anyone in the conversation | Current members of its effective conversation scope, inherited or chosen at creation          | Viewer or Editor | **No**, added by this product |
| The organization           | Any member of the organization, who finds it under Shared with me on the Artifacts page (D47) | Viewer or Editor | Yes ("your organization")     |
| Anyone with the link       | Anyone, without signing in                                                                    | Viewer or Editor | Yes                           |

**What Anyone in the conversation means exactly:**

- **The people in the effective conversation, not the session record.** A root item starts
  with its creation scope. An inheriting item uses the granting folder’s actual provider and
  scope, even when it was created in a different channel. Membership is decided live: someone who
  joins later can open it, someone who leaves cannot. Purging the session record does not affect
  it. This is exactly what today's channel-scoped audience (`external`) does; the tier only gives
  it a name.
- **Its role can be changed.** It is Viewer by default; when the owner makes it Editor, everyone
  in the channel can have the agent change the artifact.
- **It appears only on an artifact or folder that has such a conversation,** and cannot be
  pointed at another conversation.
- **People in the conversation who have not linked an account:** the tier goes by membership and
  does not list people. An unlinked person cannot be recognized before linking and sees nothing;
  once linked, and while still in the channel, the tier covers them as it covers everyone else.
  A WeCom sender gets nothing from this tier either (D62).

**Inheritance and overrides (D53).** The dialog shows exactly one General access value and,
for the owner, one selector. An inheriting item can show a short “Inherited from its folder”
note; there is no second tier row and no tier-ranking or “change it on the folder” guard for
General access. Choosing a tier or role is an explicit override, even when it equals the
inherited value. Restricted is an explicit choice, not an absence of a setting. Parent
changes flow through unconfigured descendants until an override; that includes role changes
and distinct conversations with the same provider name.

**Conversation names (D54, tracked in #4773).** The authenticated sharing DTO adds optional
`conversation.displayName`, resolved from the newest settled session metadata for the exact
organization, provider and effective scope. The reader must independently pass that scope's
current membership policy before its name is returned: being the artifact owner or having a
named file grant alone does not disclose a private channel name. Unknown names and non-chat
scopes retain the provider-specific conversation fallback. Web says “Anyone in #marketing”
(or the platform's group/space name) in the value, option, hint and public-sharing confirmation.
An inherited value uses the granting folder's effective scope, never its folder name or the
artifact's creation conversation. Public share responses do not contain this metadata.

Restricted stops General access; it does not remove the owner, direct named entries, named
entries inherited from folders, or a folder owner’s editing rights. These remain visible in
People with access. Only the actual owner can share, as determined by the permission DTO;
display names and email addresses do not establish the caller’s identity. Editors and viewers
read the same one effective value without a selector.

**Defaults for a new artifact at root:**

| Where it is created                                                                                                      | Owner                                                                       | General access                      | List                                                   |
| ------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------- | ----------------------------------- | ------------------------------------------------------ |
| A private session; a headless cron or hook                                                                               | The initiator (or the creator)                                              | Restricted                          | Only the owner                                         |
| A private/restricted channel session (one with a recorded channel scope)                                                 | The person who started the turn                                             | Anyone in the conversation · Viewer | Only the owner                                         |
| An organization session (visible to the whole organization, such as a channel without member sync)                       | The person who started the turn                                             | The organization · Viewer, listed   | Only the owner                                         |
| A session whose audience is the agent's editors (such as a conversation a person outside the organization opens by mail) | Found from the session's initiator (§7.3), typically that person's identity | Restricted                          | The owner, and the agent's editors as a group · Editor |
| The initiator is a chat user who has not linked an account                                                               | Their `<im>:<uid>`                                                          | As the three rows above             | Only the owner                                         |

**Confirmed open conversations (D54, corrected by D55 on 2026-12-11).** A new root artifact
or folder in a confirmed open conversation uses **Organization · Viewer**. Here an open
channel is open within its organization, not an instruction to publish anonymously. Only
members of the artifact's organization can read and sign files through this default. Creation
and publication never mint an anonymous token or return a `publicLink` for it. Anyone with
the link remains an explicit owner choice; a deliberately public parent still grants its
effective access to inheriting children. Origin scope is preserved where recorded.

The daemon reports optional `organizationConversation: true` in publish-begin/folder-create.
It is trusted metadata, never a model argument, rejected on append and ignored for
private/headless/notes sessions. A new CP also interprets the old `publicConversation: true`
as Organization Viewer. A new daemon never sends that old field: a pre-D55 CP strips the new
field and keeps its previous scoped/organization fallback, rather than creating an anonymous
link. Missing evidence retains the existing default. Upgrade all CP writers first; an old
daemon paired with an old CP still has the pre-correction behavior until that CP is replaced.
After the CP rollout, old and new daemons both use safe defaults. This is not a rewrite of
existing choices, and retries of earlier publications retain their recorded choice.

**Self-hosted upgrade note:** upgrading only the daemon does not correct other old daemons
still publishing through an old CP. Upgrade the CP to stop automatic anonymous defaults for
all writers. Keep accepting the legacy field until the minimum admitted daemon version
includes D55; remove it only when pre-D55 daemons are no longer supported or admitted.

The classifier reuses memory's `MemoryLayers.audienceOf` / `layerOfPlace`
(`packages/daemon/src/memory/layers.ts`) and the platform privacy ports, but **internal shared
memory alone is not enough to select this default**. A fresh channel-info result must also affirm
non-private access. Platforms that can prove open admission independently expose
`PlatformChannelInfo.publiclyJoinable`; this does not change their memory layer or membership
rules. Direct/group DMs and a platform's explicit private result always win.

The daemon resolves the origin's transport scope to an integration on the publishing agent;
missing or mismatched bindings fail closed. Known external/guest conversations veto this
default even if the provider reports open admission. Slack additionally requires both memory's
confirmed internal channel audience and a fresh `externalReason: null`. The sender's console
account link is a separate check: an unlinked sender may create an organization-readable item
when the channel evidence passes, with their platform identity as owner, but still cannot
fetch, edit or share existing items or enter existing folders. `session.visibility = external`
is the session's access classification, not proof that a Slack channel is private or externally
shared. Self-service channel joining and a channel name are not sufficient evidence.

Organization means the **AgentConnect organization owning the publishing agent**, not every
member of the platform workspace or room. This correction deliberately gives confirmed public
Telegram/Discord community rooms the same organization default as the other covered adapters,
when the agent's integration is bound and the conversation is not classified external. Their
open-admission evidence does not prove every sender is an organization member. A stranger who
is already allowed to invoke that agent may therefore create an organization-listed item owned
by their platform identity; that does not give the stranger organization read/edit authority.
The existing trigger authorization and external-conversation policy remain separate gates.

| Platform                                   | Positive evidence for the organization default                                                                                                            | Restricted/unknown cases                                                                                           |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Slack                                      | Memory confirms an internal open channel; `conversations.info` says non-private                                                                           | Private/MPIM/DM, shared or unconfirmed audience, failed metadata lookup                                            |
| Microsoft Teams                            | Standard channel in a Graph-confirmed public team, with memory's internal-audience proof                                                                  | Private/shared channel, group chat, unknown team/type                                                              |
| Mattermost                                 | Channel type `O`, with memory's internal-audience proof                                                                                                   | `P`, `D`, `G`, shared/unknown audience                                                                             |
| Telegram                                   | Bot API `getChat` confirms `supergroup`/`channel` with its public username, without join approval, protected content or direct-message mode               | Basic/private groups, DM, approval/protected/direct-message chats, API failure; never infer from the input handle  |
| Discord                                    | Discoverable guild with invites enabled, and effective `@everyone` View Channel + Read Message History on the actual channel and a public thread's parent | Private thread, restricted parent/channel, non-discoverable guild, missing role/permission metadata, fetch failure |
| Lark/Feishu                                | `getChat` confirms `group`, `public`, and not external                                                                                                    | Private/P2P/external/unknown chat type                                                                             |
| Google Chat                                | No sufficient public-admission evidence in the current space projection                                                                                   | Space type alone does not prove joinability; keep the existing fallback                                            |
| QQ, DingTalk, WeChat, WeCom, email, Linear | No sufficient open-admission/read evidence in their current channel-info projection                                                                       | Keep existing restricted/scoped/organization defaults; no guessed public access                                    |

Telegram's [channel model](https://core.telegram.org/api/channel) and
[Bot API ChatFullInfo](https://core.telegram.org/bots/api#chatfullinfo) supply the typed public
address and restrictions. Discord's [permission rules](https://github.com/discord/discord-api-docs/blob/main/developers/topics/permissions.mdx)
and [thread rules](https://github.com/discord/discord-api-docs/blob/main/developers/topics/threads.mdx)
require checking the actual channel and parent; an open server is insufficient. A non-discoverable
server with a separately circulated invite is deliberately not guessed public.

These are creation defaults, not a synchronization job. They do not reclassify existing records;
a later public/private channel transition affects newly created root items only. Previously
published items keep their explicit choice, including an owner's Restricted override, until
that owner changes it or a real move clears it. Folder changes continue to propagate only to
items with no override. The separate one-time nested-item migration is described in §16.1.
Mobile can read the same effective tier; consuming the optional name and inherited `linkPath`
requires a mobile display update outside this Web change.

**Historical anonymous defaults (D55).** There is no safe automatic remediation from the
persisted rows alone. Neither creation verdict is stored. `generalAccessOverride = true`
represents both a creation default and a later explicit choice. Automatic and deliberate links
use the same `createdByIdentity` / `enabledByIdentity`, kind and audience; reselecting Anyone
with the link can reuse that same live row. Timestamps do not prove intent. An artifact's
`originSessionId` may be purged and current session classification does not prove its earlier
channel state; folders have no origin-session column. Even a row consistent with automatic
creation may have been deliberately reaffirmed. The correction therefore changes no existing
links, including inherited descendants, and includes no revocation migration.

For an explicitly authorized, read-only impact review, select one organization and the actual
pre-D55 deployment window. Inventory artifact and folder sources created in that window with
effective `link` access and a live, non-legacy `latest/public` share. Report source IDs, owners,
creation/update times, roles and available origin metadata as **candidates, not proven automatic
shares**. Separately include inherited folders/artifacts whose `generalAccessSourceId` names
each candidate, regardless of their creation time. Compare their current parent chain so
Private/member-only overrides and independent public children are not mistaken for inherited
access. Count and report independently public descendants separately; never infer their intent
from the ancestor. Do not export tokens, token hashes, sealed tokens or file contents. Record
any missing origin and do not silently omit it from the candidate inventory. No production
audit is part of this change.

[Issue #4839](https://github.com/agentconnect-md/agentconnect/issues/4839) tracks the historical
impact review. The installation operator must establish the actual deployment window and
coordinate an explicitly authorized inventory before that issue can close; production exposure
has not been established by this change. The source owners must be notified through an
authorized support channel and decide which exact sources should change.

After that review, each source owner changes only their approved source IDs through the existing
owner-only General access UI/API, using Organization Viewer. An installation operator cannot
impersonate an owner; an unreachable owner needs a separately authorized support remedy, not a
database edit. That path revokes the source link and refreshes all
inheriting descendants while preserving explicit overrides, named grants and ownership. A
fresh read must confirm the reviewed setting and share are still current before the change;
concurrent owner edits require review again. Already-issued signed URLs retain their normal
expiry. The public-folder regression exercises propagation and token revocation, but does not
authorize applying that operation to historical data.

- A new artifact or folder placed in a folder inherits that folder’s General access instead
  of taking the session default. Notes retain their fixed sharing rules.
- In an organization session, Anyone in the conversation is the whole organization, the same as
  the organization tier, so the tier is not shown; in a private session it equals Restricted and
  is not shown either.
- When the card appears in a channel, colleagues can open it with a click; to change it, the
  owner must make the tier Editor or add a person as an editor.
- A `<im>:<uid>` owner, a WeCom one apart (D62), can do nothing before linking, and ownership takes
  effect by itself once they link. Until then organization owners look after their artifacts only with the rights that
  need no view: turning links off, transferring ownership and deleting (D39, D40); they do not
  open them, as they do not open a member's private session.
- **A platform with no account linking** (Telegram and Discord today,
  [session-visibility.md](session-visibility.md) §7): there a `<im>:<uid>` owner never takes
  effect, so nobody there can have the agent fetch or revise an existing artifact, and each
  request makes a new one. The gap is accepted until linking exists there (D39). WeCom has no
  linking either; there D62 gives the organization's general access, and ownership takes effect.
- **An `editors` session** (D36, settling P17): the owner is found from the session's initiator
  as for any turn, and is typically a person outside the organization who wrote in by mail,
  recorded as an identity that is not linked and looked after by organization owners as above.
  General access Restricted and the agent's editors as a group at Editor on the list keep the
  people who can read that conversation able to reach its artifacts; the owner confirmed this on
  2026-12-08.

**No "Listed on the Artifacts page" switch (D43).** Drive's difference within an organization
between "can be found in search" and "only people with the link" is not copied: whoever has
access sees the artifact on the Artifacts page, so the organization tier is always under
Organization.

**One exception: a meeting's notes** (2026-12-24, [google-meeting-service.md](google-meeting-service.md) §8.4). Their
general access is the organization · Viewer and **unlisted**: any member who has the link opens them, and no list, no
search and no folder shows them to a member who is not an organization owner or named on them. Reading as the organization
(§7.3) finds them absent, since otherwise any agent could look for them. The product sets this when the notes are
published; it is not a choice in the Share dialog and exists for no other artifact. It is stored as `listed: false` beside
the tier, a column that every other artifact has at its default.

**"Anyone with the link · Editor"** means here: an organization member with the link can edit;
someone outside the organization has no agent to use, so in practice can only view. A role
above Viewer belongs only to a signed-in member.

### 6.3 Who can do what

People act by the table in §6.1; agents act as the person who started the turn (§7.2).
Organization owners keep three roles of their own:

- **An artifact with no owner, and members who leave (D21):** as today, organization owners act
  as its owner, as a Workspace administrator takes over a departed user's files. When a member
  leaves the organization, their artifacts pass to the organization owners.
- **The public-links review page:** kept. It lists every artifact and folder whose general access
  is Anyone with the link, by its `latest` link (D45); an organization owner can turn them off and
  reset them, and cannot open private content through it.

- **Deleting as moderation (D40):** an organization owner can delete any member's artifact
  without opening it, as before this rewrite. This is a stated exception to "only the owner
  deletes" (rules 5 and 12), comparable to an administrator's powers in Google Workspace. It is
  also what keeps an organization at its size limit (§10.2) from depending on each owner to free
  space.

An organization owner sees no other member's Restricted artifact, as with private sessions.

### 6.4 The share dialog

```
Share "Q4 sales dashboard"
┌──────────────────────────────────────────────────────────────────┐
│ Add people or groups …                                [Viewer ▾] │
├──────────────────────────────────────────────────────────────────┤
│ People with access                                               │
│   Ana (you)                                                Owner │
│   Ben                                                   Editor ▾ │  ← menu: Viewer / Editor / Transfer ownership / Remove
│   slack:U04ABCD (not linked; takes effect once linked)  Viewer ▾ │
├──────────────────────────────────────────────────────────────────┤
│ General access                                                   │
│   Anyone in the conversation ▾  #launch members       [Viewer ▾] │  ← Restricted / Anyone in the conversation / Organization / Anyone with the link
│   (the last three pick Viewer / Editor on the right)             │
├──────────────────────────────────────────────────────────────────┤
│ [Copy link]                                                      │
└──────────────────────────────────────────────────────────────────┘
```

- It maps one to one onto Google's dialog: the list above, general access and its role below,
  with one extra tier, Anyone in the conversation. Artifacts and folders use the same dialog. It
  replaces today's private / organization switch and the current share dialog.
- **Who can be added to the list:** organization members, and chat users who have not linked yet,
  shown as `<im>:<uid>` with "takes effect once linked". The organization and the conversation
  are General access choices, not list rows (D44). People outside the organization cannot be
  added; they can only view through Anyone with the link.
- **Only the owner changes it (D42):** everyone else sees the dialog read-only, with Copy link.
- **Copy link:** with Restricted, Anyone in the conversation or the organization, it is the
  console address, which needs a sign-in; with Anyone with the link, it is the public share
  page's address, which does not. The public address can be reset (§6.5). Either opens the latest
  revision; the dialog lists no link to one revision (D45).
- **Transfer ownership:** only to an organization member already on the list; it takes effect at
  once, and the old owner becomes an editor.
- **What asks first (D50):** only the three changes a person cannot undo themselves, each in one
  sentence in the console's confirmation dialog stacked over this one: Anyone with the link
  ("Share with anyone who has the link?"), Transfer ownership ("Make Ben the owner?") and
  removing yourself ("Remove yourself?"). Narrowing general access and removing someone else
  apply at once, since the owner can put either back.
- On an item in a folder, inherited entries are shown greyed out with the folder they come from;
  trying to lower a named grant says "change it on the folder" (rule 9). General access is the
  single effective selector and may be overridden, including narrowed (D53).
- Someone without access who opens an address sees "No access" and who the owner is. There is no
  request-access button (§6.5).

### 6.5 Copied from Google, and different here

**What this product has and Google does not:**

| Here                                                                   | How it lands                                                                                                                                                                                                                                |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No comments                                                            | No Commenter role, only Viewer and Editor. Once there are comments, adding the role is one more value                                                                                                                                       |
| Content is created and changed by an agent                             | "Edit" means having the agent publish a new revision (§7.2)                                                                                                                                                                                 |
| Created in a conversation, often a shared channel                      | General access has one more tier, Anyone in the conversation (§6.2)                                                                                                                                                                         |
| People in chat with no linked account; people outside the organization | Unlinked people are written `<im>:<uid>`, can be on the list or be the owner, and take effect once linked. People outside the organization can only view through Anyone with the link                                                       |
| Revisions                                                              | The revision menu is unchanged, and viewers see it too. The owner and editors restore an earlier revision as the new latest (D46), as Google's version history does. There is no link to one revision (D45): a link always opens the latest |
| The public address and "Reset"                                         | Anyone with the link uses the existing `latest` public link, at the same address. Reset (a new address, the old one stops working) is kept                                                                                                  |
| The Fork button                                                        | It is Google's "Make a copy": anyone who can view may, the copy is theirs, and it is Restricted. "Someone else's update is saved as a fork by itself" is removed                                                                            |
| The Open session button                                                | This product's "Open to edit". For the owner and editors: their own last session on it, else a new one with the agent that first published it by default, or one they pick. "Fork only once the agent is deleted" is removed                |
| Artifacts with no owner, members who leave (D21)                       | Kept as today: organization owners act as owner, as a Workspace administrator takes over a departed user's files                                                                                                                            |
| The organization owners' public-links review page                      | Kept: it lists every artifact and folder whose general access is Anyone with the link; they can be turned off and reset, and private content cannot be opened through it                                                                    |
| Notes (the summaries a session files)                                  | Under their own rules, filed into the organization's Notes folder, which can only be viewed, and not moved out of it ([notes.md](notes.md) D12)                                                                                             |

**What Google has and this version does not copy** (each can be added later without rework):

| Not copied                                                                                                                                          | What happens instead                                                                                                                                             | Cost of adding it later |
| --------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------- |
| Trash                                                                                                                                               | Deletion stays final (D13). By rules 5 and 12 only the owner can delete; nobody can delete someone else's things, except organization owners as moderation (D40) | About 2 PRs             |
| Requesting access                                                                                                                                   | Someone without access sees "No access" and who the owner is, and asks them directly                                                                             | About 2 to 3 PRs        |
| A notification email on sharing                                                                                                                     | No notification                                                                                                                                                  | About 1 PR              |
| Shared drives                                                                                                                                       | Not built (§15)                                                                                                                                                  | A design of its own     |
| Sharing with an email that has no account, access expiry, blocking download and copy, a folder's "Limited access", shortcuts, stars, folder colours | Not built                                                                                                                                                        | Each added on its own   |

### 6.6 Settled while building

Rules the implementation settled where the sections above leave the detail open (#4747):

- **Anyone with the link needs the link.** A member who opens an artifact by its id has not
  presented the link, so the tier gives them nothing; the link is the share page's token.
  Otherwise every publicly linked artifact would be listed to every member.
- **A missing owner's stand-in is bounded by view (D21).** Organization owners act as owner of
  an artifact with no owner where they can view it, and are its only viewers when it is
  Restricted; an ownerless artifact of a channel they are not in stays out of their view. They
  delete and moderate links of any artifact without viewing it (D40).
- **The `latest` link follows general access.** Choosing Anyone with the link turns the
  `latest` link on as `public` at the address it had; leaving the tier turns it off, keeping an
  `org` link an older client made under the organization tier. Both directions decide under the
  artifact's row lock against general access as it stands, so racing changes agree.
- **Older clients:** the `audience` they read is derived and never narrower than the truth (a
  list naming anyone reads as `org`); an `audience` write of `org` is the organization as
  editors, `private` is Restricted; their `latest` link moves general access the same way. Since
  D44 a write replaces general access and adds nothing to the list; the `editors-can-share`
  routes stay for older clients, always off.
- **Transfer** goes to a member with an entry of their own; access through a group or a linked
  chat identity does not count as being on the list.
- **The Artifacts page's places:** My artifacts is what the person owns (and, for organization
  owners, the ownerless artifacts they stand in for); Shared with me is what reaches them
  through an entry naming them or a group they are in, Anyone in the conversation or the
  organization tier and is not theirs, never through a bare link (D47). The list route's
  `place=org` is the organization tier alone, which the page no longer shows as a place. All
  artifacts (`place=all`) is My artifacts' top level with Shared with me, and the page opens on
  it (D59).
- **Open session** stays offered when the producing agent is deleted or unavailable, with no
  agent named, so the person picks one for a new session; viewers get Fork.
- **A folder an agent creates** gets the defaults a new artifact gets in that kind of session
  (§6.2): this follows from D32, which treats artifacts and folders made in a conversation
  alike, rather than being a new decision. §15 already fixes the channel case (Anyone in the
  conversation · Viewer) and a console-made folder (Restricted).
- **Agent tools:** the daemon names the turn's initiator on every artifact tool; `shareArtifact`
  sets general access behind the CP feature `artifact-sharing-v1`, except Anyone with the link,
  which a person turns on in the console (D61). A revision link is refused as `revision-links-removed`
  (D45), and toward such a control plane the tool offers only `generalAccess`.

### 6.7 What the audit log records

Sharing and deleting an artifact cannot be read back from the artifact itself, least of all once it
is gone, so each change leaves an event in the organization's audit log.

| Event                    | When                                                                                                                                       |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `artifact_upload`        | A person's upload is complete (§5.3), with the general access it got                                                                       |
| `artifact_access_change` | General access or its role changed, with the values before and after; an entry was added, removed or given another role; the owner changed |
| `artifact_link_change`   | The item's own public link was turned on, turned off or reset                                                                              |
| `artifact_delete`        | An artifact or a folder was deleted, with the general access it had                                                                        |

Every event names the organization, the member, what they acted through (their own sign-in, an API
key, a token, or an agent, whose id and session it also names) and the item: its id, name, and for
an artifact the size and media type of its latest revision. It never holds content, a signed URL, a
link's address or any part of its token.

- One request can leave several events: Anyone with the link changes the general access and turns
  the link on. A move that changes the effective general access leaves the event a change would.
- A change to a folder is recorded on the folder, not on each item that inherits it or, when it is
  deleted, goes back to its owner's top level.
- Events are appended after the change, as the log's other route events are; a failed append is
  logged by the CP and does not undo the change.
- An agent's own publishing, downloads and anonymous reads of a link are not recorded.
- A block set or lifted by whoever runs the deployment (§8.5) is not recorded here yet, nor is the
  change to Restricted or the public link it turns off, since every event names a member and a block
  has none. A public link can therefore be turned on twice in the log with nothing between.

## 7. Agent tools

### 7.1 Six tools

| Tool    | Input                                                                                                                                              | Effect                                                                                                                                           |
| ------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Publish | Path (file or directory), title, entry file for a directory, optional artifact id; with an artifact id, the base revision or a replace mark (§5.6) | Creates an artifact, or appends a revision to the given one. Returns the id, revision number, console link and who can open it                   |
| Fetch   | Artifact id, optional revision                                                                                                                     | Puts that revision's files into a directory of its own under the session's `outputs/`, and returns its number and path                           |
| List    | None                                                                                                                                               | The artifacts the person who started the turn can see, with their latest revision                                                                |
| Delete  | Artifact id                                                                                                                                        | Deletes the artifact: every revision, its bytes and its shares                                                                                   |
| Share   | Artifact id; `generalAccess` (tier, role, listed)                                                                                                  | Changes the general access, never to Anyone with the link (D61), and returns the address to give (§7.2). A link to one revision is refused (D45) |
| Unshare | Artifact id, share id, optional reset                                                                                                              | Turns one link off                                                                                                                               |

Fetch is what lets an agent keep revising: workspaces are reclaimed, and the
stored copy is the reliable source. Each fetched revision gets its own directory,
`outputs/<title>-<id>-r<n>/` (the title made path-safe, the id's first eight characters,
then the revision number), so fetching a newer revision to merge with leaves the agent's
working files alone (§5.6). Fetching the same revision again replaces its directory once
every file has arrived. An update without a base or a replace mark is refused by the tool
before anything uploads, and the refusal of a stale base tells the agent which revision to
fetch, which files changed and that it publishes again with that revision as the base.

Share changes the artifact's general access; whoever it admits sees the latest revision. Toward a
control plane without general access, an older one, the tool still turns on the `latest` link or
a revision's link for organization members as that control plane offers them, never for the
public. Who may share is §7.2's table. Unshare with the reset option gives the link a new address and leaves it on (P7). List carries each
artifact's live link by id, kind, audience and the token's last characters, so the agent can
unshare a link someone pastes. Restoring an earlier revision is not an agent tool: a person does it
in the console (D46).

### 7.2 The agent acts as the person

Rewritten for D30 and D31 (2026-12-08). **Rule 6: an agent acts as the person who started the
turn.** A cron or hook run counts as its creator. The agent itself is on no list, and "only the
agent that first published it can change it" is removed: any agent the initiator can use is the
same.

| Tool                                                   | Needs the initiator to be                                                                           |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| `publishArtifact`, new                                 | Anyone. The new artifact is theirs, with the defaults of §6.2                                       |
| `publishArtifact`, appending a revision                | An editor or the owner                                                                              |
| `fetchArtifact`, `listArtifacts`                       | A viewer or more. The list is what they can see, no longer a comparison with the session's audience |
| `shareArtifact`, `unshareArtifact`                     | The owner (D42). They set general access, never Anyone with the link (D61), nor a fixed link (D45)  |
| `deleteArtifact`                                       | The owner                                                                                           |
| Publishing into a folder, creating and listing folders | Edit on that folder; the list is the folders they can see (§15)                                     |

- **When refused,** the agent says why, for example "You can only view it; to change it, its
  owner X has to give you edit access." Nothing is saved as a fork by itself any more.
- **Making an artifact public is a person's own act (D61).** Asked for Anyone with the link, or
  for a `public` link that is not on, the control plane answers `public-needs-person` with the
  artifact's console address, and the agent tells the person to turn it on in the Share dialog.
  The daemon refuses it too, since an older control plane would allow it. The rule covers the
  agent's tools: a script using an API key a person made acts as that person.
- **What a fetch lands is data.** The `fetchArtifact` result says that the title, the file names
  and the contents may have been written by others and are not instructions to follow. This lowers
  the risk of hidden instructions; it does not remove it (§7.3).
- **A turn started by a chat user who has not linked an account** can create (the artifact is
  their `<im>:<uid>`'s), and can neither read nor change anything that already exists until they
  link. WeCom is the exception.
- **A WeCom sender (D62)** acts with the organization's general access, and as the owner of what they
  own:

  | Effective general access, the item's own or its folder's | What the agent can do for them  |
  | -------------------------------------------------------- | ------------------------------- |
  | The organization, or Anyone with the link, as Viewer     | Read it                         |
  | The organization, or Anyone with the link, as Editor     | Read it, publish a new revision |
  | Restricted, or Anyone in the conversation                | Nothing                         |
  - **An artifact they own,** such as one they had the agent make: the agent reads it, publishes
    revisions and changes its general access for them, whatever that access is now. The owner
    recorded on the artifact must be the same `wecom:<BotID>:<uid>`, so the same person under
    another bot is not the owner. Owning a folder gives nothing on what is in it.
  - **They approve a change of general access in the chat first.** A card names the artifact and the
    change, from what to what; only its owner can answer it, whatever the runtime's or the agent's own
    approval mode is. The control plane refuses the change as `needs-approval` until the daemon sends
    it again with the general access the owner approved it away from, so one that moved meanwhile is
    refused too. The call returns while the card waits, and the result follows as a message. A
    refusal, no answer within 10 minutes, or a card that cannot be shown changes nothing, and the
    agent says so. Someone who is not the owner is refused before any card. Reading and revising need
    no approval.
  - An entry on the list of people gives them nothing. No agent tool changes that list, for a member
    either.
  - Listing shows what they own and what reading as the organization finds (§7.3); an unlisted
    artifact opens by its link or id and stays out of the list. Notes still change only through their own run.
  - Anyone with the link stays refused (D61). They have no console, so the agent says plainly that it
    cannot be done from WeCom, and does not send them to the Share dialog.
  - Sharing an artifact they do not own is refused. Turning a link on or off by itself, deleting,
    transferring, moving and using an existing folder are refused for its owner too.
  - The control plane decides it, from the bot and the sender's id the daemon names for the turn:
    the bot must be an active WeCom integration of that agent, and the organization is the agent's.
    Nothing the message or the model says counts. A turn whose person is found by §7.3's walk
    instead gets nothing from D62.
  - What they create or revise is recorded under `wecom:<BotID>:<uid>`. Before D62 the control plane
    had no identity for a WeCom sender, so publishing a new artifact was refused too.
  - They have no console account, so a console link does not open for them: the agent sends the
    content or the file.
  - An outside contact gets nothing from D62
    ([wecom-integration.md](wecom-integration.md) §7 says which ones can be told apart).

- The publish result still tells the agent who can open the artifact now, for it to pass on; it
  says so explicitly when the artifact, or a folder it is in, is Anyone with the link.
- The concurrency rule for appending a revision (§5.6) is unchanged.

Fetch is where this boundary ends: once fetched, the files are ordinary workspace files, and the
agent can `shareFile` them into any conversation it is in. That is accepted, as for every other
file the agent can read; the person asking is responsible (D19).

### 7.3 Whose authority

Every tool acts with the authority of one person, under §6.1 (D30, D36). People and agents
follow one rule set, so nothing a person may not do becomes possible by asking the agent. This
matches **What people can do in chat** ([product-conventions.md](../product-conventions.md)):
console permissions apply only where the product can tell who someone is.

**Which person (D36).**

1. The turn's initiator, as the daemon records it: the person whose message started the turn.
   When other people's messages are folded into a running turn, the recorded initiator still
   stands (see the known risks below).
2. When a turn has no initiator that can be determined, such as a delegated task, an approved
   proposal's run, an agent-to-agent call, a coordinator's batch of reports, or a tool call
   between turns: the person who started the session. When that session was itself started by
   another session or agent, as a delegated task or an agent-to-agent call is, the walk continues
   to that session's initiator, upward until it reaches a person.
3. A session a cron or hook started has the trigger's creator as its initiator.

The person found may be a member, a not-yet-linked `<im>:<uid>`, or someone outside the
organization; each holds exactly what §6.1 gives that identity.

The walk reaches no person in three cases: a trigger whose creator was removed (its
`createdByUserId` is cleared), the run of a schedule that has since been deleted, and a chain
that passes through a session already purged. Such a turn fails for artifacts: every artifact
tool, publishing a new artifact included, is refused with a reason the agent passes on (D41,
settling P19).

**Reading as the organization.** `artifact/fetch` and `artifact/list` take `as: 'organization'`, behind
`artifact-organization-read-v1`. Such a read has no person: it finds the artifacts whose general access is
the organization or anyone with the link, a folder's passed on included, and any other one reads as absent, also when
the list of people names it to everyone. It exists for a session that anyone may ask, outsiders included, as in a call
([google-meeting-service.md](google-meeting-service.md) §8.5); that session's daemon decides when to use it. An unlisted
artifact (§6.2) reads as absent too.

**Known risks, accepted (D36, D37):**

- **Reads follow the person, not the session's audience.** In a session other people can see,
  such as a channel, the agent can fetch the person's Restricted artifacts into the session's
  outputs, quote them in its reply, and list the titles and links of everything the person can
  view. The artifact, its card and its link stay restricted, but fetched files are ordinary
  workspace files (D19): what lands in the session's outputs or in the reply is seen by everyone
  who can see the session.
- **Any agent holds the person's whole artifact authority for the turn:** reading everything they
  can view, deleting what they own, opening what they own to the organization. Making it public is
  the exception (D61). Unlike a Google third-party app, whose scopes the user grants, there is no
  grant step.
- **A folded message runs with the recorded initiator's rights,** so a viewer's request folded
  into an editor's running turn is carried out with the editor's rights, or the reverse.
- **Hidden instructions:** an agent steered by instructions hidden in content it read could
  publish, delete or share within the organization without the person noticing. It cannot make an
  artifact public (D61), but while an artifact, or the folder it publishes into, is Anyone with
  the link, such a publish is public at once. These rules do not prevent that. If it becomes
  necessary, the tools can go through the existing tool approval (allow / approve / block); the
  first version does not.

### 7.4 Forks

Rewritten for D30 and D31 (2026-12-08). A fork is Google's "Make a copy": anyone who can view an
artifact may make one, the copy belongs to them, and it is Restricted. It records
`forkedFromArtifactId` and `forkedFromRevision`; nothing else carries over: no links, no other
revisions. The Fork button makes one at the click (§11.7).

"Someone else's update is saved as a fork by itself" (D28) is removed: an update from someone
who is not an editor or the owner is refused, and the agent says why (§7.2). Forks that already
exist are ordinary artifacts (§16).

## 8. Opening and sharing

The links people receive are always console addresses. Signed store URLs are fetched only
by the console itself, after the access check.

### 8.1 In a session

- Each publication leaves a card in the conversation; opening it opens the viewer (§11).
- Every open asks the CP to check the person's role on the artifact (§6.1), then hands out
  byte addresses.
  The bytes are in the bucket, so an artifact opens while the daemon is offline.
- A multi-file revision's addresses are signed in one request for up to 200 manifest paths,
  member or share link alike, and reused until shortly before they expire; one file whose
  address expired or was refused is signed again alone
  ([mobile-artifacts.md](mobile-artifacts.md) S2). So a page already open keeps loading the
  revision's files for up to a signed URL's lifetime (30 minutes by default) after its link
  is turned off or its access narrowed; the next open is refused at once.
- A single file downloads as itself; a multi-file revision is fetched by manifest and
  zipped in the browser.

### 8.2 Links the agent writes

The publish tool returns a console deep link pinned to that revision
(`/<org slug>/artifacts/<id>?revision=<n>`). The agent puts it in
its reply; on a chat platform, publishing itself posts nothing.

Opening it requires sign-in and the artifact's access check, then behaves like opening it
in the console. If that revision has aged out it opens the latest one with a notice; if a
newer one exists the viewer offers to switch.

### 8.3 Share links

Rewritten for D31 (2026-12-08): the `latest` link is now general access. Since D45 (2026-12-09)
it is the only link: no link stays on one revision.

- **Anyone with the link is the `latest` link.** An artifact has at most one live `latest` link,
  which opens the newest ready revision at the time it is opened. It is live while the
  artifact's general access is Anyone with the link, with that tier's role, and it keeps the
  address an existing public `latest` link already had. Copy link gives this public address
  under Anyone with the link and the console address under every other tier (§6.4). An inherited
  public choice uses the granting folder’s token with `?artifact=<id>` or `?folder=<id>`; it
  creates no independent link. A public folder also lists and opens an explicitly public child
  through that child's own live public source. Every intermediate folder must independently
  qualify as public; a Restricted, organization or conversation override blocks traversal.
  Listing, reads and file signing check the same current links and path. A real move revokes
  the moved item’s standalone links and removes access through its former folder’s token.
- **No link to one revision (D45).** Revisions are viewed and restored (§11.4), never shared on
  their own. Asking for a revision's link is refused: 410 `ARTIFACT_REVISION_LINKS_REMOVED` from
  `createArtifactShare`, `revision-links-removed` to an agent, and to a daemon older than D27 that
  names no kind. A migration turned every revision link off, those made before D27 included; their
  addresses answer 410 `ARTIFACT_SHARE_REVOKED`, so a holder sees "This link has been revoked", and
  so does one an older control plane turned on afterwards. The share dialog and the public-links
  review no longer list them.
- **`org` `latest` links made before D31** keep their address and keep working (§16); the share
  dialog no longer makes one.
- `public`: anyone with the link. It is served by a read-only route outside every
  organization path (the `/orgs/:orgId` subtree answers non-members 404, so public reads
  cannot live there), returns the latest revision only, and sends `X-Robots-Tag: noindex`.
- `org`: sign-in, then an organization membership check, then the same page.
- The share page shows the artifact: title, content, download, and "Latest revision". It shows
  no session, conversation or workspace.
- **Off and on.** Turning a link off stops it at once (410) for every new read; a page already
  open keeps the addresses it was given until they expire (§8.1). Choosing Anyone with the link
  again brings back the same address.
- **Reset link** (P7). The owner, and organization owners from the public-links review page
  (§6.3), can reset a link: it gets a new address at once, the old address answers 410, and the
  link keeps its audience. Agents reset through Unshare's reset option, with the same authority.
- **Who moves a `latest` link.** A live `latest` link shows each revision as soon as it is
  ready, and only the owner and editors add revisions (§6.1, §7.2), a restore included (D46). The
  publish result and the conversation card say when the artifact, or a folder it is in, is Anyone
  with the link, so the agent and the people in the session can see what became public.
- Before an artifact or a folder becomes Anyone with the link, the Share dialog asks once, in one
  sentence: "Share with anyone who has the link? They won't need to sign in." Since D50
  (2026-12-09) it no longer adds that downloaded copies cannot be recalled or that holders see
  each later revision; the tier's own line already says who can open it.
- Someone viewing a public share may also be signed in to the console, so HTML runs on the
  content domain on the share page too (§5.5).
- **The token.** A token is random, as before, and is stored encrypted through the CP's secrets
  provider beside its peppered hash, which serves lookups. The database alone reveals no link;
  the database together with the provider's key reveals every live link, the cost the owner
  accepted on 2026-11-30 for links that can be copied at any time. Share ids are not secret
  and protect nothing. Rotating the provider's key re-wraps tokens and keeps every address.
  Turning a link on and off keeps its row and token; a reset (P7) writes a new token on the
  same row and leaves the link on.

### 8.4 Files uploaded to a chat platform

Once an agent uploads a file to Slack or another platform with `shareFile` or
`sendMessage`, that copy is the platform's: its access, retention and revocation are out
of scope.

### 8.5 What whoever runs the deployment controls

Added by D60 (2026-12-25). A public link is hosted under the deployment's own name, so its operator
needs a way to act on one that does not go through the organization that made it.

- **Blocking one share.** `PUT /api/v1/internal/artifact-public-access`, with the bearer
  `ARTIFACTS_MODERATION_TOKEN` (at least 32 characters; unset, the route does not exist), takes
  `{ "target": …, "blocked": true }`. The target is `{ "link": … }`, the address as a reader reports
  it, or `{ "orgId", "artifactId" }` or `{ "orgId", "folderId" }`. An address that is off or that a
  reset replaced still finds its object, and a folder address with `?artifact=` or `?folder=` names
  that artifact or subfolder alone. The answer names the object, its organization and `blockedAt`, never its content.
- **What a block does.** `publicBlockedAt` on the artifact or folder closes every public read at
  once: its own link answers 410, and it and what is under it disappear from any public folder above.
  A live public link is turned off, and Anyone with the link becomes Restricted, also when it came from
  a folder above. The same happens when a blocked item later moves into a public folder. Choosing
  Anyone with the link again is refused with 403 `ARTIFACT_PUBLIC_BLOCKED`, or `share-forbidden` to an
  agent. New revisions stay blocked. People with access, the conversation and the organization keep
  what they had.
- **Limits of a block.** It holds for that object: an artifact inside a blocked folder that has a
  public link of its own stays open, and so does a new artifact or a fork with the same content. The owner of a
  blocked folder can still make an artifact in it public, or move it out.
- **No audit event yet.** The CP logs each block and lift with the object's id and `publicBlockedAt`
  keeps the time of a current block, but the organization's audit log shows neither (§6.7).
- **Lifting it** (`"blocked": false`) turns nothing on by itself; the owner chooses again, and the
  link has the address it had.
- **Turning public links off** for the installation: `ARTIFACTS_PUBLIC_LINKS=off`. No public link
  opens and none is turned on (403 `ARTIFACT_PUBLIC_DISABLED`). Stored choices stay as they are, so
  the console still shows them, and links open again once the switch is back on. A switch per
  organization does not exist yet.
- **Reporting.** `ABUSE_REPORT_URL` on the web service, an `https:` or `mailto:` address, puts
  "Report abuse" in the banner of every share page. A `mailto:` message starts with the page's address.
  Unset, there is no link.
- **Risky files.** Before a share page saves a program, installer, script, disk image, shortcut,
  Office file with macros or archive, it names each such file and its type and says that it comes from
  the organization's people and agents, not from the site (`web/src/lib/risky-download.ts`). The
  scripts of a multi-file site are not named. The type is read from the file name alone, and nothing
  is scanned.

## 9. Types and rendering

The entry file's type decides how a revision opens. The first version uses only the
browser and components the console already has:

| Entry                       | Opens as                     | With                                                                                       |
| --------------------------- | ---------------------------- | ------------------------------------------------------------------------------------------ |
| HTML (single or multi-file) | A running page               | The content domain (§5.5)                                                                  |
| Markdown                    | A rendered document          | The console's existing Markdown component                                                  |
| Image, SVG                  | An image                     | `<img>` (SVG loaded as an image runs no script)                                            |
| PDF                         | An embedded document         | The browser's PDF viewer on a desktop that has one; pdf.js on the content domain elsewhere |
| DOCX                        | An approximate document      | docx-preview on the content domain, under a notice that it is approximate                  |
| PPTX                        | Approximate slides           | `@jvmr/pptx-to-html` on the content domain, sanitized, under the same notice               |
| XLSX, XLS, ODS              | A read-only table            | SheetJS on the content domain, one tab a sheet                                             |
| CSV, TSV                    | A table, or its source       | The same table, with a switch to highlighted source                                        |
| Code, plain text, JSON      | Highlighted source           | The console's existing highlighter                                                         |
| Anything else (archives)    | Name and size, with download | Nothing                                                                                    |

- **Office and delimited files open in viewers of the console's own**, on the content domain.
  A DOCX counts as a document, a PPTX as slides, and a workbook, CSV or TSV as a spreadsheet
  in the Artifacts page's type filter. A DOCX or PPTX preview is approximate and says so, with
  Download beside it; a table shows values, number formats, merged cells and fills, and says
  when it shows only part of a sheet ([artifact-file-preview.md](artifact-file-preview.md) §4,
  §5.1). An agent publishes the original, and no conversion is asked of it.
- **Local images a Markdown entry references** are loaded from the revision's files and shown
  from `blob:` URLs (`data:` for SVG).
- **Mobile** is mobile web reading: full-screen view and download. Some mobile browsers do
  not embed PDFs, so the phone layout, and any browser without a PDF viewer, opens a PDF with
  pdf.js ([artifact-file-preview.md](artifact-file-preview.md) §4.1).

## 10. Retention and limits

### 10.1 Retention

| Case                               | Rule                                                                                                             |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| The artifact                       | Never expires on its own; kept until deleted                                                                     |
| An older revision                  | Removed once older than the publishing daemon's `sessions.retention` (default: 90 days; see P3)                  |
| The latest revision                | Always kept                                                                                                      |
| A revision with a link             | No link keeps a revision (D45); a `latest` link protects nothing extra, since the latest revision is always kept |
| A revision that never became ready | Removed once its upload URLs have expired, plus a grace period; refused or abandoned alike                       |
| The session is purged              | No effect                                                                                                        |
| The agent is deleted               | No effect                                                                                                        |
| Deletion                           | Removes every revision, its bytes and its shares at once; not recoverable                                        |

The CP deletes the objects first and the rows second, so a failed delete is retried, as for
session snapshots. A deletion is the exception that keeps D13 immediate: it removes the
artifact's rows at once, so its reads answer 404 and its share links answer 404
`ARTIFACT_SHARE_NOT_FOUND` like a link that never existed, and records every revision's
object keys in a deletion record that stays until the objects are gone. The keys are deleted
right away, retried until a sweep succeeds, and deleted once more after the upload URL
lifetime plus a grace period (§5.6); only then is the record dropped.

An older revision ages from its creation against the `sessions.retention` (the console's
"Expire sessions") the CP delivers to the daemon that published it. Per-session and
per-organization history windows are ignored, and `never` keeps every revision (P3). Each
revision records the publishing daemon and its value at publish. The CP reads the daemon's
current value and falls back to the recorded one once the daemon is removed, as a retired pool
member is; a revision with neither, as an upload is, is kept. The deletion reaper starts each tick, every five
minutes, with a retention pass over at most 100 revisions. It decides each one again under the
artifact's row lock, swaps the revision row for a deletion record in one transaction and sweeps
the objects as for a deletion; the record goes once they are gone. Revision links, all off since
D45, stay with their rows and answer 410 until the artifact is deleted. A console link pinned to a
removed revision opens the latest one (§8.2). A restored revision (D46) records the daemon and
retention of the revision it restores, so it ages as that one does; the source is not held while it
is copied, and a source removed meanwhile fails the restore as not found. Deleting an organization records every artifact of it for the reaper in the
transaction that deletes the organization, so its links stop at once and the objects follow.

A revision that never became ready, pending or closed, ages from the last time PUTs were signed
for it (`uploadsSignedAt`), at begin or when a replay re-signs them, not from its creation. The
same tick removes up to 100 whose last signing is older than the upload URL lifetime plus the
300-second grace, decided again under the artifact's row lock and swapped for a deletion record
the same way. Those URLs have already expired, so one successful sweep is the last. A completion
or replay that arrives afterwards is refused as `not-found`. An artifact whose only revisions were
removed this way never had a ready revision, was never listed or readable, and is removed with
the last of them.

### 10.2 Limits

- A revision holds at most 200 files and 200 MB (`ARTIFACT_MAX_FILES`, `ARTIFACT_MAX_BYTES` in
  the protocol package). The daemon checks both before it uploads anything, and the CP checks
  them again at step 3, refusing with `revision-limit` and the rule (`files` or `bytes`) and
  its limit. A deployment's per-file transfer cap can be lower and is refused as `too-large`.
  An upload (§5.3) is one file held to the same limits, and is one PUT, so a deployment that
  caps a single part lower caps the upload there too.
- A manifest file may carry the role `recording`: a meeting's call audio in its notes
  ([meeting-notetaker.md](meeting-notetaker.md) §6), or audio an agent publishes from the
  meeting service ([google-meeting-service.md](google-meeting-service.md) §7.3). The 200 MB sum
  leaves it out; it still counts as one of the 200 files and toward the organization's total
  below, and the transfer cap still bounds it. In a meeting's notes the CP accepts it once,
  beside the Markdown entry ([notes.md](notes.md) §5). Elsewhere a revision may hold several,
  each an audio file, when the deployment has the meeting service, the publishing agent has the
  Google Meeting integration, and the entry is a Markdown or HTML document without a role; the document links
  to them and never embeds them. The CP then advertises `artifact-recordings-v1`. Any other
  `recording` is refused as `notes-format`. Toward such a CP the daemon offers `publishArtifact`
  a `recordings` argument naming audio files of the published directory; it gives them the role,
  leaves them out of its own 200 MB check, and holds each to the transfer cap. `fetchArtifact`
  downloads them there too, and an update keeps the recordings of its base revision that are
  still in the directory, so a fetched copy published again does not lose them; an update that
  leaves them out says so. Elsewhere, and in a notes run, a fetch leaves recordings out.
- An organization may have a total artifact size: the bytes of every ready and pending
  revision it holds. A publish that would pass it is refused at step 3 with `org-limit`,
  the limit and the bytes in use; nothing old is evicted. The check runs under a lock per
  organization, so concurrent publishes cannot pass it together (§5.6). A pending revision
  counts until it becomes ready or is removed (§10.1); one closed at completion stops
  counting when it is closed. A person's upload (§5.3) counts for only 5 minutes after its PUT
  was signed, so one nobody finishes does not hold the organization's storage. Each one is
  held to the total again, under the same lock, when it completes or is signed again, and is
  refused with `org-limit` if it no longer fits.
- No total is set by default. It is the `artifactBytesLimit` field of the organization's
  policy, which the managed service delivers per plan
  ([org-session-policy.md](org-session-policy.md)); an operator can deliver one the same way.
  `ARTIFACTS_DEFAULT_ORG_BYTES` on the Control Plane is the total of every organization whose own
  is null or absent, so an organization that should have more needs a number of its own. Unset,
  the default, leaves them without one. An organization already above a total that is set later
  keeps and can open everything it has; it cannot add anything until it is below the total.
- A person may have 20 unfinished uploads in an organization, and an organization 200. An
  unfinished upload is one started and neither completed nor removed yet (§10.1). Past either cap
  a new one is refused with 429 `ARTIFACT_UPLOADS_PENDING`.
- A person may start 120 uploads a minute, and start and finish 240 together. One client address
  (an IPv6 one by its /64) may read share links (§8.3) 600 times a minute, of which 120 may be
  the call that signs many files at once. Past them the answer is 429 `ARTIFACT_RATE_LIMITED`
  with `retry-after`; the console waits that long and goes on with the upload. The counts are
  kept in each Control Plane replica's memory, as the MCP endpoint's are. The client address is
  read with `TRUSTED_PROXY_HOPS`: left at 0 behind a proxy, every reader counts as one.

## 11. Console

### 11.1 The card in a conversation

- Every publication leaves a card: type icon, title, revision number, size, and Open and
  Download.
- A card is pinned to its revision. An artifact revised three times leaves three cards, so
  the conversation is its history.
- An older card shows "newer revision available"; a deleted artifact shows "deleted"; a
  viewer without access sees "no access".
- The card appears on the session page of webchat and chat-platform sessions alike. On the
  chat platform itself there is only the link the agent wrote.

### 11.2 Where the viewer opens

The session page has a resizable right dock (Sessions, Files, Git, PR, Tasks); a
coordinator's task opens as a thread in the dock; the workspace file viewer takes over the
left conversation pane.

The viewer has three places, and opens opposite the card so the conversation in progress
keeps its composer:

| The card is in                                            | The viewer opens in                   | Why                                                                   |
| --------------------------------------------------------- | ------------------------------------- | --------------------------------------------------------------------- |
| The main conversation on the left                         | The dock's Artifacts tab on the right | View and keep asking for changes                                      |
| A task thread in the dock on the right                    | The left conversation pane            | The task stays in the dock; this is where the file viewer opens today |
| A phone, an agent's link, the Artifacts page, Full screen | A standalone page                     | A phone has no dock                                                   |

- The viewer's state is in the URL, so "this revision of this artifact" is a link that
  survives a reload.
- Without an open viewer the Artifacts tab lists the artifacts this session published or
  updated, with a link to the Artifacts page. With no artifact and no open viewer, the tab
  is gone.
- The viewer opens only when the person opens a card (D52). A card that arrives for the
  artifact the viewer already shows is left to §11.4.

### 11.3 The viewer

- Header: back to the list, title, revision menu, Share, Download, Full screen.
- Rename in place, for those allowed: a pencil beside the title (shown on hover where there is
  a pointer, always on a phone) turns the title into an input, as does a click on the title.
  Enter or leaving the input saves, Escape cancels, and an empty title is not saved. On the
  phone the app bar's title renames the same way. A session page renames its title the same
  way, where an empty title restores the automatic one (session-concept.md §1.2).
- More menu: delete, for those allowed.
- Info line: the producing agent, or "Uploaded by" and the person for an upload (D56), who can open it, the update time. Who can open it is the
  general access tier in the Share dialog's words, or a wider one a folder above gives (§6.1
  rule 9), never the old `audience` field. No live link is named beside it: a live link always
  follows the tier (§8.3), so naming it again only repeats the tier (2026-12-09).
- The standalone page is laid out like a session's, as the notes page is (notes.md §7.3): one
  header bar with breadcrumbs, a fork's source as a chip, the producing agent's card, Open session
  (§11.7), the revision menu, Details, Share and Download, borderless as the session header's.
  The breadcrumbs are the way back to the list: the place it is listed under (My artifacts when
  the person owns its folder, or the artifact itself at the top level, else Shared with me,
  §11.5), then the folders down to its own as the folder's path gives them (§15), each linking
  to its list, then the title. A folder the person cannot view is not named, so an artifact in
  one shows only its place. With two or more folders only the artifact's own stays a link; the
  ones above it fold into one "…" menu, as on the Artifacts page (§11.5), so a deep folder cannot
  crowd out the title. The path is set smaller than the title and gives way first when the bar
  is narrow; the title truncates last (2026-12-14).
  Details holds the info line: first, Created in, a link to the session the artifact was created
  in while that session exists and the person can open it (`getArtifact`'s
  `originSessionVisible`); then who can open it, as on the info line, the update time, and the
  producing agent when the console does not know it. Where an artifact was made is provenance,
  so it lives here and not among the actions (D48). The body runs edge to edge below the bar,
  with no card. On the phone the app bar carries the title.
  An artifact that is notes opens here as the notes page, with its source conversation or meeting
  beside it for whoever may read that, and with these breadcrumbs and Details (notes.md §7.3).
- Share dialog: §6.4's dialog, the same for an artifact and a folder; it lists no link to one
  revision (D45).

### 11.4 Switching revisions

- The revision menu lists every retained revision with its time and producing agent.
- While the latest revision is shown and the agent publishes another, the viewer moves to
  it with a notice.
- A deliberately chosen older revision stays put and only notes that a newer one exists.
- The standalone page follows the same way when a refresh reads a newer revision.
- **Restore this revision (D46).** On an older revision the notice offers the owner and editors
  "Restore this revision"; viewers see the revision and View latest only. It asks nothing, since
  every revision stays in the history (D51): it publishes a new latest revision whose content is
  the shown one's, copied inside the bucket as the fork made at the click is (§11.7): no bytes
  pass through the CP and no agent takes part. It is checked against the manifest before it is
  ready, holds the organization total, and records the restored revision's producing agent as its
  producer and the person as `initiatedBy`. Its base is the latest revision the person saw, so a
  publish that got there first refuses it and the console says which revision is now the latest
  (§5.6). A restore carries an idempotency key, kept for a retry until one lands, so a repeated
  click returns the same revision. Afterwards the viewer shows the new latest revision.
  It is not offered on notes, which only their notes run revises.
- **On the wire.** `POST /orgs/:orgId/artifacts/:artifactId/revisions/:number/restore`
  (`restoreArtifactRevision`) with `baseRevision` and `idempotencyKey`; the reads carry
  `permissions.restore`. It answers `getArtifact`'s body and `restoredRevision`; 403
  `ARTIFACT_RESTORE_FORBIDDEN` to a viewer, 404 to anyone who cannot view the artifact, 409
  `ARTIFACT_STALE_BASE`, `ARTIFACT_ORG_LIMIT`, `ARTIFACT_RESTORE_LATEST` or
  `ARTIFACT_IDEMPOTENCY_CONFLICT`, and 503 `ARTIFACT_RESTORE_COPY_FAILED` to retry with the same
  key.

### 11.5 The Artifacts page

- The Artifacts page is My Drive (§15). It has no side rail: the first breadcrumb above the list
  picks one of three places: **All artifacts**, where the page opens (the other two together, my
  own at their top level; D59), **My artifacts** (the folder tree I own and my top-level
  artifacts) and **Shared with me** (what I do not own and am on the list of, a conversation or
  group I am in can see, or the whole organization can see; D47). Organization owners also pick
  **Public links** there, the publicly shared links they moderate.
- A place's top level and a folder share one location bar above the list (2026-12-09): the
  breadcrumbs, then New folder and Upload at its end, with the agent and type
  filters in the row below, so opening a folder only lengthens the breadcrumbs. At the top level
  the place is the only crumb and opens the place menu; in a folder it links back to the top
  level. On the phone the filter sheet picks the place.
- The location bar's path (2026-12-14): the place, with a caret that always opens the place menu,
  then the open folder's ancestors, then the open folder. With two or more ancestors only the
  parent stays a link and the rest fold into one "…" menu, so a deep folder keeps the bar on one
  line. The open folder's name opens its actions menu, so the bar needs no separate "⋯" button.
- Upload (D56) is offered where New folder is: at All or My artifacts' top level and in a folder the
  person can add to. It takes one or more files of any type and sends them one at a time to the
  place it was clicked in. A list above the artifacts shows each file's progress, then a link to
  the artifact, or why it failed, with Try again where that can help. The list stays while the
  person moves between folders and goes when they leave the page; leaving does not make a broken
  entry, since an artifact appears only once it is complete. A file going where anyone with the
  link can open it asks first, and so does one named like a key or password file going where other
  people can (D58, §5.3).
- Columns: title, producing agent (a dash for an upload), owner, last update, size. There is no Type column
  (2026-12-14): the tile before the title shows the kind's icon in the kind's color on a tint of
  it, folders in their own color, and the type filter uses the same colors, so the kind reads at
  a glance and the title gets the width. On the dark theme the icon color is lightened, since
  the darker kinds would not read on a dark tile. The agent shows its mark as in the Sessions list, and
  each person their avatar as in the Share dialog; an ownerless item names the organization,
  with its icon. There is no Shared column (2026-12-09): who can open an item is the Share
  dialog's to show.
- Filters: by agent and by type, each a searchable menu; they work inside a folder as well.
- Row actions: open, Open session or Fork (§11.7), share, move, rename, delete, each for those
  allowed (§6.1). Since 2026-12-09 (D48) there is no Revisions item, since the viewer's revision
  menu lists them (§11.4), and no item for the originating session: the link back to it is
  Details' Created in (§11.3). Open session (D49) goes to the person's own last session instead.

### 11.6 Screens and states for design

| Screen                  | Where                                               | States                                                                                                                                                                                                                                                                    |
| ----------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Artifact card           | The main conversation; a task thread in the dock    | Latest; newer revision available; deleted; no access; icons for page, document, slides, spreadsheet, image, PDF, code and other file; phone width                                                                                                                         |
| Artifacts tab list      | The right dock                                      | With content; link to the Artifacts page                                                                                                                                                                                                                                  |
| Viewer in the dock      | The right dock                                      | Header and info line; revision menu open; More menu; how the actions collapse at the dock's 380px minimum                                                                                                                                                                 |
| Viewer in the left pane | The left pane, task thread kept in the dock         | As above, wide                                                                                                                                                                                                                                                            |
| Viewer body             | Both of the above and the standalone page           | Page (sandboxed frame); Markdown; image; PDF; DOCX and PPTX under their notice; a table, with the source switch for CSV and TSV; source; download-only file; loading; the states of §11.8                                                                                 |
| Viewer notices          | As above                                            | "Updated to vN"; viewing an older revision with a newer one available, with Restore this revision for the owner and editors; a restore refused because a newer revision got there first; zipping a multi-file download                                                    |
| Standalone page         | An agent's link, Full screen, phone, Artifacts page | Desktop and phone; no access; revision aged out so the latest opened; deleted                                                                                                                                                                                             |
| Share dialog            | The viewer; the Artifacts page; a folder            | The list with its role menus and an unlinked `<im>:<uid>` entry; the four general access tiers and their role; inherited entries greyed out with their folder; transfer ownership; copying; not allowed to share; the three one-sentence confirmations on top of it (D50) |
| Share page              | `public` and `org` links                            | Artifact, "Latest revision", title and download; the user-generated-content banner with the source organization; revoked link, which is also what a revision link answers (D45); an `org` link opened by a non-member                                                     |
| Artifacts page          | The console's main navigation                       | List and filters; empty; row actions; delete confirmation stating it is final; phone                                                                                                                                                                                      |

### 11.7 Editing with the agent

The owner asked for this on 2026-11-30 (D29), and it was rewritten for D30 and D31 on
2026-12-08, simplified on 2026-12-09 (D48) and given back its session the same day (D49). The
button sits on each row of the Artifacts page and in the standalone page's header, with the same
label and icon in both; the in-session viewer does not need it.

- **Who sees which button.** Open session is this product's "Open to edit": it is for the owner
  and editors. It has the `messages-square` icon, the Sessions entry's in the sidebar. With no
  session to return to it starts one with the agent that first published the artifact by
  default, and the person can pick another agent they can use, since any agent acts as them
  (§7.2). "Fork only once the producing agent is deleted" is removed: with that agent deleted or
  unavailable to the person, they pick another, as they do for an upload, which has no agent
  (D56, `edit.reason` `no-agent`). A viewer gets Fork, Google's "Make a copy"
  (§7.4). On an older revision it is Fork for everyone, since an update always builds on the
  latest revision (§5.6). Someone who cannot view the artifact sees neither. The CP sends with
  each artifact whether the person may edit, fork or neither, so the console does not restate
  §6.1.
- **Back to the person's own session (D49).** People expect to continue where they last worked
  on an artifact. The CP walks the artifact's ready revisions, newest first, and takes the first
  whose `initiatedBy` is one of the person's identities and whose `producedInSessionId` leads to
  a session they can continue: a `webchat` session with a conversation, its content not purged,
  owned by them, whose agent they may still use. A task thread, a sub-session or background work
  (`taskParentSessionId`, `parentSessionId`, a background coordinate) is climbed to the top-level
  conversation it belongs to, and the same checks apply there, so an artifact an agent published
  from a task the person started returns them to their conversation. That conversation may be
  with another agent than the producing one. The console opens it with the artifact beside it
  and leaves its composer as it is. Someone else's session, a channel or thread on a chat
  platform, and a purged or deleted conversation are never returned to; it never posts through
  the bot into a channel or thread. From D48 until D49 the button always started a new session;
  before D48 it looked only at the latest revision and never climbed from a task.
- **A new session**, when there is none to return to, opens with the composer filled in, not
  sent, naming the artifact and its latest revision. The console builds the text from the
  artifact id and revision number, never from free text in a link or from the title as an
  instruction, so the person adds what to change; the agent fetches the latest revision and
  publishes with it as the base (§5.6, §7.1).
- **Fork.** A confirmation says a copy will be made. On confirming, the fork is made at once,
  before any agent turn: a new artifact whose revision 1 is the revision shown, recording its
  source (§7.4). Its files are copied inside the bucket, so the bytes never pass through the CP
  and no agent has to fetch and republish them (P14). The copy goes through the publish states:
  a pending revision, the copies, a check against the manifest, then ready. The organization
  limit is checked under its lock first, a copy that never finishes is cleaned up like an
  unfinished publish (§10.1), the source revision is held against retention while it is copied
  (a deletion still wins at once, D13, and the fork fails), and the copies carry the
  `ac-cache=live` tag. Each click carries an idempotency key, so a repeated click returns the
  same fork. A fork made this way has no publishing session or daemon (§4). It belongs to the
  person who clicked and is Restricted (§7.4). It records the source's producing agent as its
  producer, or the agent the person picks when there is none (D56), or that one was deleted or is
  unavailable to them (P15), and opens beside a chat session with it.
- **Not on share pages.** A share page offers no Fork (P13); the button lives only on the
  Artifacts page and the standalone page.

**On the wire.** `getArtifact`, `listArtifacts` and `listSessionArtifacts` carry `edit` for the
latest revision: `action` (`edit`, `fork` or `none`), the default `agentId` (null when the
person must pick one) and, for `edit`, `session`: the conversation to return to as `id` and
`conversationId`, or null to start a new one. It was always null from D48 to D49 and has the
shape it had before D48, so the mobile app's design reads it unchanged
([mobile-artifacts.md](mobile-artifacts.md)). A session can come with no default agent, when
the person's own conversation is with another agent than a deleted or unavailable producer.
The console turns Edit into Fork for an older revision itself, from `latestRevision`. Using an
agent is `resource.view` on it, as minting a webchat token is. The fork is
`POST /orgs/:orgId/artifacts/:artifactId/forks` with the revision shown, an `agentId` when one
must be picked, and an idempotency key scoped to the person. Its revision 1 records no session,
no daemon and so no retention, as §10.1 keeps a revision with neither; a pending fork holds its
source revision against the retention pass, and completion fails once the source is gone.

### 11.8 When an artifact does not open

A read that opens an artifact (the artifact, its revision, a file's signed URL, the file itself) can
fail for a reason that passes or for one that does not. The console tells them apart, on the
artifact and notes pages, in the in-session viewer and on share pages:

| What happened                                                                                                                                      | What the console shows                                                                  |
| -------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| It passes: no answer from the network or none in 30 seconds, 408, 429 or 5xx from the CP or the store, or a signed URL the store refuses (expired) | The loading state, while it tries again; after the limit, the reason with **Try again** |
| It does not: deleted or no access (404, which the CP answers alike for both), 401 or 403, any other refusal, a file missing from the store (404)   | What is the matter, at once, with no further request                                    |
| The file came but cannot be drawn: an unsupported type, a preview that failed, a damaged image                                                     | That, at once, with Download                                                            |

- **The pauses grow**: 1, 2, 4, 8, 15, 30 and 30 seconds, each spread by 20% so consoles that failed
  together do not return together. That is at most eight requests for each read, and no new one two
  minutes after the first failure.
- **A tab nobody looks at asks for nothing.** Showing it again, or the network returning, tries at
  once and starts the series over, also after the limit, but never within two seconds of a failure.
- **A page or preview in a frame** has its entry read beside the frame. Until that read works no
  frame is shown, so a lost request never looks like a broken file, and the viewer's deadline to
  draw it starts once the bytes are there.
- **An embedder** (the mobile host page) hears of a failure at once and offers its own way to try
  again, as before.

**Not ready is not told apart from gone.** An artifact whose first revision is still uploading and a
pending revision both answer the same 404 as a deleted one. The console does not meet this in normal
use: a revision becomes ready only after the CP has checked every object in the store, and an agent
gets its link, and the conversation its card, after that. If an address is ever given out earlier,
the smallest change is a `code` of `ARTIFACT_NOT_READY` on that 404, sent only to someone who could
view the artifact once it is ready, which the console would then wait out like a 503.

## 12. Deployment requirements

Artifacts are offered only when the deployment has both a transfer bucket and a content
domain. The CP advertises `artifacts-v1` to daemons, and the runtime configuration tells the
console the content domain, only then; otherwise agents get no artifact tools and the
console shows no artifact surfaces. `shareFile` and session files are unaffected either way.

The off state is a product choice: non-HTML entries and the `srcdoc` fallback need no content
domain, but artifacts are offered whole or not at all. Turning artifacts off, or removing the
content domain, keeps what was published: retention, deletion and organization-deletion
cleanup keep running, and the artifacts come back when a content domain is configured again.
A deployment that had step-1 artifacts loses them at step 2 unless it adds a content domain,
which the release notes say. Local development and CI use a wildcard name that resolves to
the loopback address with a locally trusted certificate.

| Deployment                         | What the operator provides                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Managed service                    | Provided: a wildcard content domain on its own registrable domain, on the Public Suffix List                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Helm chart                         | `artifacts.contentDomain`; DNS and a wildcard certificate for it; the chart renders a separate HTTPRoute for the wildcard host with web as its only backend, as it does for the MCP host                                                                                                                                                                                                                                                                                                                                                       |
| Compose                            | The content-domain variable (`ARTIFACTS_CONTENT_DOMAIN`) and a site block of its own on port 443, since revision origins carry no port; DNS and a wildcard certificate for it. With a public domain, Caddy obtains a wildcard certificate only through a DNS challenge, so the operator configures their DNS provider for it. The LAN overlay (`compose.logto.https.yaml`, `tls internal`) can serve a wildcard name from Caddy's internal CA when the LAN resolves it; on an IP address or single-label host it cannot, and artifacts are off |
| Any deployment                     | A transfer bucket ([source-cache-file-transfer.md](source-cache-file-transfer.md)); nothing in it becomes public. The CP signs artifact PUTs and GETs and deletes and, for a fork made at the click (§11.7), copies objects (CopyObject) under `src/*/artifact/`, so its credentials need there the rights that document's §7 lists for `src/*/transfer/`                                                                                                                                                                                      |
| Behind an edge with bot challenges | No challenge on the content domain: revisions load in the console's iframe, where none can be passed. The same goes for what the mobile app's host page loads from the console origin, `/artifact-host`, `/_next/static/` and `/artifact-viewer/` ([mobile-artifacts.md](mobile-artifacts.md) §8)                                                                                                                                                                                                                                              |

## 13. Open questions

| #   | Question                                                                                                                                                                              | Proposal                                                                                                                        |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| P1  | Manifest in the database or as an object in the bucket                                                                                                                                | The database. File counts are bounded, and paths, sizes and digests are metadata of the same kind `session_file_snapshot` holds |
| P5  | Whether the daemon also checks that the session fetched or published the base it names. The refusal tells the agent the latest number, so an agent can name it without merging (§5.6) | Not at first: the refusal tells the agent to fetch and reapply. Add the check if agents are seen skipping the merge             |

### 13.1 Settled: P2, the content domain in current engines

The question was whether current browsers let the shim register a service worker in its
partitioned third-party frame and route the nested frame's requests through it. They do. A
prototype of §5.5 (`scripts/artifact-content-domain-check/`) ran on 2026-11-26 with the
console on `http://127.0.0.1:<port>` and revisions on `http://a1r1.localhost:<port>`, which
every engine treats as a secure context and as cross-site from the console.

| Check                                                                                 | Chromium 159.0.8154.6 | Firefox 159.0     | WebKit 27.2                                   |
| ------------------------------------------------------------------------------------- | --------------------- | ----------------- | --------------------------------------------- |
| The worker registers in the sandboxed cross-site frame, partitioned by top-level site | Pass                  | Pass              | Pass                                          |
| Link navigation, root-relative script, ES module and `fetch` through the port         | Pass                  | Pass              | Pass                                          |
| History route returns the entry; a missing subresource is a 404                       | Pass                  | Pass              | Pass                                          |
| Console reload and nested-frame reload                                                | Pass                  | Pass              | Pass                                          |
| A lost port is replaced on request                                                    | Pass                  | Pass              | Pass                                          |
| A stopped worker restarts and gets a new port                                         | Pass (stopped by CDP) | Pass (idle limit) | Not stopped: 5 minutes idle with live clients |
| Media seek through `Range`                                                            | Pass                  | Pass              | Pass                                          |
| A content address in its own tab is the server's 404                                  | Pass                  | Pass              | Pass                                          |
| An artifact page framing the console is blocked                                       | Pass                  | Pass              | Pass                                          |

With partitioning off, as in Playwright's defaults, a foreign page framing a content address
got the artifact from the console's worker in Chromium and Firefox until the worker added
`frame-ancestors`; §5.5 now requires it.

`node run.mjs <engine> --web` runs the same checks against web's own shim and worker
(`packages/web/src/lib/artifact-content/`), served by `next start` with the content domain
`localhost`, and its console runs web's own port server and viewer-path logic.

Both modes end with the hostile-artifact checks H1–H11: revision 1 carries a site that tries every
escape §5.5 withholds, and each attempt must fail. In `--web` mode the port checks (H8, H9, H11) test
the viewer's port server, and H7 requires web's console to refuse framing. The viewer checks
V1–V17 follow: the PDF viewer draws every page on the revision origin, a viewer page and its
worker script carry the viewer policy and reach no other origin, a viewer address in its own tab
is a 404, no revision file stands in for a viewer file, a revision's own page cannot report a
viewer state, an unreadable file reports failed, the DOCX viewer lays a document out as pages,
a hostile DOCX runs nothing and reaches nothing, one that inflates past its limit reports
failed, the slide viewer draws a deck slide by slide, a hostile deck is inert, an empty deck
reports failed, the slide filter leaves nothing live in markup built to get past it, the
table viewer draws a workbook's sheets and says when one is cut, a hostile workbook and CSV
show as text, a TSV splits on tabs and a CSV that begins like another format stays fields, a workbook that inflates past its limit or disagrees
with itself reports failed, and one with a second directory hidden in its comment shows only
the sheet that was measured.
`.oss-scanner/threat_model.md` lists the checks with the invariants they attack.

These are Playwright 1.65.1's builds. Playwright turns Chromium's storage partitioning off
and sets Firefox's `network.cookie.cookieBehavior` to 4 by default; the check restores both
to the shipped defaults. Its WebKit is the Linux port, not Safari: Safari adds Intelligent
Tracking Prevention, which can delete a site's script-writable storage after seven days
without interaction. That costs only a registration, since the shim registers on every load,
but step 2 still needs one manual pass in Safari on macOS and iOS.

### 13.2 Settled: P3, the retention value

Settled by the owner on 2026-11-27 as proposed: old revisions follow the `sessions.retention`
the CP delivers to the installation, ignoring per-session overrides, and `never` keeps
everything. The installation is the daemon that published the revision; §10.1 describes the
sweep.

### 13.3 Settled: P4, the limit values

Settled by the owner on 2026-11-27: a revision holds at most 200 files and 200 MB, raised from
the proposed 50 MB. There is no default organization total; the managed service sets one per
plan. §10.2 describes how both are enforced.

### 13.4 Settled: P6, where a fetched revision lands

Settled by implementing the proposal, not by an owner decision: each fetch lands in a
directory of its own under the session's `outputs/`, `<title>-<id>-r<n>/`, the title made
path-safe, then the artifact id's first eight characters and the revision number (§7.1).
Before this, one directory per artifact was replaced by every fetch, which would have
discarded the working copy during a merge (§5.6). Each fetched revision is one more entry in
the session's outputs list, which the proposal accepted; fetching the same revision again
replaces its own directory, and directories left by earlier daemons, named without the
revision, are left alone.

### 13.5 Settled: P7, resetting a leaked link

The owner chose a separate "Reset link" on 2026-11-30, as proposed. Turning a link off and on
keeps its address (D27), so resetting is the one way to replace a leaked address: the owner and
organization owners reset from the Share dialog or the owners' public-links view, and an agent
resets through Unshare's reset option (§7.1, §8.3).

### 13.6 Settled: P8 to P11, who may update an artifact

Superseded by D30 and D31 on 2026-12-08 (§7.2, §7.4); kept as the record of what shipped.

The owner decided on 2026-11-30 that people who may change an artifact publish to it directly
and everyone else forks it (D28, §7.4): "may change" means an organization member who can view
the artifact, or an organization owner; the rule applies to every update; a fork is created by
itself, records its source and is shown as "Fork of". On P9 the owner decided the same day
that a non-member's or an unlinked sender's update fails without a fork, and that a cron or
hook run counts as its creator and never forks; on P10 the owner decided that such a run's
update is refused when its creator may not change the artifact. On P11 the owner decided
that a shared channel conversation is collaboration for members, whose updates go straight in,
and no exception for anyone else: a non-member's or an unlinked sender's update fails there as
everywhere.

### 13.7 Settled: P12 to P16, editing with the agent

The Fork for someone who may not change the artifact is superseded by D30 and D31 on
2026-12-08 (§11.7); P13 to P16 still hold. P12 was amended by D48 on 2026-12-09, so that Edit,
then named New session, always opened a new web session, and again by D49 the same day: Open
session returns the person to their own last session on the artifact, the web conversation of
the newest revision they started, climbed from a task to its conversation, and starts a new web
session only when there is none. A chat-platform or purged last session still never counts
(§11.7).

The owner decided on 2026-11-30, as proposed except P13: a chat-platform or expired last
session opens a new web session (P12); share pages offer no Fork (P13); a fork made at the
click copies its files inside the bucket (P14); with the producing agent deleted, Fork lets
the person pick an agent they can use as the fork's producer (P15); such a fork belongs to the
person who clicked, visible only to them (P16). An older revision is forked, never edited, for
everyone.

### 13.8 Settled: P17 to P19 and the review of the sharing model

The owner decided on 2026-12-08, on points raised in the review of the sharing model:

- **Whose authority (D36):** when the specific person cannot be determined, look from the
  session's initiator; §7.3 writes the walk out.
- **P19 (D41):** where the walk reaches no person, the turn fails for artifacts, publishing a new
  one included.
- **P17 (D36):** a new artifact in an `editors` session is owned by the person found the same
  way, Restricted, with the agent's editors at Editor on the list, which the owner confirmed
  later the same day.
- **Reads (D37):** accepted as written; §7.3 lists the consequences.
- **Between phases (D38):** no switch; the interval is accepted, since nothing important is
  stored as artifacts yet.
- **An unlinked owner (D39):** organization owners hold only the rights that need no view; the
  gap on platforms with no account linking is accepted for now.
- **P18 (D40):** organization owners keep deleting any member's artifact as moderation.

## 14. Rollout

Each step can be verified on its own:

| Step | Scope                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Unlocks                                                                                  |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| 1    | Data model; publish, fetch and list tools; signed-prefix storage; the conversation card; the standalone viewer page; download                                                                                                                                                                                                                                                                                                                                                                         | Agent publishes, person opens. Covers single-file HTML, Markdown, images, PDF and source |
| 2    | The content domain: the configuration and its same-site check, its own route and site block, the web service's `Host` branch, the shim and service worker, every HTML entry moved onto it, `frame-ancestors 'self'` on the console and share pages, feature gating on the content domain, dropping the unused `public` storage mode, and a threat-model entry with a hostile-artifact test (framing the console, top navigation, popups, forms, other revisions' origins, paths outside the manifest) | Interactive multi-file pages                                                             |
| 3    | In-session viewer: the dock's Artifacts tab, the left-pane viewer, opening by itself (withdrawn by D52), revision switching                                                                                                                                                                                                                                                                                                                                                                           | Viewing while revising                                                                   |
| 4    | Sharing: `public` and `org` links, the share page, the agent's share and unshare tools                                                                                                                                                                                                                                                                                                                                                                                                                | Handing a revision to people outside the session                                         |
| 5    | Management: the Artifacts page, deletion including the agent's delete tool, retention cleanup, limits                                                                                                                                                                                                                                                                                                                                                                                                 | Long-term upkeep                                                                         |
| 6    | Editing with the agent: the Edit and Fork buttons on the Artifacts page and the standalone page, and the fork made at the click (§11.7)                                                                                                                                                                                                                                                                                                                                                               |                                                                                          |

Step 1 alone is a complete path; each later step adds to it. Step 2 changes deployment
requirements: once it ships, a deployment without a content domain stops offering
artifacts, including what step 1 enabled. Sharing
and management do not block using artifacts.

Steps 1 to 4 shipped before §5.6 was in place: there, two concurrent updates both succeed
and the higher number is the latest. The base revision check follows as its own change and waits
for no later step.

### 14.1 The sharing and folder model

The sharing model is built and released first, folders second. PR counts are estimates.

There is no switch: the new rules and the migration go live as each phase ships (D38). Between
phase 1 and the share dialog, a colleague's change in a channel is refused and the owner has no
dialog yet to grant Editor; the owner accepted that interval on 2026-12-08, since nothing
important is stored as artifacts yet. The web dialog therefore follows the CP directly, to keep
the interval short.

| Phase | Scope                                                                                                                                                                                                                                                                                                                                                               | PRs (estimate) |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- |
| 1     | CP: owner, the list (with `<im>:<uid>` entries that take effect once linked), general access and the "editors can share" switch; the migration; the new decision; the sharing interfaces                                                                                                                                                                            | 3 to 4         |
| 2     | Web: the share dialog (§6.4), the Artifacts page's My artifacts / Shared with me / Organization, the new conditions for the Fork and Edit buttons                                                                                                                                                                                                                   | 3              |
| 3     | Agent side: every tool decides by the initiator's identity; the automatic fork and "only the agent that published it" are removed; the explanation when refused                                                                                                                                                                                                     | 1 to 2         |
| 4     | Mobile app: the share panel                                                                                                                                                                                                                                                                                                                                         | 2              |
| 5     | Docs: this document's §3, §4, §6, §7, §8.3, §11 and §13 brought to what shipped, and D4, which a Restricted artifact in a shared session no longer meets as written; product-conventions; [notes.md](notes.md) §5; [mobile-artifacts.md](mobile-artifacts.md) S1's `permissions`; `.oss-scanner/threat_model.md`'s artifact invariants; the agent tool descriptions | 1              |
| 6     | Folders, CP: the table, inheritance with no depth limit, creating, putting in and moving out, deleting a folder                                                                                                                                                                                                                                                     | 3              |
| 7     | Folders, web: the folder tree and view, moving; the share dialog is reused as it is                                                                                                                                                                                                                                                                                 | 3 to 4         |
| 8     | A folder's public address and share page; the agent publishing into a folder, creating and listing folders                                                                                                                                                                                                                                                          | 3              |

**D45 and D46** (2026-12-09) ship as one change after D42 to D44: the CP refuses revision links,
the migration turns them off, the share dialog drops them, the agent's share tool stops offering
them, and the console gains Restore this revision. Like D42 to D44, it has no switch.

**The sharing model is five phases, about ten to twelve PRs; folders are three phases, about
ten; about twenty-two in all.** A trash, requesting access and folders in the mobile app are not
included. Each phase is verified on the test environment after it merges, against the acceptance
items listed in the tracking issue when work starts.

## 15. Folders

Folders are the second step (D35). They behave as Google Drive's My Drive. The table lists
Drive's behaviour, whether it was checked against Google's help pages (§17), and what happens
here.

| Drive's behaviour                                                                                                                                                  | Checked | Here                                                                                                                                                                |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A folder is the same kind of thing as a file: it has an owner, a list and general access, uses the same share dialog, and has the same roles                       | Yes     | Copied (rule 8)                                                                                                                                                     |
| Sharing a folder gives the files and subfolders in it the same access                                                                                              | Yes     | Copied (rule 9), live                                                                                                                                               |
| A single file cannot grant less than the folder above it; to be stricter, it has to be moved to another folder                                                     | Yes     | Replaced by D53 for General access: the owner may override with Restricted                                                                                          |
| A single file can grant more than its folder: it can be shared with people outside the folder's list                                                               | No      | Copied                                                                                                                                                              |
| Access to a file without access to its folder: the file appears in Shared with me, and the folder is not visible                                                   | No      | Copied: the artifact appears in Shared with me, without the folder's name or breadcrumbs                                                                            |
| A file you create or upload is yours, even in someone else's folder; transferring a folder's ownership does not take the files in it                               | Yes     | Copied (rule 10). The person who started the turn is the owner                                                                                                      |
| A folder's owner can edit what others created in it (inherited)                                                                                                    | No      | Copied (rule 10)                                                                                                                                                    |
| A folder's editors can open, edit and move any file in it and add new ones; by default they can also share                                                         | Yes     | Copied, except that editors never share (D42)                                                                                                                       |
| Someone with only view access cannot add to a folder or move things out of it                                                                                      | No      | Copied                                                                                                                                                              |
| A move needs rights at both ends; without them nothing moves and a shortcut is made at the destination; moving into a folder in My Drive needs edit on it          | Yes     | Rights at both ends copied (rule 11); **no shortcuts**: without the rights, the move is refused with the reason                                                     |
| A move is a move, not a copy; access inherited from the old folder does not come along, access given to the file directly stays                                    | Yes\*   | D53 clears General access on a real move; direct named entries and ownership stay. The move preview reports lost access                                             |
| Once the owner turns off "Editors can change permissions and share", editors cannot move it                                                                        | No      | Not copied: there is no such switch (D42); editors move under rule 11 and never share                                                                               |
| You cannot delete a file that is not yours; removing someone else's file from a shared folder returns it to its owner's My Drive, and only the owner can undo that | Yes     | Copied (rule 12): it returns to its owner's top level                                                                                                               |
| An owner's deletion goes to the trash first, and is permanent after 30 days; until then others can still open it                                                   | Yes     | **The trash is not copied:** deletion stays final (D13). Once there is a trash, this is copied                                                                      |
| Deleting a folder: the folder and what in it is yours go to the trash together; other people's files go back to their owners                                       | No      | **Different:** with no trash, deleting a folder deletes only the folder itself; none of the artifacts in it is deleted, and each goes back to its owner's top level |
| An owner leaves the organization: an administrator can transfer their files to someone else in bulk                                                                | Yes     | Kept as today (D21): organization owners act as owner and can transfer it to someone else                                                                           |
| Nesting has no limit (there is a very deep technical cap)                                                                                                          | No      | Copied: no product limit on depth, only a protective cap of 20 levels                                                                                               |
| A folder whose general access is Anyone with the link: whoever holds the link can open the folder and everything in it, with the chosen role                       | Yes     | D53 differs: each descendant and intermediate folder needs its own effective public source; a private override blocks traversal                                     |
| Shared with me: files and folders others shared with you, and files shared by link that you opened                                                                 | Yes     | The first half copied; "opened by link" is not recorded or listed                                                                                                   |
| Shortcuts, stars, folder colours (only for yourself), descriptions, search inside a folder                                                                         | Yes     | **None copied.** An artifact is in only one folder; the existing filters work inside a folder                                                                       |
| A folder's "Limited access" (not inheriting from above), access expiry                                                                                             | Yes     | D53 supports General access overrides only; named grants retain their existing inheritance, and expiry is not copied                                                |

\* The help page states this for moves into a shared drive; moves between folders in My Drive
are handled the same way.

**Shared drives are out of scope.** They differ from the above in that what is in one belongs to
the drive (the team), not its creator, and stays when a member leaves; access is one of five
member levels (Manager, Content manager, Contributor, Commenter, Viewer), not an owner per file;
and only managers can delete for good and move things out. A shared drive amounts to "a folder
the organization owns", and would be designed on its own if wanted.

**This product's own:**

- **Agents and folders:** publishing into a folder needs the initiator to have edit on the
  folder; the new artifact belongs to the initiator and gets what the folder grants. An agent
  can create a folder for the initiator, and lists the folders the initiator can see. When an
  artifact cannot be put in a folder, it is published at the top level as usual and the agent
  says why; publishing never fails because of a folder.
- **Anyone in the conversation on a folder:** a root folder made in a channel starts with
  “Anyone in the conversation · Viewer”, or Organization · Viewer for a confirmed
  open channel (D55); a root console folder starts Restricted. A nested
  folder inherits its parent’s effective choice and scope, regardless of where it was created.
- **Created in a channel and published into a folder:** only the folder supplies General
  access until the item’s owner explicitly overrides it (D53).
- **Moving a folder:** reset its own General access, then propagate the new effective choice
  through descendants without overrides. Descendants with explicit settings keep them. Deleting
  a folder moves its direct contents to root and resets their General access likewise; nested
  explicit overrides remain. A same-parent no-op preserves all settings and links.
- **The Artifacts page is My Drive** (§11.5). A folder's address is `?folder=<id>`.
- **A folder's share page:** a folder whose general access is Anyone with the link has a page
  that needs no sign-in, with the same viewer as an artifact's share page, and no Fork. Only
  descendants inheriting that folder’s General access open through this token; explicit
  overrides form a boundary. File signing checks the same rule on every request.
- **The mobile app:** the share panel comes with the first step; folders wait for a later
  phase, and the app's lists stay as they are until then.

## 16. Existing artifacts

### 16.1 The migration

The principle: within what Google's model allows, whatever can be done today can still be done
after migration. There is one migration, and every organization switches at the same time.

| Today                                                                                | After migration                                                                                                                                                                                                                                                         |
| ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The owner                                                                            | The owner, unchanged                                                                                                                                                                                                                                                    |
| Private                                                                              | Restricted                                                                                                                                                                                                                                                              |
| Visible to the organization (members can view it and have the agent change it today) | General access: the organization · **Editor**, listed on the Artifacts page; with "Editors can change permissions and share" turned off, since members cannot make it public today                                                                                      |
| Channel-scoped (`external`)                                                          | General access: Anyone in the conversation · **Editor** (channel members can view and change it today), with editor sharing turned off likewise                                                                                                                         |
| The `editors` audience (an agent's editors); no owner                                | That group on the list · Editor; one with no owner is still managed by organization owners                                                                                                                                                                              |
| A live `latest` public link                                                          | General access: Anyone with the link · Viewer, at the same address. General access holds only one tier, so if the artifact was visible to the organization or channel-scoped, "the whole organization" or "this channel's members" goes on the list as a group · Editor |
| A live `org` `latest` link                                                           | General access: the organization · Viewer, not listed on the Artifacts page, at the same address. If the artifact was visible to the organization or channel-scoped, it is merged by the rules below the table                                                          |
| Fixed-revision links, revisions, fork relations                                      | Kept as they are. An existing fork is an ordinary artifact. **Amended by D45:** fixed-revision links are turned off (below)                                                                                                                                             |

**When one artifact matches both an audience row and a link row,** they are merged by the
principle above: everything each person can do today is kept; general access holds only one
tier, so it takes the widest; an audience that is narrower but has a higher role goes on the
list as a group. The live `latest` public link row is already written that way. A live `org`
`latest` link follows the same approach:

- **It was private:** the row in the table, the organization · Viewer, not listed on the
  Artifacts page.
- **It was visible to the organization:** the scope is the same, so the higher role is taken:
  the organization · **Editor**, listed on the Artifacts page; the link keeps its address and
  still opens.
- **It was channel-scoped:** general access takes the wider tier, the organization · Viewer, not
  listed on the Artifacts page, at the same address; "this channel's members" goes on the list
  as a group · Editor.

"Editors can change permissions and share", turned off by the audience row, stays off.

**Amended on 2026-12-09 (D42 to D44).** A second migration turns "editors can share" off and
"listed" on for the organization tier everywhere, since neither switch exists any more, and
removes every organization and conversation row from the lists, leaving general access as it
was. Where an artifact had a wider general access and such a row, those people now have what the
wider choice gives, usually Viewer; the owner restores edit by switching general access back or
by adding people. The merge rule above no longer adds rows: general access is one choice. The
owner asked not to preserve history further ("there are no serious artifacts yet").

**Amended on 2026-12-09 (D45).** A third migration turns every live revision link off, those
made before D27 included. Their addresses answer 410 ("This link has been revoked"); the person
who needs that version restores it (D46) and shares the artifact.

**Amended on 2026-12-10 (D53, owner-approved migration B).**
`20270314000000_artifact_general_access_override` resets existing nested artifacts and folders
to inherit their parent, then materializes the nearest retained source's exact tier, role,
provider and scope through the whole tree. Root items keep their settings. Ownership, named
People grants and their timestamps do not change. Notes retain their fixed sharing rules.

A nested item keeps an explicit choice when it has a current, unrevoked, non-legacy `latest`
link matching its stored General access: public/link for artifacts or folders, or an old
members-only/organization link for an artifact. Its token, role and link metadata remain
unchanged. Revoked or fixed-revision links and links inconsistent with the current tier are
not evidence of a retained choice; any remaining standalone links on reset items are revoked.
Public folder traversal also accepts independently public descendants through their own live
sources, provided every intermediate folder is public (§8.3).

Old rows have no reliable manual-setting marker: a same-value owner write left no durable
trace. The owner explicitly chose this one-time reset rather than attempting to reconstruct
missing history. It may replace an old manual Restricted choice or a different conversation
scope with the folder's audience. No tier ranking is used. After migration, parent changes
flow through reset items; a new owner override, including Restricted, stops that propagation.
Real moves clear overrides again, while same-parent moves remain no-ops. Release notes must
state this historical-data reset and the preserved-link exceptions.

Sharing changes and tree mutations serialize under the organization’s folder-tree lock, then
materialize the effective tier, role, scope and source on inheriting descendants in the same
transaction. Member get/list predicates, agent tools and file signing read these same fields;
ancestor traversal adds only named and ownership grants. Move/reset revokes standalone links
in that transaction; token reads also verify the current effective source and tier. Already
issued short-lived storage URLs expire normally; downloaded bytes cannot be recalled.

The existing sharing and move routes retain their request shapes. Older clients read effective
`tier`, `role`, `listed` and `conversation`; writing General access creates an explicit override.
Optional `inherited`, `sourceFolderId` and `linkPath` fields describe provenance and the inherited
public address. Mobile should consume that effective choice without recomputing an ancestor
union, and use `linkPath` for inherited public copy; no mobile implementation is included here.
Deploy schema and CP code together; this authorization change does not promise mixed-version
CP writers will maintain the new materialized inheritance fields.

### 16.2 Shipped behaviour that changes

Compared with the released v2.19.0 and the v2.20.0 release candidates:

- A new artifact: today the other people in the conversation can view it and have the agent
  change it; from now on, by default they can only view it (rule 7). Existing artifacts are not
  affected (§16.1).
- A viewer asking the agent to change an artifact: today it sometimes lands directly and is
  sometimes saved as a fork by itself; from now on it is refused, and the agent says the person
  can only view it.
- Editors can share by default, including making it public; today only the owner can make it
  public. For migrated artifacts the switch is off.
- Editors can rename; today only the owner can.
- Any agent can make changes for someone with edit access; what an agent can fetch depends on
  the initiator, no longer on the session's audience.
- Chat users who have not linked an account can today have the agent fetch a channel's
  artifacts, and from now on have to link first; the artifacts they create are ownerless today
  and from now on belong to their chat identity. Organization owners can open such an artifact
  today and from now on cannot; they turn its links off, transfer it and delete it (D39). On a
  platform with no account linking, such as Telegram or Discord, the agent cannot fetch or
  revise an existing artifact for anyone there (§6.2).
- A cron or hook whose creator has left the organization keeps running, and today its publishes
  become ownerless artifacts that organization owners look after; from now on they fail with a
  reason (D41), as does any turn §7.3's walk cannot tie to a person.
- The private / organization switch and the old share dialog become §6.4's one dialog; the
  meaning of `canRevise`, `whoCanOpen` and `forkedFrom` in the agent tools' results changes
  with them.

- **Since 2026-12-09 (D42 to D44):** editors no longer share or turn links on, only the owner
  does; every artifact whose general access is the organization is under Organization on the
  Artifacts page, including those that were reachable only by their link; and the organization
  and a channel's members are no longer rows on a list, so "public to view, channel to edit" on
  one artifact is no longer possible.
- **Since 2026-12-09 (D45, D46):** links fixed to one revision are gone: existing ones stop
  opening and answer "revoked", the Share dialog no longer lists or makes them, the agent's share
  tool no longer offers a revision, and an older daemon or mobile app asking for one gets an error.
  The owner and editors can restore an earlier revision from the viewer instead, as a new latest
  revision.
- **Since 2026-12-09 (D47):** the Artifacts page's Organization place is gone. What it listed is
  under Shared with me, except the person's own, which stays in My artifacts.

## 17. Sources on the Google side

Google's help pages read on 2026-12-08:
[Share files and folders](https://support.google.com/drive/answer/2494822),
[Organize files](https://support.google.com/drive/answer/2375091),
[Delete files](https://support.google.com/drive/answer/2375102),
[Transfer ownership](https://support.google.com/drive/answer/2494892),
[Shared with me](https://support.google.com/drive/answer/2375057),
[Shortcuts](https://support.google.com/drive/answer/9700156), three pages on shared drives
([access](https://support.google.com/a/users/answer/12380484),
[adding files](https://support.google.com/a/users/answer/9310154),
[moving in](https://support.google.com/drive/answer/13045066)), and the
[Drive API's roles](https://developers.google.com/drive/api/guides/ref-roles).

**Checked on those pages:** the three roles and what each can do; editors can share by default
and the owner can turn that off; the three general access tiers and their choice of role;
folder inheritance, and "a single file cannot grant less than its folder"; "a file you create or
upload is yours", and transferring a folder does not take the files in it; ownership can be
transferred only to someone it is already shared with; "you cannot delete a file that is not
yours", and a file removed from a shared folder goes back to its owner; the trash and its 30
days; a move needs rights at both ends, and moving into a folder needs edit on it;
administrators can transfer a departed user's files; people who join a chat space after it was
shared get access by themselves; Shared with me, shortcuts, stars and folder colours; shared
drives' ownership and member levels.

**Not checked on those pages, taken from general knowledge:** the rows of §15's table marked
"No"; a third-party app acts as the user, within the scopes the user granted; the
organization's "can be found in search" switch (the Drive API's `allowFileDiscovery`); the
request-access flow. If one of them affects a choice before it is implemented, it should be
checked again.
