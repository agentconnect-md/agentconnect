# Agent-authored UI Cards in Webchat

**Status:** Proposal.

A webchat agent can show a small native card (a status summary, a comparison table, a
set of choices) by writing a fenced `agentconnect-card` block in its reply. The block holds
[json-render](https://github.com/vercel-labs/json-render)'s patch stream, one JSON line per
element, and the rest of the reply stays Markdown. The daemon takes the block out of the
reply text, checks every line against a fixed catalog that the protocol defines in zod, and
the Console draws the card while the agent is still writing it. The catalog matches the
standard chat-card components of `@json-render/chat`, so the same spec can render on chat
platforms in later phases (§10). The model never supplies HTML, script, or styles. A line
that fails validation ends the card, nothing invalid is drawn, and the card's content
stays in the reply as Markdown.

The finished card reuses the native-card path built for
[native integration configuration](webchat-native-integration-ui.md): the same
`McpAppCard` frame with a `nativeUi` intent and the same transcript row. A button press
reaches the agent as a user turn that names the card and button it came from. The card is
not an MCP App: no iframe, no bridge, and it does not occupy one of the conversation's live
app slots.

## 1. Decision and user experience

- **Where.** The work has three phases (§10). Phase 1, which this document specifies, is
  the Console's webchat. Slack and Telegram follow in phase 2, and the other platforms in
  phase 3. In webchat a card is drawn only for a reader whose Console declared, on the turn
  it sent, that it renders UI spec cards (§4). Every other turn of the same session gets the
  card's content as Markdown, which the daemon derives from the spec (§4):
  - a turn whose client is not the Console: the agent chat API (`/ai-sdk`, `/ag-ui`) and
    AHP clients such as the VS Code extension, which share the webchat turn context and
    relay bridge but have no renderer;
  - a Console conversation attached over AHP (`WEBCHAT_PROTOCOL=ahp` with agents that serve
    it), whose cards and presses would travel the AHP apps projection, which v1 does not
    extend (§10);
  - a turn that no composer message started, such as a scheduled run, a hook or an agent's
    wake, because no tab vouches for the client that will read it;
  - a turn from a Console tab loaded before the upgrade.

  A session born on a chat platform is not told about cards in phase 1, so a console
  continuation of a Slack, Telegram, Discord or Lark session has none.

  Rendering is a property of the reading client, not of the conversation, and a client
  that declares nothing is treated as unable to render.

- **What the reader sees.** A card in the agent's reply, at the place the agent wrote it,
  between the text before and after. The card appears element by element as the agent
  writes it, with its buttons disabled until the card is complete and recorded. It keeps
  the Console's typography, colors, dark mode and mobile layout because every component is
  a Console component.
- **What the agent learns.** Nothing during the turn: a reply is one-way. When a card is
  refused, the reader still gets its content, as Markdown and a short notice (§4), and the
  agent's next prompt in that session starts with one marked line that gives the reason,
  so it can correct the spec.
  The agent is not told which turns draw the card and which get Markdown, because the
  reader gets the content either way.
- **Interaction.** v1 has one action. Pressing a button starts the agent's next turn with
  the button's label, so the reader sees the exact text before pressing. The press is
  marked in the transcript and in the agent's input as a press on that card (§6). A card
  takes one press. A link button opens a URL. History views render the same card
  read-only.
- **When not to use it.** Ordinary answers stay Markdown, and so does the text around a
  card. The agent's instructions say a card is for structured results the reader scans,
  with optional suggested follow-ups, not for prose. §11 records why whole replies are not
  moved to json-render.
- **Not a question.** A card never blocks the turn, and its buttons may be pressed much
  later or never, so it is not a way to ask. When the agent needs an answer before it can
  continue, it uses elicitation, which parks the turn and has one settle path. The
  instructions state this rule.

## 2. Existing foundations

| Foundation                                                                    | Reused for                                                                                                                                      |
| ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `NativeMcpUi` in `protocol/src/mcp-app.ts`                                    | The intent union. The UI spec becomes one more member, keyed by its `resourceUri`.                                                              |
| `McpAppCard` frame (`kind: 'app'`) in `protocol/src/frames/webchat.ts`        | Carrying the card to the browser. Its `nativeUi` field already accepts any member of the union.                                                 |
| `appSurface.open` and `writeAppRow` in the daemon                             | Posting the card on the turn's stream and persisting it as a transcript row, exactly as a native form does.                                     |
| `McpAppCard` / `NativeIntegrationAppCard` in the web console                  | Dispatching on `nativeUi.resourceUri` and rendering the card chrome.                                                                            |
| Fill-card answers (`pgAnswerFill`) in the playground adapters                 | Sending a press as a structured event on the composer's live socket, never through a card bridge.                                               |
| `apiProtocol` on the webchat turn (`ChatTurnContext`)                         | Telling a legacy-attached Console turn from an agent chat API or AHP turn, including a Console attached over AHP.                               |
| `MarkdownText` in the web console                                             | Rendering `Text` content with the existing Markdown pipeline, which applies the link policy and shows an image as a link instead of loading it. |
| Relay feature advertisement (`webchat-images-v1` → `advertisesWebchatImages`) | Telling a session about cards only when the relay and its Console can render the new intent.                                                    |
| `emitChatUpdate` in `daemon/src/session/chat-output.ts`                       | The one place agent reply text passes before it is chunked. It already holds text back while a Markdown link is incomplete.                     |
| `closeChatSegmentForImage` in the same module                                 | Closing the reply's text segment where a card starts, so text after the card is a new segment and a new transcript row.                         |
| The session's standing context (`session/turn/standing-context.ts`)           | Telling the agent how to write a card, once per session.                                                                                        |

What is missing is the catalog, the fence splitter, the draft events, the Markdown
rendering of a spec, the Console's per-turn declaration, the daemon's direct card opening,
the press record, and the web renderer.

## 3. The spec and its catalog

A new protocol module, `protocol/src/ui-spec.ts`, is exported as
`@agentconnect.md/protocol/ui-spec`. It defines the catalog in plain zod and does not
depend on json-render, so the wire package and the daemon take no new dependency. The
web console builds its json-render catalog from these schemas (§5), so the daemon
validates and the Console renders against one definition.

### Spec shape

The spec uses json-render's flat element map, so a later version can adopt its state,
visibility and form features without changing the format:

```json
{
  "root": "card",
  "elements": {
    "card": {
      "type": "Card",
      "props": { "title": "staging", "subtitle": "Build 4821, deployed 2 minutes ago" },
      "children": ["fields", "actions"]
    },
    "fields": { "type": "Fields", "props": {}, "children": ["pods", "latency"] },
    "pods": { "type": "Field", "props": { "label": "Healthy pods", "value": "12 / 12" }, "children": [] },
    "latency": { "type": "Field", "props": { "label": "p95 latency", "value": "184 ms" }, "children": [] },
    "actions": { "type": "Actions", "props": {}, "children": ["promote", "logs"] },
    "promote": {
      "type": "Button",
      "props": { "id": "promote", "label": "Promote staging to production", "style": "primary" },
      "children": []
    },
    "logs": {
      "type": "LinkButton",
      "props": { "label": "Open logs", "url": "https://console.example.test/logs" },
      "children": []
    }
  }
}
```

`UiSpecIntent` is `{ spec: UiSpec }`. Its `NativeMcpUi` member is built with the same
`nativeApp` helper as the existing members, so it carries
`resourceUri: 'ui://agentconnect/ui-spec'`, `resourceVersion: 1`, `orgId` (filled by the
daemon from the agent's organization, never by the model) and `intent: UiSpecIntent`.
The root `Card`'s `title` names the card in the frame chrome, the transcript row,
notifications and the press mark (§6). `nativeUiTitle` returns it, or `Card` when the root
has no title.

### How the agent writes it

The agent does not write the object above. It writes json-render's SpecStream form, one
RFC 6902 patch per line, inside a fenced block whose info string is `agentconnect-card`.
json-render's own examples use `spec`, which is also an existing code-block label (RPM
spec files), so an ordinary code block could be taken for a card. No highlighter or tool
uses `agentconnect-card`.

````markdown
Staging is healthy.

```agentconnect-card
{"op":"add","path":"/root","value":"card"}
{"op":"add","path":"/elements/card","value":{"type":"Card","props":{"title":"staging"},"children":["fields","actions"]}}
{"op":"add","path":"/elements/fields","value":{"type":"Fields","props":{},"children":["pods"]}}
{"op":"add","path":"/elements/pods","value":{"type":"Field","props":{"label":"Healthy pods","value":"12 / 12"}}}
{"op":"add","path":"/elements/actions","value":{"type":"Actions","props":{},"children":["promote"]}}
{"op":"add","path":"/elements/promote","value":{"type":"Button","props":{"id":"promote","label":"Promote staging to production"}}}
```

Promote it when you are ready.
````

One fence is one card. v1 accepts two kinds of line and refuses the card on any other:

- `{"op":"add","path":"/root","value":"<element id>"}`, once;
- `{"op":"add","path":"/elements/<element id>","value":<element>}`, once per id, with the
  whole element as the value.

An element is `{ type, props, children? }`. `children` is optional and defaults to an
empty list, and the instructions tell the agent to write it only on `Card`, `Section`,
`Fields` and `Actions`. The first measurement in §12 showed why: most refused cards came
from a leaf element, usually a `Table`, whose line lacked its trailing `"children":[]`. The
draft accumulator fills in the empty list, so the stored spec and the renderer always see
an array.

Every other `op`, every other path, a blank line, and a line that is not JSON refuse the
card. Whole-element lines let the daemon check each line in full when it arrives, so
nothing reaches the reader's screen before it has passed the component's schema. The
instructions ask for the root line first and each parent before its children, so the card
grows from the top. The order is not enforced. The final spec is checked as a whole when
the fence closes (§4).

### v1 catalog

The catalog uses the component names and props of `@json-render/chat`'s
`standardComponentDefinitions`. That set was chosen because every common chat-card format
can express it: Block Kit, Adaptive Cards, Discord components, Google Chat cards, and
Lark cards. Aligning means the spec an agent writes in webchat is the
spec a platform renderer receives (§10). The protocol redefines these schemas in
zod and does not import the package. Its catalog is a strict subset of the package's, so
every valid spec is also a valid `@json-render/chat` spec (§12).

Each component's props schema is `.strict()`. Each schema carries a `.describe()` text,
which becomes the catalog reference the agent reads (§4).

| Component    | Props                                                                      | Children                       |
| ------------ | -------------------------------------------------------------------------- | ------------------------------ |
| `Card`       | `title?`, `subtitle?`                                                      | any except `Card`; root only   |
| `Section`    | none                                                                       | any except `Card` or `Section` |
| `Text`       | `content` (Markdown), `style?: 'plain' \| 'bold' \| 'muted'`               | none                           |
| `Fields`     | none                                                                       | `Field` only                   |
| `Field`      | `label`, `value: string \| number`                                         | none                           |
| `Table`      | `headers: string[]`, `rows: string[][]`, `align?` (per column), `caption?` | none                           |
| `Divider`    | none                                                                       | none                           |
| `Actions`    | none                                                                       | `Button`, `LinkButton` only    |
| `Button`     | `id`, `label`, `style?: 'primary' \| 'danger' \| 'default'`                | none                           |
| `LinkButton` | `label`, `url`                                                             | none                           |

- **Text** is Markdown, matching `@json-render/chat`, because every chat platform renders
  some Markdown dialect. The Console renders it with `MarkdownText`, which skips raw HTML,
  applies the agent-Markdown link policy, and shows a Markdown image as a link to its URL
  instead of loading it (§7).
- **Table** headers and cells are plain text. `align` is an array of `left`, `center` or
  `right`. Every row has exactly as many cells as
  `headers`, and `align`, when present, has one entry per column.
- **Button.** `id` is unique within the spec. A press names the card and the button `id`,
  and the daemon takes the text from the `label` in its stored spec instead of trusting
  the client (§6). The reader therefore always sees what a press will send.
  `@json-render/chat`'s separate `value` is not in v1: a hidden `value` would let an agent
  send words the reader never saw under the reader's name. Platform clicks will use the
  same shape (§10).
- **LinkButton** and Markdown links accept only `https:`, `http:` and `mailto:`, and they
  open in a new, opener-isolated tab.
- **Not in v1:** `Image` and `Chart`. An `Image` would make the reader's browser fetch an
  arbitrary agent-chosen host, which leaks the reader's address and is constrained by the
  Console's content security policy, so it needs its own decision. `Chart` waits for a
  chart library the Console adopts for other reasons. A nested `Card`, which
  `@json-render/chat` flattens into a section, is rejected instead of being rewritten.

### Structural rules

`UiSpec` adds a `superRefine` over the element map:

- `root` names an existing `Card`, and every child id resolves.
- The graph is a tree. No element has two parents, there is no cycle, and every element is
  reachable from `root`.
- Each element's children obey the "Children" column above.
- Element ids and button `id`s match `^[A-Za-z][A-Za-z0-9-]{0,63}$`, and the map is read by
  its own keys only.
- A `title`, `subtitle`, `label`, `caption`, `Field` value, `Table` header and `Table`
  cell is one line: it holds no line break and no control character. This keeps the marked
  press line in §6 from being split or forged, and keeps a platform renderer from
  receiving a multi-line button.
- At most 200 elements. A depth limit is not needed, because the children rules allow at
  most four levels (`Card`, `Section`, `Fields`, `Field`).
- A `Card`, `Section`, `Fields` and `Actions` each have at least one child, and a `Table`
  has at least one column.
- Each string prop is at most 2,000 characters. A `Button` or `LinkButton` label is at most
  75 characters, the shortest button text among the planned platforms, so a spec written
  now fits them. A `Table` has at most 12 columns and
  50 rows, a `Fields` has at most 20 fields, and an `Actions` has at most 5 buttons, which is
  the smallest row any supported platform allows.
- The intent, serialized as JSON, is at most 32 KiB of UTF-8, well under
  `MCP_APP_CARD_MAX_BYTES`, so a valid
  spec always fits its frame and its transcript row. The daemon counts the bytes of a
  fence as it arrives and refuses the card when the fence passes 48 KiB.

### What v1 excludes

json-render's dynamic features are rejected by the strict schemas, not just ignored. The
spec object, each element and each props object are strict, so these all fail validation,
and the refusal names the path that failed:

- on an element: `on`, `visible`, `repeat`, `watch`, and `slots`;
- in a prop value: `$state`, `$bindState`, `$cond`, `$template`, and `$computed`;
- on the spec: `state`, which no accepted line can write.

This validation is the only gate. json-render's own `catalog.validate` accepts every item
in this list, and its renderer acts on them (§12).

## 4. From the reply to a card

A card has no tool. The daemon reads it out of the agent's reply text before anything
else uses that text. Today `onAcpUpdate` adds each raw chunk to the turn's reply text
(`p.reply.text`) and to the drain text before it calls `emitChatUpdate`. The splitter runs
ahead of all three, so the canonical reply, the drain text, the chunker and the transcript
all receive the text with the fence already replaced.

### Offer gate

The daemon tells a session about cards when the session is born in webchat while the relay
connection advertises `webchat-ui-spec-v1` (§9), and records that on the session. Only such
a session has its reply text split. For every other session an `agentconnect-card` fence is
ordinary text.

The instruction is the text in the appendix, about 5 KB, placed whole in the session's
standing context. It holds the fence, the two line forms, the catalog with its limits, one
example, "not for prose" and "not a question". This is the text the measurement in §12
passed with, and it was in the agent's context on every run. A shorter paragraph that
points to a `getToolGuide` entry would cost less context, but it was not measured, so it is
a later candidate that needs its own measurement. json-render's own `catalog.prompt` is not
used: for a three-component catalog it produced 16,000 characters (§12).

Any change to the instruction text or to the line form repeats the measurement.

A session born on a chat platform is not told about cards in phase 1. The relay feature
only says a relay carries the card and the press event, so the client declaration below
still decides whether this turn's reader gets a card or Markdown.

### Client declaration

A Console that can render the card says so on each composer message it sends over the
legacy webchat socket: the send frame gains an optional `uiSpec: 1`, the highest spec
version that tab renders. The relay copies it onto the turn it forwards, and the daemon
keeps it on the turn's `ChatTurnContext`. A press (§6) carries the same declaration,
because it starts a turn too.

The value describes the tab that started the turn. A tab loaded before an upgrade and
every API client arrive without it and get Markdown. The declaration also reaches the
daemon only through a relay that knows the field, so it proves that the relay carrying
this turn can carry the card. The offer gate cannot prove that, because it is one answer
aggregated over every relay the daemon is connected to.

A turn draws cards when all of these hold, and otherwise gets Markdown:

- the turn is webchat and carries a `uiSpec` declaration at this spec version or higher;
- the turn carries no `apiProtocol`, which covers the agent chat API, AHP clients, and a
  Console attached over AHP (§1);
- output is not suppressed;
- the turn has published fewer than four cards.

### Finding the fence

The splitter is the daemon's own. json-render's stream parsers are not used, because they
also treat a patch-shaped line outside a fence as part of the card, including one inside
an ordinary code block (§12).

- **Opening.** A line that is exactly ` ```agentconnect-card `, at the start of a line of an agent
  message, outside any other code fence. The splitter tracks ordinary code fences so that
  an agent explaining the format inside a longer fence shows it as text.
- **Closing.** The next line that is exactly ` ``` `.
- **Unclosed.** A fence still open when the message ends (a tool call, a thought, a new
  message, or the end or cancellation of the turn) refuses the card.
- **Only agent message text.** Thoughts, tool output and user messages are never split.
- **Held text.** Text outside a fence streams as it does today. The splitter holds back
  only the start of a line that could still become the opening line, at most a few
  characters, as `emitChatUpdate` already does for an incomplete Markdown link.

At the opening line the daemon releases the text before it and closes the reply's text
segment, as `closeChatSegmentForImage` does, so text after the card is a new segment.

### On a turn that draws cards

1. **Open.** The daemon allocates the card's `appId`.
2. **Each line.** The daemon parses the line, checks that it is one of the two forms in
   §3, and adds it to the draft, which refuses a line that breaks a draft rule below. A
   line that passes is sent as `ui_spec_draft { appId, seq, patch }`. The Console adds it
   to its own draft and draws what is reachable from the root, with buttons disabled (§5).
3. **Close.** The daemon validates the assembled spec with `UiSpec`, which adds the rules
   that need the whole tree: every child resolves, every element is reachable, and no
   container is empty.
4. **Record, then publish.** One helper, extracted from the code path
   `projectNativeIntegration` uses today, builds the row with `server: ''`, the intent, the
   publishing surface (`webchat` in phase 1), and the chrome from `nativeUiChrome`.
   - Today's `writeAppRow` writes in the background and only logs a failure. For this card
     the helper awaits the write, because a press depends on the row (§6) and a card that
     disappears on reload is worse than no card. If the write fails, the daemon discards
     the draft and the reader gets the Markdown rendering instead.
   - Then it calls `appSurface.open` with the same `appId`. The `app` frame replaces the
     draft in the Console and enables the buttons. If the sink throws, the daemon rewrites
     the row with the `closed` outcome and puts the Markdown rendering in the reply. The store keys an app row by its channel, thread,
     sender and `appId`, so the second write replaces the first. `UiSpecCard` renders
     nothing for a `closed` row. A reader that does not know the member, such as the
     session work summary, counts it as a closed card.

A draft is not persisted. A tab that loads while a card is being written shows nothing for
it until the row exists.

### Draft rules

A draft must be safe to render after every line, not only at the closing line.
json-render's renderer follows child references recursively, so an element that lists
itself as a child expands until the process runs out of memory (§12), and an error
boundary does not stop that. The protocol module therefore exports one draft accumulator,
`createUiSpecDraft`, which the daemon and the Console both use. Its `add` accepts a line
only when the draft, with that line, still satisfies all of these:

- the element passes its component's strict schema and the id pattern, and the element
  and byte counts are within their limits;
- the element's `children` hold no duplicate and do not name the element itself;
- no element has two parents: a child named here is not already the child of another
  element;
- for every parent and child that are both present, the child's type is one the parent
  allows (§3). This is checked from both ends, when a parent arrives after its child and
  when a child arrives after its parent;
- there is no cycle: no child named here is the element's ancestor;
- `/root`, once the element it names is present, names a `Card`, and a `Card` is never a
  child.

A child that has not arrived yet is allowed, and it is checked when it arrives. With these
rules a draft is always a forest of at most four levels, so rendering it terminates and
its size is bounded by the element limit.

### A card that is not drawn

A fence always leaves its content in the reply. What the reader gets depends on how far
the card came:

| What happened                                                                               | What replaces the fence in the reply text                                        |
| ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| The spec is valid, but the turn draws no cards, or it is the fifth card                     | The Markdown rendering of the spec                                               |
| The spec is valid, but the row cannot be written or the sink throws                         | The Markdown rendering of the spec                                               |
| A line was refused, the spec failed at the closing line, or the fence was unclosed or large | The Markdown rendering of the accepted elements, then the refused lines verbatim |
| No line was accepted                                                                        | The fence body verbatim, as an ordinary code block                               |

In the first two rows nothing is wrong with what the agent wrote, so the reader sees no
notice and the agent is told nothing.

In the last two rows the card is refused:

- The daemon sends `ui_spec_discarded { appId }`, and the Console removes the draft.
- The daemon keeps reading to the closing line. Each later line is offered to the draft
  accumulator, and it is kept when accepted and set aside when not.
- At the closing line, or where the message ends, the daemon writes into the reply text:
  the Markdown rendering of the accepted elements, in tree order from the root and then in
  arrival order for elements that no accepted parent names; then the lines set aside,
  verbatim, in an ordinary code block whose fence is longer than any run of backticks in
  them; then the notice "This card could not be shown as a
  card." All of it is recorded like any reply text, so every client and the history show
  it.
- The daemon remembers the first reason on the session. The agent's next prompt in that
  session starts with one marked line, for example
  `[The card in your last reply was not shown: elements/pods/props: unrecognized key "color"]`,
  and the reason is then cleared.

A fence over the byte limit stops being parsed at the limit. What follows, up to the
closing line, joins the lines set aside.

### The Markdown rendering

A turn that draws no cards gets the same fence from the agent, because its instructions
are per session and it is not told what the reader's client can do. The daemon splits and
validates it in the same way and sends no draft. The rendering is:

| Component          | Markdown                                                |
| ------------------ | ------------------------------------------------------- |
| `Card`             | The title in bold and the subtitle on the next line     |
| `Text`             | Its content, with the style applied as emphasis         |
| `Fields` / `Field` | A list of `**label:** value` items                      |
| `Table`            | A Markdown table, with the caption below it             |
| `Divider`          | A horizontal rule                                       |
| `Button`           | One line, "Suggested replies:", with the labels in code |
| `LinkButton`       | A link                                                  |

One-line props (§3) are escaped so that a label or cell cannot add Markdown structure. The
rendering is a pure function in `protocol/src/ui-spec.ts` that accepts a partial spec. It
has three more uses:

- It is the plain-text form of a drawn card's transcript row, so memory capture, another
  agent's thread context and the session summary read the card's content and not only its
  title.
- It is the text a platform phase uses for a notification preview (§10).
- It is the fallback above.

When no card row is written, nothing can be pressed.

The fence itself never reaches a reader on any turn of a session that was told about
cards, with one exception during an upgrade (§9).

### Not a dialog invitation

Today a present `nativeUi` means "a Console dialog invitation", and several readers act on
that. The UI spec member is excluded from each of them by its `resourceUri`:

- **`LiveAppRegistry`.** The card is not registered as a `native` live app. It has no RPC
  bridge to authorize and does not count against `MCP_APP_LIVE_CAP`, so it never
  supersedes an MCP App or a native form, and those never supersede it. Session expiry
  and conversation close have nothing to settle for it. Only a press settles it (§6).
- **`reviveAppRow`.** A native row with no outcome is revivable. A UI spec row is never
  revived, because there is nothing to re-arm.
- **The Console's native-card handling.** `McpAppCard` checks for the UI spec member before
  its `nativeUi` → `NativeIntegrationAppCard` branch, so the card never registers a
  pending action, never appears in the pending-actions banner, and never shows the
  Waiting or Done state of a native form.
- **The ACP-stream projection.** The fence is reply text, not a tool result, so
  `projectNativeIntegration` never sees it and cannot open the card a second time.

## 5. Rendering in the Console

The web package pins `@json-render/core` and `@json-render/react` to an exact version
(0.23.2 at the time of writing). It does not use `@json-render/shadcn`, because the
Console has its own component set and styling rules (`packages/web/STYLE.md`).

- `components/console/ui-spec/catalog.ts` wraps the protocol schemas with json-render's
  `defineCatalog`. The catalog only types the registry. It is never used to validate a
  spec, because `catalog.validate` does not enforce the strict schemas (§12).
- `components/console/ui-spec/registry.tsx` calls `defineRegistry` and maps each
  component to Console primitives, styled with Tailwind utilities over the design tokens.
- `components/console/ui-spec/UiSpecCard.tsx` re-validates the intent with `UiSpecIntent`
  before rendering, and mounts json-render's `JSONUIProvider`, which the renderer requires,
  with no action handlers and no state. The re-validation is required, not defensive: the
  renderer would honor an `on` binding or a `$state` expression in a persisted row. A spec that fails, for example a row written by a newer daemon, renders
  a short "This card cannot be displayed" notice instead of a partial tree.
- `McpAppCard` dispatches on `resourceUri === UI_SPEC_URI` to `UiSpecCard`. That module is
  loaded with `next/dynamic`, so json-render is fetched only when a card is on the page.
- A draft renders through the same component. The Console starts from
  `{ root: '', elements: {} }`, because the renderer throws on a spec with no `elements`
  (§12), and adds each `ui_spec_draft` line through its own `createUiSpecDraft` (§4). It
  renders only the accumulator's spec, never a line the accumulator refused, so a draft
  that a faulty or older daemon sent cannot make the renderer recurse. A refused line
  removes the draft. A child that has not arrived yet is skipped by the renderer. Draft buttons are disabled, and the draft sits in
  an error boundary that shows nothing on failure. The `app` frame with the same `appId`
  replaces the draft, and `ui_spec_discarded`, or the end of the stream without either,
  removes it.

The card renders one responsive tree. `Fields` lays out in two columns at the `desktop:`
breakpoint and one column below it, `Actions` wraps, and `Table` scrolls horizontally
inside the card instead of widening the page.

## 6. The reply action

json-render binds an event through an element's `on` field, which v1 rejects (§3), so a
press does not go through json-render's actions. The registry's `Button` reads a Console
React context that `UiSpecCard` provides and calls it with its own `id`. The button text
is agent-authored, so a press must not reach the transcript as words the
reader typed. A press therefore carries provenance, not text:

1. The Console sends `{ agentId, appId, buttonId, pressId }` as a structured event on the
   composer's live socket, as Fill-card answers already do (`pgAnswerFill`, which also
   names the card's agent). `agentId` selects the agent whose stored row holds the card in
   a multi-agent conversation. The client supplies `agentId`, so the relay checks it against
   the conversation's roster before forwarding, and the daemon's refusal in step 2 is the
   second check. `pressId` is generated once per press by the Console. The event never goes
   through a card bridge, and the browser does not send the button's text.
2. The daemon loads that agent's stored row for the card in that conversation, checks that
   the button exists, and takes the text from the button's `label`. It refuses, and sends
   nothing, for:
   - an unknown card or button;
   - a press that does not arrive on the surface recorded on the row;
   - a card whose session is no longer the conversation's current one, for example after
     `/new` or session expiry. The agent that would receive that press no longer has the
     card in its context.
3. The daemon starts the reader's turn and records the press provenance on the user turn,
   as structured fields of the transcript row. The transcript renders it as a press, for
   example "Pressed _Promote staging to production_". The agent's input is one marked line
   that also names the card, because the spec, which was part of an earlier reply, may
   have left the agent's context by compaction, and the card may be many turns old:

   ```text
   [Pressed "Promote staging to production" on the card "staging"]
   ```

The reader cannot mistake a press for typed words, because the transcript renders it from
the provenance fields. The agent receives text only, and a reader could type the same
line, so for the agent the mark is a convention and not proof. That is acceptable: a press
carries no authority beyond the reader's own message (§7). One-line labels and titles (§3)
keep the mark from being split.

A platform click will carry the same card and button and join this path at step 2 (§10).

### Admission

The press event is part of `webchat-ui-spec-v1`, so a relay or daemon without the feature
never carries it. The derived turn passes the same admission as a composer message and
carries the relay-stamped author. Three things differ from a composer message:

- A press never steers a running turn.
- Its thread is the stored row's thread, not one the client names.
- It is a start-only delivery, which the dispatcher already supports: when the session's
  gate is occupied, the daemon refuses it as `busy` before anything durable exists, and
  never parks it. The Console holds a refused press in the browser's own queue, where its
  queued composer messages already wait, and sends it again when the turn ends. The reader
  cancels it there. This matters because a card usually appears while its own turn is still
  running.

The daemon therefore never holds a queued press, so no press can be lost from a queue that
fills, is interrupted, or disappears in a restart. A browser-started webchat turn is not
replayable from the daemon's inbox, which keeps only a receipt for it.

### One press per card

The card's row is the only record of a press, which is why §4 awaits the row before it
enables the card's buttons. The claim comes first, and the turn starts only for the press that
wins it:

1. **Check.** The daemon runs the checks in step 2 above and the turn's admission checks.
   None of them writes anything.
2. **Claim.** One conditional write sets `press: { pressId, buttonId, author, turnId, run }`
   on the row, only if the row has no live claim. `author` is the relay-stamped reader,
   `turnId` is allocated by the daemon before the write, and `run` identifies this daemon
   process. The store applies the write under the lock that serializes transcript writes,
   so two simultaneous presses cannot both win.
3. **Start.** The winner's turn is dispatched as a start-only delivery. If it is refused,
   as `busy` or for any other reason, the daemon clears the claim and refuses the press
   with that reason.
4. **Settle.** When the turn starts, the daemon rewrites the row with the `completed`
   outcome and sends `app_resolved` on the press turn's own stream through
   `appSurface.settle`, which needs a stream and not a `LiveAppRegistry` entry. The Console
   applies `app_resolved` by `appId` across the whole transcript, and also when the stream
   that carried the card has ended, so every open tab disables the card's buttons. The
   event carries no button, so a tab marks the pressed one from the press provenance on the
   user turn, which every tab receives, or from the row's `press` record after a reload.

What a later press receives:

- **The same press again.** A press with the recorded `pressId` from the same author is
  answered with the original acceptance and `turnId`, and starts nothing. This holds after
  a reconnect.
- **Another press.** Any other press on a row with a live claim or the `completed` outcome
  is refused as already answered, naming the pressed button.
- **After a crash.** A claim is live only while its `run` is the current daemon process.
  If the daemon stopped between the claim and the settlement, the row holds a claim from
  an earlier run and no outcome. That claim is void: the turn it names never started and
  cannot be replayed. The next press, including a retry of the same `pressId`, claims the
  card afresh. The daemon settles the row before it hands the turn to the agent, so a
  crash can lose a press but cannot run one twice.
  - `run` is the id of the daemon process instance, new on every start. In the managed
    pool it is the member's process, so a claim written by a member that has since
    stopped, or by another member before the session moved, is void in the same way.
  - The reader of a lost press sees the card still enabled after the daemon returns,
    because the row has no outcome, and no press in the transcript. The pressing tab's
    unacknowledged press is retried with its `pressId` and claims the card afresh.

The durable inbox receipt that fences a re-sent composer turn does not cover this. It is
keyed by the client's turn id, so it stops one message from being admitted twice. A card
needs one press among presses that are different messages from different tabs or members,
which only a record on the card can decide.

In the browser:

- While a press awaits its acknowledgement, the card holds all its buttons pending, so one
  card never has two presses in flight. A refusal enables them again and shows why. A lost
  acknowledgement is retried with the same `pressId`.
- The answered state comes from the row, so the card stores nothing in `localStorage` and
  looks the same in every browser.
- A card from a session the conversation has left keeps its buttons until one is pressed,
  because the daemon does not scan for such cards on `/new`. The refusal of that press
  rewrites the row with the `expired` outcome, and the pressing tab disables the card.
  Other tabs show it disabled after a reload.
- Where the view has no live socket (history views, non-live sessions, shared read-only
  views), buttons render disabled. Link buttons stay usable.

## 7. Security model

- **No executable content.** The model chooses components and props from a closed catalog.
  It cannot supply HTML, script, CSS, class names, or component types. json-render renders
  through the registry, and `Text` goes through the same Markdown pipeline as agent
  replies, which skips raw HTML.
- **Validation on both sides.** The daemon checks each line before it sends it, so a draft
  holds only elements that passed their schema and form a tree (§4), and it validates the
  whole spec before the card can be pressed. The Console validates again because the
  transcript row is persisted data, and it runs the same draft rules on every line before
  it renders.
- **Rendering terminates.** The renderer recurses through child references with no guard
  of its own. The draft rules and `UiSpec` both reject a self-reference, a cycle and a
  shared child, so the Console never hands the renderer a graph that is not a tree.
- **The fence is read from one place.** Only the agent's own message text is split, and
  only in a session that was told about cards. Text the agent quotes from a tool, a file or
  a user is still the agent's text, so a prompt-injected agent can author a card, as it
  could call a tool. It gains nothing beyond the catalog.
- **Patch paths.** Only `/root` and `/elements/<id>` with a validated id reach
  `applySpecPatch`, in the daemon and in the browser. json-render applies any path it is
  given, including `/state` (§12).
- **Links and images.** URLs are limited to web and mail schemes and open in a new tab
  with `rel="noopener noreferrer"`. A Markdown image in `Text` renders as a link to its
  URL (`SAFE_MARKDOWN_COMPONENTS` in `markdown-text.tsx`), so no image or other resource is
  fetched from an agent-chosen host. A web test asserts that a card renders no `img`
  element.
- **Actions.** The only action starts a turn with a button's label, the text the reader
  saw before pressing, which the daemon takes from its own stored spec and marks as a press
  on a named card. A prompt-injected agent can still author a misleading label, but it
  cannot send words the reader did not see, and the result reads as "the reader pressed
  this button", not as the reader's own words, in both the transcript and the agent's
  input. A button cannot
  call a tool, read a resource, or act with any authority the reader's own message would
  not have.
- **Size.** The structural limits in §3 bound both rendering cost and row size.

## 8. Data plane and persistence

The spec travels the same way a native form's intent does: from the daemon, on the
webchat stream through the relay, to the browser, and into the daemon's transcript store
as an app row. Draft events take the same stream and are not stored. The reply text the
daemon records and sends has the fence removed. The press record (§6) is part of that row. The Control Plane neither
receives nor stores it. Authorized transcript
reads proxy it like any other row. This keeps the invariant that agent output stays on
the data plane.

## 9. Compatibility and rollout

The relay and the browser decode the `app` frame against `McpAppCard`. A relay or Console
that predates the new `NativeMcpUi` member rejects the whole frame, so the reader sees
nothing where the agent wrote a card. The rollout therefore uses an explicit
relay feature and a per-turn client declaration:

- `protocol` adds `WEBCHAT_UI_SPEC_FEATURE = 'webchat-ui-spec-v1'`, re-exported for the
  relay–daemon handshake like `RD_WEBCHAT_IMAGES_V1`.
- The relay advertises it for its own Console, which ships with it.
- The daemon tells a session about cards only while the relay connection advertises it
  (§4). A daemon that is newer than its relay never does. A relay that is newer than its
  daemon advertises a feature that nothing uses.
- `ui_spec_draft`, `ui_spec_discarded` and the press event are part of the feature.
- The Console declares `uiSpec` on each turn it starts, and the daemon draws a card only
  on a declared turn (§4). Every other turn gets the Markdown rendering.
- A session that was told about cards keeps having its replies split after the relay
  stops advertising the feature. Its turns then carry no declaration and get Markdown.
- A session that was told about cards and is then served by a daemon that predates this
  design, as can happen during a rolling upgrade of the managed pool, has its fence
  delivered as a code block of patch lines. The content is readable and nothing is lost.
  The window ends with the upgrade, and a downgrade has the same effect.

What the declaration closes, and what remains:

- **A Console tab loaded before an upgrade** sends no declaration, so its turns get
  Markdown until the tab reloads.
- **A second tab on the same conversation.** The declaration describes the tab that started
  the turn. An older tab that only watches the conversation drops the draft events and the frame, and
  shows the card after it reloads, from the transcript row. This is accepted for v1.
- **A Console downgraded below the feature.** The older Console does not know the member,
  fails to parse `nativeUi`, and shows the row as an unarmed app card. The "cannot be
  displayed" notice in §5 applies only to a Console that knows the member but not the
  spec's exact shape, such as a row written by a newer daemon.
- **A Console attached over AHP** draws no card in v1 (§1). A deployment that sets
  `WEBCHAT_PROTOCOL=ahp` gets the Markdown rendering in those conversations until the AHP
  path in §10 exists.

## 10. Chat platforms

Phase 1 renders only in the Console. This section records why the existing system cards do
not move to json-render, the phases that bring the UI spec card to chat platforms, and what
each platform phase must settle before it is built.

### The existing card architecture

The daemon's chat cards follow the
[integration plugin architecture](integration-plugin-architecture.md): core owns
semantic card models, and each platform module renders them and decodes their clicks.

- Core defines what a card means: a permission request (`ApprovalCardAsk`), an
  elicitation, a capability request, a Fill card, and a draft. Each model includes how
  the card reads once it settles.
- Each platform implements optional facets on its `TurnOutputSurface` (`approvalCards`,
  `elicitCards`, `capabilityCards`, `fillCards`). A missing facet means core falls back to a
  notice or the Console.
- A click is forwarded by the relay as a `platform_action`. The owning daemon's
  `RelayCardClicks.decode` turns it into a `ChatCardAnswer`, and core re-derives the
  answer from the card's own parameters instead of trusting the click payload.

At the time of writing, these renderers are about 5,000 lines across ten platforms, with
about 8,600 lines of tests. Most of that code handles platform limits, not layout.
Telegram's `callback_data` holds at most 64 bytes and the platform has no multi-select,
so its elicitation card is a multi-level keyboard of tokens. Discord allows five buttons
per row and five rows per message, and it collects form input through a modal with its own
caps. Lark cards need self-imposed option and label caps and callbacks that identify
their card. Every platform also rewrites a settled card in place, shows some refusals
only to the clicker, and keeps a plain-text fallback for notifications.

### Why system cards stay as they are

Moving system cards to json-render specs would put a generic layer between the semantic
model and the platform renderer without removing any platform code. The limits above
cannot be expressed in a generic spec. A renderer would either infer "this is an approval
card" from the spec, or the spec would grow platform-specific extensions. Elicitation
forms also need inputs, and `@json-render/chat` cards have none. The rewrite would touch
the permission-approval path, which is security-sensitive, in exchange for format
uniformity only. System cards therefore keep their semantic models and facets.

### Phases

Agent-authored cards are new, are display-first, and have one action, so they can share
one spec across platforms:

| Phase | Surfaces                                          | Status                         |
| ----- | ------------------------------------------------- | ------------------------------ |
| 1     | The Console's webchat                             | Specified by this document     |
| 2     | Slack and Telegram                                | Outlined here; its own design  |
| 3     | Microsoft Teams, Google Chat, Discord, and others | Outlined here; its own designs |

Phase 2 takes one relay-ingress platform and one daemon-owned connection, so it meets both
kinds of click routing, and it gives the facet below two implementers. Each platform ships
in its own change, after a card has been posted, pressed and rewritten on that platform for
real.

The planned seam is one optional member on `TurnOutputSurface`, beside `approvalCards`,
`elicitCards`, `capabilityCards` and `fillCards`: `uiCards`, which renders a validated
`UiSpec` into the platform's card format, posts it, and rewrites it after a press. A
platform session is told about cards in its phase, its reply is split by the same code, and
a platform without the facet gets the Markdown rendering (§4).
`ChatCardAnswer` gains a `reply` member that names the card and button. The member is
extracted in phase 2, with its two implementers, and no core `switch` learns a platform
name. Its exact shape belongs to the phase 2 design.

Renderers are written in the platform modules, like every other card facet. The Chat SDK's
card converters were spiked and are not adopted (§11).

### What a platform phase must settle

Review of an earlier revision, which put five platforms in the first phase, found the
following gaps. Each platform's design answers them before its build starts.

1. **The click must reach the daemon.** On a relay-ingress platform the relay forwards
   only the clicks it recognizes: for Slack a known `action_id` prefix with the routing
   target in `block_id`, for Teams an `Action.Execute` with a `verb`, and for Google Chat
   the elicitation function. The design names the callback payload, the relay parser and
   forwarder change, and a gate that requires support from the relay serving that turn, as
   the `uiSpec` declaration does for webchat. A daemon paired with an older relay must not
   publish a card whose buttons are dead. Daemon-owned connections such as Telegram and
   Discord need no relay change.
2. **Every string is defused, not only `Text`.** No mention or broadcast token, such as
   Slack's `<!channel>` or Discord's `@everyone`, may notify anyone from a card. That
   covers the card title and subtitle, `Field` labels and values, `Table` headers, cells
   and caption, button labels, the notification fallback text, and the line a settled card
   shows with the member's name and the label. A Slack section field is mrkdwn, so a
   `Field` value is the case to test.
3. **A press is bound to its surface.** A card posted on a platform is also a transcript
   row the Console shows. The row records the publishing surface (§4), a press is accepted
   only from that surface (§6), and the card's reply buttons render disabled everywhere
   else. A platform click also needs a verified actor and passes the same admission as a
   message from that member in that conversation.
4. **The posted message can always be settled.** A click can arrive before the post's
   handle is saved. Existing card clicks carry their message id and the daemon adopts it,
   and a `reply` click does the same. The open case is a post that times out after the
   platform accepted it: the design says what a click on that card does and how the card
   is settled.
5. **Limits are refusals.** A card a platform cannot show in full is refused, never
   truncated, and the refusal names every exceeded limit at once. A `Table` on a platform
   with no table element becomes aligned monospace text within tight bounds, or is
   refused.
6. **`Text` uses the platform's own Markdown converter**, the one its replies already
   use.
7. **Button identity.** A button is identified to the platform by the `appId` and an
   ordinal when that fits the platform's limit, such as Telegram's 64-byte
   `callback_data`. A token table is added only where it does not fit, with its storage,
   lookup and removal specified.
8. **Placement and drafts.** The design says where the card lands relative to a reply
   message that is still being streamed or edited. A platform posts the card once, at the
   closing line, and shows no draft.
9. **Stale cards.** After `/new` or session expiry, the design either rewrites the posted
   card or accepts that its buttons are refused, and says which.

### What stays excluded in every phase

A console continuation of a platform session shows a card on neither surface until a
design covers delivery to two surfaces. Elicitation remains the way to ask a question on
every platform (§1).

### API and AHP clients

The agent chat API and AHP clients get the Markdown rendering in v1 (§4). A client joins
the way the legacy Console does: it declares that it renders UI spec cards, for example as
a capability in its protocol handshake, and that declaration lifts the `apiProtocol`
exclusion for it. For
the AI SDK protocol, a natural carrier is a data part holding the intent. For AHP, it is the existing apps projection plus an action for the press, and a Console attached over
AHP is the first candidate. Each of these is decided in its client's own design.

### Relation to sticky choice cards

The [sticky choice cards proposal](https://github.com/agentconnect-md/agentconnect/issues/3583),
since closed, covered cards that a local service creates and reads, with their own state.
UI spec cards are agent-authored and display-first, and a press is only a turn, so
`uiCards` does not take over that use case.

## 11. Alternatives considered

- **The Chat SDK as the platform runtime.** `@json-render/chat` converts a spec into the
  Chat SDK's `CardElement`, and the Chat SDK's adapters convert that into each platform's
  format and route clicks to `onAction` handlers. The Chat SDK is a complete bot runtime that
  owns webhooks, connections, state, and event routing in one process. AgentConnect splits
  those duties between the relay, which verifies and forwards callbacks without persisting
  content, and the daemon, which owns connections, rendering, and click decoding. Running
  it would add a second platform layer beside the platform modules and bypass the click
  re-derivation in §10. Only the catalog is adopted (§3).
- **The Chat SDK's card converters alone.** A spike showed that the Slack, Teams, Google
  Chat and Discord converters are pure functions that can be called without the runtime
  (§12). They are not adopted, for two reasons.
  - What they contribute is small. Their Markdown conversion left links unconverted, their
    button ids need rewriting, core still checks the limits, they defuse no mentions,
    Telegram exports no converter, and the Google Chat and Discord tables are monospace
    text.
  - What they cost is large. At 4.45.0, `chat` depends on the unified and remark stack and
    on `@workflow/serde` at a beta version, with peer dependencies on `ai` and on a beta of
    `workflow`. `@chat-adapter/slack` brings `@slack/web-api` 7 beside the daemon's 8, and
    `@slack/socket-mode`. `@chat-adapter/teams` brings five `@microsoft/teams.*` packages.
    `@chat-adapter/gchat` brings `@googleapis/chat` and `@googleapis/workspaceevents`.
    `@chat-adapter/discord` brings `discord-interactions`. All of it would install into the
    daemon and the CLI, including on the Windows job whose cost is file creation.

  For a static catalog of ten components, hand-written renderers in the platform modules
  are the default (§10).

- **Migrating system cards to json-render.** Rejected in §10.
- **A daemon-local `showCard` tool.** An earlier revision of this design. The agent called
  a tool with the whole spec, and the tool's result said whether the card was published.
  - It gave the agent an answer within the turn, and the tool's input schema guided the
    spec.
  - It could not draw the card while it was written, because a tool runs only once its
    arguments are complete. It put the card on a second output channel beside the reply.
    It could only refuse on a turn whose reader has no renderer, which left scheduled
    turns, API clients and older tabs with the agent's own improvised Markdown.

  The fence gives up the in-turn answer. That answer did two things: it let the agent
  put the content in Markdown when a card was refused, and it let the agent correct the
  spec. The daemon now does the first itself, on the same turn (§4), and the next-prompt
  line does the second one turn late.

  The tool remains the fallback design. It replaces the fence if the measurement in §12
  misses its threshold.

- **json-render's own stream parsers** (`createMixedStreamParser`,
  `createJsonRenderTransform`). They do find a `spec` fence, but they also take any
  patch-shaped line outside it, merge every fence of a message into one spec, apply an
  unclosed fence, and drop an invalid line silently (§12). The daemon's splitter is about
  as small and has none of these behaviors. `applySpecPatch` and the renderer are used.
- **Whole replies as json-render.** json-render's chat mode keeps prose as Markdown and
  renders only the spec (`useJsonRenderMessage` returns the text and the spec separately),
  and this design does the same. Moving prose into components would need a component for
  every Markdown construct, cost more tokens per sentence, turn a malformed line into
  missing content instead of an odd-looking one, and require a way back to Markdown for
  every other surface.
- **An MCP App in a sandboxed frame.** This works for third-party servers, but it is the wrong
  shape for first-party structured output: the agent would author HTML, the card would
  occupy a live slot, and every interaction would go through a bridge.
- **A hand-written recursive renderer without json-render.** This is enough for a finished
  card. json-render is chosen because it also draws a spec that is still arriving, and
  because its format and renderer already match what later versions need (§10, §12).
- **A Control Plane admin MCP tool.** This would route agent output through the Control
  Plane, contrary to §8.

## 12. Scope, validation, and open questions

### v1 scope

- Protocol: the schemas, the line form, the Markdown rendering of a spec, the `uiSpec`
  field on the webchat send frame, the `ui_spec_draft` and `ui_spec_discarded` events, the
  press event, the `press` record on the app row body, the press provenance on the user
  turn row, and the feature constant.
- Relay: the feature advertisement, the declaration copied onto the forwarded turn, the
  two draft events, and the roster check on a press.
- Daemon: the session flag and the standing-context paragraph, the fence splitter in
  `emitChatUpdate`, per-line and whole-spec validation, the awaited card row with its
  publishing surface, the refusal notice and the next-prompt line, the store's conditional
  claim write, the press derivation as a start-only delivery, and the readers excluded in
  §4.
- Web: the renderer and its draft mode, with a lint rule (`no-restricted-imports`) so that
  nothing outside `components/console/ui-spec/` imports `@json-render/*`.
- Text: the instruction text in the appendix, and a [product conventions](../product-conventions.md)
  entry stating that cards appear only for Console readers in phase 1, that other readers
  get the same content as Markdown, and that a press is recorded as a press, not as typed
  words.
- Threat model: an entry in `.oss-scanner/threat_model.md` for agent-authored native
  content and the reader-attributed press. Each platform phase extends it.

### Validation

- Protocol unit tests accept the example spec and reject: an unknown component, an extra
  prop, a `$state` expression, a non-`Card` root, a nested `Card`, a child type its parent
  does not allow, a dangling child, a shared child, a cycle, an unreachable element, a
  duplicate button `id`, a malformed element id, an empty container, a `Table` row whose
  length differs from `headers`, a `value` on a `Button`, a `javascript:` URL, and each
  size limit.
- Protocol unit tests cover the draft accumulator before any closing line: it refuses an
  element that names itself as a child, a cycle completed by a later line, a child with two
  parents, a duplicate child, a child type its parent does not allow in either arrival
  order, a `Card` as a child, and a `/root` that names a non-`Card`, and it accepts a child
  that has not arrived.
- Protocol unit tests also cover the line form (each refused `op` and path, a repeated
  id, a second `/root`) and the Markdown rendering of every component, including a label
  and a cell that hold Markdown syntax.
- Daemon unit tests cover:
  - a session born on a chat platform, or born without the relay feature, having no
    paragraph in its standing context and an `agentconnect-card` fence left in its reply
    as text;
  - the splitter: a fence split across chunks at every byte, a fence inside a longer code
    fence left as text, a patch-shaped line outside a fence left as text, two fences making
    two cards, and text before and after a card landing in separate segments;
  - text outside a fence released without waiting for the end of its line;
  - a declared turn sending one draft event per accepted line, then recording one app row
    and opening exactly one card with the draft's `appId`, with `orgId` taken from the
    agent's organization;
  - a self-referencing element and a cycle completed by a later line each refusing the
    card at that line, with the line never sent;
  - a valid card whose row write fails, and one whose sink throws, each leaving the
    Markdown rendering of the whole spec in the reply, with no notice and no next-prompt
    line;
  - a refused card leaving the Markdown rendering of its accepted elements, its refused
    lines verbatim and the notice in the reply, and a fence with no accepted line leaving
    its body as a code block;
  - the turn's canonical reply text and drain text holding the replacement and no fence;
  - a drawn card's row carrying the Markdown rendering as its plain text;
  - a refusal for a line of another form, an element that fails its schema, a spec that
    fails a structural rule, an unclosed fence at a tool call and at cancellation, a fence
    over the byte limit, each sending `ui_spec_discarded` and no later draft line;
  - the refusal reason starting the agent's next prompt once and not again;
  - a turn with any `apiProtocol`, a turn without a `uiSpec` declaration, including a
    scheduled turn, and a fifth card each getting the Markdown rendering, no draft event
    and no app row;
  - the recorded reply text holding no fence on any of these turns;
  - no `LiveAppRegistry` entry, and a UI spec row that `reviveAppRow` never revives;
  - a press taking the `label` from the stored row, recording provenance on the user turn,
    and refusing an unknown card, an unknown button, a card from another conversation, a
    card of another agent, a press from a surface other than the recorded one, or a card
    from a session the conversation has left, which also leaves the row `expired`;
  - a press admitted like a composer message with the relay-stamped author, never
    steering, and in the stored row's thread;
  - a press while a turn is running being refused as `busy`, with no claim left on the
    row and nothing queued in the daemon;
  - two simultaneous presses on one card starting exactly one turn, with the other
    refused as already answered;
  - a refused start clearing the claim;
  - a repeated `pressId` returning the original acceptance and starting no second turn;
  - a claim left by an earlier daemon run, with no outcome, being void, so the next press
    wins the card;
  - the row settled as `completed` before the turn reaches the agent.
- Relay unit tests cover a press whose `agentId` is not on the conversation's roster being
  refused before it is forwarded, the `uiSpec` declaration reaching the forwarded turn, and
  both draft events reaching the browser.
- Web tests cover:
  - every component renders, `Text` Markdown skips raw HTML, and a Markdown image renders
    as a link with no `img` element;
  - a composer message carries the `uiSpec` declaration;
  - an invalid persisted spec degrades to the notice;
  - a draft drawing each element as its line arrives, with a missing child skipped and
    every button disabled;
  - a draft line of another form, with an invalid element, or refused by a draft rule
    removing the draft, with the renderer never called on it;
  - the `app` frame replacing its draft, and `ui_spec_discarded` or the end of the stream
    removing it;
  - a UI spec card registers no pending action and shows no Waiting or Done state;
  - a press sends only `{ agentId, appId, buttonId, pressId }`, holds every button pending
    until it is acknowledged, and enables them again with the reason after a refusal;
  - a retry of the same press reuses its `pressId`;
  - a press refused as `busy` waits in the browser's queue, is sent again when the turn
    ends, and can be cancelled there;
  - a queued press whose card another tab settles first is dropped from the queue, and
    the card shows the other press;
  - a settled card shows the pressed button from the row, with nothing in `localStorage`;
  - a card refused as `expired` renders disabled;
  - buttons are disabled without a live socket;
  - a press renders in the transcript as a press.
- Acceptance: a local webchat conversation in which Claude and Codex each write a card
  that appears element by element, write a correct one on the turn after a deliberately
  invalid one, and continue after a button press. Check the result on mobile and in dark
  mode, and check that a scheduled turn of the same session shows the Markdown rendering.
  Check too that a refused card leaves its content in the reply.

### Measurement before the build

The fence rests on instructions and not on a tool schema. How reliably an agent writes it
decides between this design and the tool (§11), so it was measured before the build.

- **Setup.** The instruction text, an implementation of the catalog schemas, the draft
  accumulator and the splitter as specified here, and a script that feeds each reply
  through them. No daemon, relay or Console was involved. The harness was a throwaway
  outside the repository, so the build PR's tests cover the same schemas, accumulator and
  splitter again.
- **Agents.** Claude through Claude Code 2.1.165 (`claude-opus-4-8`), with the instruction
  text appended to the system prompt and tools off. Codex through codex-cli 0.165.0
  (`gpt-6.1-terra`, reasoning effort none, the CLI defaults), with the instruction text as
  the first block of the prompt. Both ran in an empty directory with no user or project
  instructions.
- **Prompts.** 30 that call for a card: ten status summaries, five comparisons, five sets
  of choices, five explicit requests for a card, and five tables near the size limits (40
  and 50 rows, 12 columns, 60 rows, which is over the limit, and 18 rows). 10 that should
  get prose, one of which asks for an RPM `spec` code block. Each prompt ran five times,
  so 200 replies per agent and round. All data in the prompts was synthetic.
- **Threshold.** For each agent, at most 2% of the fences it writes are refused, and at
  most 2% of the replies to prose prompts hold a fence. The second part was first written
  as "no prose prompt gets a fence in more than 1 run in 10", which five runs per prompt
  cannot measure, so it is counted over all prose replies.
- **Otherwise.** One round of instruction changes, then a second measurement. If that
  misses too, phase 1 is built with the `showCard` tool as specified at commit `ad931608`
  of this document, and sections 3 to 5 are rewritten to that design before the build PR
  opens.

The first round used the earlier line form, in which every element carried `children`:

| Round 1 | Fences | Drawn | Refused, Markdown kept | Refused, code block only | Refused | Prose replies with a fence |
| ------- | ------ | ----- | ---------------------- | ------------------------ | ------- | -------------------------- |
| Claude  | 153    | 132   | 21                     | 0                        | 13.7%   | 3 of 50                    |
| Codex   | 149    | 148   | 1                      | 0                        | 0.7%    | 2 of 50                    |

Claude missed the threshold. Its 21 refused fences, by the first refused line:

| Count | Refused line                                                                                  | Prompts                                 |
| ----- | --------------------------------------------------------------------------------------------- | --------------------------------------- |
| 11    | A `Table` whose line ended after its props: `,"children":[]` and a closing brace were missing | Status, comparison and choice prompts   |
| 4     | A `Table` or `Field` with valid JSON and no `children` key                                    | Comparison, choice and one table prompt |
| 2     | A `Table` with one closing brace too many before `children`                                   | A status and a table prompt             |
| 2     | A `Table` with another bracket error, one of them a `rows` array closed one `]` short         | A status and a comparison prompt        |
| 2     | A `Button` whose `label` was over 75 characters                                               | The merge-conflict choice prompt        |

Fifteen of the 21 were a leaf element that lacked its `children`, and two more miscounted
the braces just before it. The large tables were not the problem: all fences for the
40-row, 50-row and 12-column prompts were drawn. Codex's one refused fence put `children`
beside `value` instead of inside it.

The change after round 1:

- `children` became optional, written only on the four container components (§3);
- the instruction text gained three sentences: how a line's brackets close, that a label
  is counted before it is written, and that a request to explain or advise gets prose
  only.

| Round 2 | Fences | Drawn | Refused, Markdown kept | Refused, code block only | Refused | Prose replies with a fence |
| ------- | ------ | ----- | ---------------------- | ------------------------ | ------- | -------------------------- |
| Claude  | 147    | 147   | 0                      | 0                        | 0%      | 0 of 50                    |
| Codex   | 147    | 145   | 2                      | 0                        | 1.4%    | 0 of 50                    |

Both agents pass, so phase 1 is built with the fence. Codex's two refused fences each had
one line with unbalanced braces, a `Card` and a `Button`, with no shared cause.

What these numbers do and do not show:

- **Every refused fence kept readable content.** In both rounds each refused fence had
  accepted elements, so the reader would have got Markdown and a notice, never only a code
  block.
- **No ordinary code block was taken for a card.** All ten replies to the RPM prompt wrote
  a `spec` block in each round, and none was split.
- **No reply held more than four cards.**
- **The sample is small.** With 147 fences, an observed 0% is consistent with a true rate
  up to about 2.5%, and 1.4% with one up to about 4.8%, at 95% confidence. The threshold
  was met on the observed rate.
- **One model and one setting per agent.** Other models, and Codex at a higher reasoning
  effort, were not measured.
- **The instructions were always in context**, which is why §4 places them there.
- **Single-turn prompts with the data in the prompt.** A card written late in a long
  session, or after tool calls, was not measured.
- **Four of the 800 runs failed** on a dropped connection or a timeout and were run again.

The build's acceptance run counts refused fences in real sessions, as two outcomes, and
keeps the refused fences themselves.

### Later candidates

These are not designed here. Each needs its own review.

- Phase 2: `uiCards` on Slack and Telegram (§10).
- Phase 3: `uiCards` on Microsoft Teams, Google Chat, Discord, and then Lark, DingTalk,
  WeCom, WeChat, QQ and Mattermost (§10).
- Drawn cards, in place of the Markdown rendering, on a webchat turn that no composer
  message started, once a client can declare rendering when it attaches instead of on a
  message (§1).
- A shorter standing-context paragraph with the catalog in a `getToolGuide` entry, after
  a measurement of its own (§4).
- Patches that change an element after it was sent, if drawing a long `Table` row by row
  proves worth it.
- Cards for a Console attached over AHP, and for other declaring clients (§10).
- `Button.value`, with the full text shown to the reader before the press.
- `Image`, after a decision on fetching agent-chosen hosts, and `Chart`.
- Local state and form inputs (`$state`, `$bindState`, text and select inputs) with a
  `submit` action, in the Console only, since chat cards have no inputs.

### Spike results

A spike against `@json-render/core`, `@json-render/react` and `@json-render/chat` 0.23.2,
the latest release when this revision was written, settled the questions this proposal
had left open. json-render fits, so the hand-written renderer from §11 is not needed.

- **Event binding.** Events bind per element: `on: { press: { action, params } }`, and a
  component fires one with `emit('press')`. Without an `on` field, `emit` does nothing and
  `on('press').bound` is false. v1 rejects `on`, so the `Button` calls a Console context
  instead (§6). Injecting an `on` binding in the browser also works, but it would add the
  action layer for no gain.
- **Providers.** `Renderer` throws without its providers. `JSONUIProvider` supplies them.
- **`defineCatalog` and zod.** It accepts plain zod schemas, including schemas created by a
  different zod 4 instance (4.3.6 against 4.6.7), so the workspace does not need to
  resolve one instance.
- **`catalog.validate` is not a gate.** With strict props schemas it still accepted an
  extra prop, an element's `on`, `visible` and `repeat`, a `$state` prop value, a spec
  `state`, and a dangling child. It rejected only an unknown component type. The renderer
  skips an unknown type and logs a warning.
- **Catalog alignment.** `Table.align` is an array of `left`, `center` or `right`.
  `@json-render/chat` differs from the protocol catalog in these ways, all of them looser:
  optional props also accept `null`, `Field.value` and `Table` cells accept a number and
  convert it to a string, `Card` has `imageUrl`, `Button` has an optional `value`, a
  `Table` row may differ in length from `headers`, unknown props are stripped, and `Image`
  and `Chart` exist. The example spec in §3 converts with `toCard` unchanged.
- **The `uiSpec` field and an older relay.** The relay reads a browser message field by
  field (`parseBrowserFrame`), so an older relay ignores `uiSpec` and still accepts the
  message. The relay-to-daemon `turn` frame is not strict either, so an older daemon
  ignores the field, as it does `timeZone`. An older relay answers a press event with its
  ordinary "unrecognized frame" error, which the card shows as a refusal.

Two mechanisms this design reuses were also checked against the code:

- **Rewriting a card row.** `upsertApp` inserts or updates by channel, thread, sender and
  `appId`, and `writeAppRow` already takes an outcome, so both the `closed` rewrite in §4
  and the `completed` rewrite in §6 are ordinary writes. `McpAppBody` is not strict, so
  the optional `press` field is ignored by an older reader.
- **Settling a card that is not a live app.** `AppSurface.settle` only needs a stream, and
  the Console applies `app_resolved` by `appId` on the agent's lane, including out of band
  after the lane has ended. The press turn belongs to the card's agent, so its stream is
  on the same lane.

A second spike, against the same version, covered the stream:

- **The stream parsers are too permissive.** `createMixedStreamParser` has no fence mode.
  It took a patch line written in prose, and one inside a `json` code block, as a patch.
  `createJsonRenderTransform` swallows the `spec` fence lines, but outside a fence it did
  the same. It applied the lines of two fences to one spec, applied an unclosed fence, and
  dropped a line that was not a patch without a signal. It split text and patches
  correctly when the stream was cut every seven characters.
- **`parseSpecStreamLine`** returned an object for an unknown `op`, so it is not a check.
- **`applySpecPatch`** applied `/state/a` and `/constructor/prototype/x` as ordinary keys.
  Neither polluted a prototype. The line form in §3 keeps both away from it.
- **A partial spec renders.** With `root` set and children still missing, the renderer
  drew what existed and logged a warning for each missing child. It drew nothing for an
  empty `elements` map, and threw for a spec with no `elements` key, which is why the
  Console seeds one (§5).
- **A cycle does not render.** A `Card` whose `children` named the `Card` itself made the
  renderer expand until Node ran out of memory at 4 GB, within about twelve seconds. The
  renderer has no cycle guard, which is why the draft rules in §4 run before every render.
- **`catalog.prompt`** in inline mode was 16,000 characters for a three-component catalog,
  so the instruction is written by hand (§4).

A third spike informs the platform phases and the alternative rejected in §11. Against
Chat SDK 4.45.0 and its Slack, Teams, Google Chat, Discord and
Telegram adapters, converted one spec with a title, Markdown text, fields, a table, a
divider, two buttons and a link button:

- **Converters are callable on their own.** `cardToBlockKit`, `cardToAdaptiveCard`,
  `cardToGoogleCard` and `cardToDiscordPayload` each returned a payload without the
  adapter being constructed. Each adapter also exports a fallback-text function. The
  Telegram adapter exports no converter.
- **Import cost.** The Slack and Teams subpaths import no other package. The Google Chat
  and Discord package roots load their SDKs and took 125 ms and 250 ms to import.
- **Buttons.** The button `id` becomes Slack's `action_id`, Teams' `data.actionId`, Google
  Chat's action function and Discord's `custom_id`, unchanged and without a card id, so
  a renderer has to supply its own routing fields.
- **Tables.** Teams received a native table and Slack a `data_table` block. Google Chat
  and Discord received aligned text.
- **Markdown links.** The Slack and Google Chat output kept `[text](url)` as written, which
  those platforms do not render as a link, so a platform phase uses the platform's own
  converter (§10).

Not covered by the spikes: posting a card to a real platform, which each platform phase
does before its build (§10). Also not covered: the Console components themselves, the
Next.js lazy loading, and the bundle size json-render adds to a page that shows a card.
How reliably Claude and Codex write the fence from instructions alone is covered by the
measurement above, not by a spike.

## Appendix: the instruction text

This is the text the second round of the measurement in §12 passed with, as the
repository's formatter lays it out.

`````markdown
# Cards

You can show the reader a small card inside your reply: a status summary, a comparison
table, or a short set of suggested follow-ups. Write a fenced block whose info string is
`agentconnect-card`, with one JSON line per element. Everything outside the block stays
ordinary Markdown.

- A card is for structured results the reader scans. It is not for prose: ordinary answers
  and explanations stay Markdown, with no card. When the reader asks you to explain, advise
  or talk something through, write prose only.
- A card is not a question. Its buttons may be pressed much later or never. When you need
  an answer before you can continue, ask in text.
- At most four cards in one reply.

## Format

````markdown
```agentconnect-card
{"op":"add","path":"/root","value":"card"}
{"op":"add","path":"/elements/card","value":{"type":"Card","props":{"title":"staging","subtitle":"Build 4821, deployed 2 minutes ago"},"children":["fields","actions"]}}
{"op":"add","path":"/elements/fields","value":{"type":"Fields","props":{},"children":["pods","latency"]}}
{"op":"add","path":"/elements/pods","value":{"type":"Field","props":{"label":"Healthy pods","value":"12 / 12"}}}
{"op":"add","path":"/elements/latency","value":{"type":"Field","props":{"label":"p95 latency","value":"184 ms"}}}
{"op":"add","path":"/elements/actions","value":{"type":"Actions","props":{},"children":["promote","logs"]}}
{"op":"add","path":"/elements/promote","value":{"type":"Button","props":{"id":"promote","label":"Promote staging to production","style":"primary"}}}
{"op":"add","path":"/elements/logs","value":{"type":"LinkButton","props":{"label":"Open logs","url":"https://console.example.test/logs"}}}
```
````

Rules for the block:

- The opening line is exactly ` ```agentconnect-card ` and the closing line is exactly
  ` ``` `, each alone on its line and not indented.
- Every line between them is one complete JSON object on a single line. No blank lines, no
  comments, no pretty-printing.
- Only two kinds of line exist:
  - `{"op":"add","path":"/root","value":"<element id>"}`, exactly once, first;
  - `{"op":"add","path":"/elements/<element id>","value":{"type":…,"props":{…},"children":[…]}}`,
    exactly once per element, each parent before its children.
- Every element has `type` and `props`, even when `props` is `{}`. Only `Card`, `Section`,
  `Fields` and `Actions` have `children`; every other element leaves `children` out, so
  its line ends right after its props: `…"props":{…}}}`. No other keys.
- Before you end a line, check that its brackets close. A `Table` line ends `]]}}}` when
  `rows` is its last prop, and `]}}}` when `align` is.
- Element ids start with a letter and use only letters, digits and `-`.
- Every id listed in a `children` array must have its own element line, every element must
  be reachable from the root, and no element has two parents.

## Components

| Component    | Props                                                                 | Children                                  |
| ------------ | --------------------------------------------------------------------- | ----------------------------------------- |
| `Card`       | `title?`, `subtitle?`                                                 | anything except `Card`; the root only     |
| `Section`    | none                                                                  | anything except `Card` and `Section`      |
| `Text`       | `content` (Markdown), `style?`: `"plain"`, `"bold"` or `"muted"`      | none                                      |
| `Fields`     | none                                                                  | `Field` only, at most 20                  |
| `Field`      | `label`, `value` (string or number)                                   | none                                      |
| `Table`      | `headers` (strings), `rows` (arrays of strings), `align?`, `caption?` | none                                      |
| `Divider`    | none                                                                  | none                                      |
| `Actions`    | none                                                                  | `Button` and `LinkButton` only, at most 5 |
| `Button`     | `id`, `label`, `style?`: `"primary"`, `"danger"` or `"default"`       | none                                      |
| `LinkButton` | `label`, `url` (`https:`, `http:` or `mailto:`)                       | none                                      |

- The root is a `Card`, and a `Card` appears nowhere else.
- `Card`, `Section`, `Fields` and `Actions` each need at least one child.
- Props not listed above are refused.
- Titles, subtitles, labels, captions, `Field` values, `Table` headers and `Table` cells are
  one line each. Only `Text` content may span lines.
- `Table`: every cell is a string, every row has exactly as many cells as `headers`, at most
  12 columns and 50 rows. `align`, when present, is one of `"left"`, `"center"`, `"right"`
  per column.
- `Button`: `id` is unique in the card. Pressing it sends the `label` as the reader's next
  message, so write the label as the words the reader would say. A label is short: at most
  75 characters, counted before you write it.
- Any string is at most 2,000 characters, and a card has at most 200 elements.
`````
