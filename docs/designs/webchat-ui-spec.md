# Agent-authored UI Cards in Webchat

**Status:** Proposal.

A webchat agent can show a small native card (a status summary, a comparison table, a
set of choices) by calling one daemon-local tool, `showCard`, with a declarative spec. The
spec names only components from a fixed catalog that the protocol defines in zod. The
catalog matches the standard chat-card components of `@json-render/chat`, so the same spec also renders on Slack, Microsoft Teams, Google Chat, Discord and Telegram in this first phase (§10). The Console renders it with
[json-render](https://github.com/vercel-labs/json-render) mapped onto its own components.
The model never supplies HTML, script, or styles, and a spec that fails validation is
refused before anything is shown.

The card reuses the native-card path built for
[native integration configuration](webchat-native-integration-ui.md): the same
`McpAppCard` frame with a `nativeUi` intent and the same transcript row. A button press
reaches the agent as a user turn that names the card and button it came from. The card is
not an MCP App: no iframe, no bridge, and it does not occupy one of the conversation's live
app slots.

## 1. Decision and user experience

- **Where.** The Console's webchat, and sessions on Slack, Microsoft Teams, Google Chat,
  Discord and Telegram (§10). In webchat a card is shown only for a reader whose Console
  declared, on the turn it sent, that it renders UI spec cards (§4). Three kinds of webchat
  turn are excluded:
  - A console continuation of a Slack, Telegram, Discord or Lark session, because the card would have to be delivered to two surfaces and settled on both.
  - A Console conversation attached over AHP (`WEBCHAT_PROTOCOL=ahp` with agents that
    serve it). Its cards and presses would travel the AHP apps projection, which v1 does
    not extend (§10).
  - A webchat turn whose client is not the Console: the agent chat API (`/ai-sdk`,
    `/ag-ui`) and AHP clients such as the VS Code extension share the webchat turn context
    and relay bridge but have no renderer.

  Rendering is a property of the reading client, not of the conversation, and a client
  that declares nothing is treated as unable to render.

- **What the reader sees.** A card in the agent's reply, between the text the agent wrote
  before and after the call. The card keeps the Console's typography, colors, dark mode and
  mobile layout because every component is a Console component.
- **What the agent learns.** The tool's result says whether the card was published:
  recorded in the transcript and sent to a client that declared it renders cards. A
  refusal names the reason (the surface cannot show cards, the spec is invalid and why, or
  the card could not be recorded), so the agent either corrects the spec or answers in
  Markdown. Published does not mean read, as with any other reply.
- **Interaction.** v1 has one action. Pressing a button starts the agent's next turn with
  the button's label, so the reader sees the exact text before pressing. The press is
  marked in the transcript and in the agent's input as a press on that card (§6). A card
  takes one press. A link button opens a URL. History views render the same card
  read-only.
- **When not to use it.** Ordinary answers stay Markdown. The tool description says a card is
  for structured results the reader scans, with optional suggested follow-ups, not for
  prose.
- **Not a question.** A card never blocks the turn, and its buttons may be pressed much
  later or never, so it is not a way to ask. When the agent needs an answer before it can
  continue, it uses elicitation, which parks the turn and has one settle path. The tool
  guide states this rule.

## 2. Existing foundations

| Foundation                                                                         | Reused for                                                                                                                                      |
| ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `NativeMcpUi` in `protocol/src/mcp-app.ts`                                         | The intent union. The UI spec becomes one more member, keyed by its `resourceUri`.                                                              |
| `McpAppCard` frame (`kind: 'app'`) in `protocol/src/frames/webchat.ts`             | Carrying the card to the browser. Its `nativeUi` field already accepts any member of the union.                                                 |
| `appSurface.open` and `writeAppRow` in the daemon                                  | Posting the card on the turn's stream and persisting it as a transcript row, exactly as a native form does.                                     |
| `McpAppCard` / `NativeIntegrationAppCard` in the web console                       | Dispatching on `nativeUi.resourceUri` and rendering the card chrome.                                                                            |
| Fill-card answers (`pgAnswerFill`) in the playground adapters                      | Sending a press as a structured event on the composer's live socket, never through a card bridge.                                               |
| `apiProtocol` on the webchat turn (`ChatTurnContext`)                              | Telling a legacy-attached Console turn from an agent chat API or AHP turn, including a Console attached over AHP.                               |
| `MarkdownText` in the web console                                                  | Rendering `Text` content with the existing Markdown pipeline, which applies the link policy and shows an image as a link instead of loading it. |
| Relay feature advertisement (`webchat-images-v1` → `advertisesWebchatImages`)      | Offering the tool only when the relay and its Console can render the new intent.                                                                |
| Static-descriptor, dynamic-authority tools (`consoleImages` gating of `shareFile`) | Listing the tool once per session and deciding at execution time whether this turn can show a card.                                             |

What is missing is the catalog, the tool, the Console's per-turn declaration, the daemon's
direct card opening, the press record, and the web renderer.

## 3. The spec and its catalog

A new protocol module, `protocol/src/ui-spec.ts`, is exported as
`@agentconnect.md/protocol/ui-spec`. It defines the catalog in plain zod and does not
depend on json-render, so the wire package takes no new dependency. The daemon's converter dependencies are in §10. The
web console builds its json-render catalog from these schemas (§5), so the daemon
validates and the Console renders against one definition.

### Spec shape

The spec uses json-render's flat element map, so a later version can adopt its state,
visibility and form features without changing the format:

```json
{
  "title": "Deploy status",
  "spec": {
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
}
```

`UiSpecIntent` is `{ title?: string, spec: UiSpec }`. Its `NativeMcpUi` member is built
with the same `nativeApp` helper as the existing members, so it carries
`resourceUri: 'ui://agentconnect/ui-spec'`, `resourceVersion: 1`, `orgId` (filled by the
daemon from the agent's organization, never by the model) and `intent: UiSpecIntent`.
The intent's `title` names the card in the frame chrome, the transcript row and
notifications. The root `Card`'s own `title` is the heading inside the card. `nativeUiTitle`
returns the intent's `title`, then the root `Card`'s `title`, then `Card`.

### v1 catalog

The catalog uses the component names and props of `@json-render/chat`'s
`standardComponentDefinitions`. That set was chosen because every common chat-card format
can express it: Block Kit, Adaptive Cards, Discord components, Google Chat cards, and
Lark cards. Aligning means the spec an agent writes in webchat is the
spec a platform renderer receives (§10). The protocol redefines these schemas in
zod and does not import the package. Its catalog is a strict subset of the package's, so
every valid spec is also a valid `@json-render/chat` spec (§12).

Each component's props schema is `.strict()`. Each schema carries a `.describe()` text,
which becomes the tool's input documentation (§4).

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
  send words the reader never saw under the reader's name. Platform clicks use the same shape (§10).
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
- At most 200 elements. A depth limit is not needed, because the children rules allow at
  most four levels (`Card`, `Section`, `Fields`, `Field`).
- A `Card`, `Section`, `Fields` and `Actions` each have at least one child, and a `Table`
  has at least one column.
- Each string prop is at most 2,000 characters. A `Button` or `LinkButton` label is at most
  75 characters, the shortest button text among the first-phase platforms. A `Table` has at most 12 columns and
  50 rows, a `Fields` has at most 20 fields, and an `Actions` has at most 5 buttons, which is
  the smallest row any supported platform allows.
- The intent, serialized as JSON, is at most 32 KiB of UTF-8, well under
  `MCP_APP_CARD_MAX_BYTES`, so a valid
  spec always fits its frame and its transcript row.

### What v1 excludes

json-render's dynamic features are rejected by the strict schemas, not just ignored. The
spec object, each element and each props object are strict, so these all fail validation,
and the agent is told which path failed:

- on an element: `on`, `visible`, `repeat`, `watch`, and `slots`;
- in a prop value: `$state`, `$bindState`, `$cond`, `$template`, and `$computed`;
- on the spec: `state`.

This validation is the only gate. json-render's own `catalog.validate` accepts every item
in this list, and its renderer acts on them (§12).

## 4. The `showCard` tool

`showCard` is a daemon-local tool on the reserved `agentconnect` MCP server. Its input is
`UiSpecIntent`, validated in full at execution.

The descriptor stays small: a one-paragraph description and an input schema that only
requires `spec` to be an object with `root` and `elements`. The catalog, generated with
`z.toJSONSchema` as the daemon already does for `MessageAttachment`, the example above,
and the "when not to use it" and "not a question" rules live in a `getToolGuide` entry.
The description tells the agent to read that entry first, as `sendMessage` does. This keeps the catalog out of every session's tool list.

### Offer gate

The descriptor is static per session, following the `consoleImages` pattern. A console
turn may reach a session that was not born in webchat, so the session's own platform
cannot decide this. The daemon lists `showCard` when the relay connection advertises
`webchat-ui-spec-v1` (§9). It also lists the tool for a session whose own platform surface has the `uiCards` facet
(§10). Otherwise the tool does not exist for the agent. The relay feature only says a relay carries the card and the press event, so the execution checks below
still decide whether this turn's reader can render it.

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

### Execution

The daemon runs the tool itself, so it opens the card directly instead of waiting to
observe the tool result in the ACP stream. A turn on a chat platform whose surface has
`uiCards` validates the spec as in step 2 and then follows §10. Every other turn takes the
Console path:

1. Resolve the current turn for the calling session (`appTurnFor` / the pending turn by
   session key). Refuse with the reason "This conversation cannot show cards; answer in
   Markdown." when any of these holds:
   - there is no turn, or the turn is not webchat;
   - the turn is a console continuation;
   - the turn carries an `apiProtocol`, which covers the agent chat API, AHP clients, and a
     Console attached over AHP (§1);
   - the turn carries no `uiSpec` declaration, or one lower than this spec version;
   - output is suppressed;
   - the turn has already published four cards.
2. Parse the arguments with `UiSpecIntent`. On failure, return the zod issues as a tool
   error with their paths, so the agent can repair the spec in its next call.
3. Record the card, then publish it. One helper, extracted from the code path
   `projectNativeIntegration` uses today, allocates the `appId` and builds the row with
   `server: ''`, the intent, and the chrome from `nativeUiChrome` (`toolFor` gains
   `UI_SPEC_URI → 'showCard'`).
   - Today's `writeAppRow` writes in the background and only logs a failure. For this card
     the helper awaits the write, because a press depends on the row (§6) and a card that
     disappears on reload is worse than no card. If the write fails, refuse with "The card
     could not be recorded; answer in Markdown." and publish nothing.
   - Then call `appSurface.open`. With the checks in step 1 passed and the intent far
     below the frame budget, the only way left for it to report the card as not shown is a
     sink that throws. In that case, rewrite the row with the `closed` outcome and refuse
     with that reason. The store keys an app row by its channel, thread, sender and
     `appId`, so the second write replaces the first. `UiSpecCard` renders nothing for a
     `closed` row. A reader that does not know the member, such as the session work
     summary, counts it as a closed card.
4. Return a short receipt such as `{ published: true, appId }`. The receipt does not repeat
   the spec, which keeps model context small. It also does not parse as an intent, so the
   ACP-stream projection never opens the same card a second time.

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
   nothing, for an unknown card or button, and for a card whose session is no longer the
   conversation's current one, for example after `/new`. The agent that would receive that
   press no longer has the card in its context.
3. The daemon starts the reader's turn and records the press provenance on the user turn.
   The transcript renders it as a press, for example "Pressed _Promote staging to
   production_". The agent's input is one marked line that also names the card, because
   the `showCard` receipt kept no spec in context and the card may be many turns old:

   ```text
   [Pressed "Promote staging to production" on the card "Deploy status"]
   ```

   Neither the reader nor the agent can mistake a press for typed words.

A platform click carries a token that names the card and button (§10) and joins this path
at step 2, so the Console and chat platforms share one press path.

### Admission

The press event is part of `webchat-ui-spec-v1`, so a relay or daemon without the feature
never carries it. The derived turn passes the same admission as a composer message: it
carries the relay-stamped author and queues behind a running turn. Two things differ from
a composer message. A press never steers a running turn. Its thread is the stored row's
thread, not one the client names.

### One press per card

The card's row is the only record of a press, which is why §4 awaits the row before it
publishes the card.

- **Accepting.** When the derived turn is admitted, including into the queue behind a
  running turn, the daemon writes `press: { pressId, buttonId, author, turnId }` on the row
  before it acknowledges. `author` is the relay-stamped reader.
- **Repeats.** A press with the recorded `pressId` from the same author is answered with
  the original acceptance and `turnId`, and starts nothing. This holds after a reconnect
  and after a daemon restart, because the record is on the row. The in-memory stream table
  that deduplicates composer sends by `turnId` gives neither guarantee, and it answers a
  repeat with `busy`, which a retried press must not receive. Any other press on a card
  that has a record is refused as already answered, naming the pressed button.
- **Settling.** When the derived turn starts, the daemon rewrites the row with the
  `completed` outcome and sends `app_resolved` on the press turn's own stream through
  `appSurface.settle`, which needs a stream and not a `LiveAppRegistry` entry. The Console
  applies `app_resolved` by `appId` across the whole transcript, and also when the stream
  that carried the card has ended, so every open tab disables the card's buttons. The
  event carries no button, so a tab marks the pressed one from the press provenance on the
  user turn, which every tab receives, or from the row's `press` record after a reload. If
  the reader cancels the turn while it is still queued, the daemon clears the record and
  the card is pressable again. Accepting a turn is not delivering it, the same distinction
  `NativeIntegrationAppCard` draws.
- **In the browser.** While a press awaits its acknowledgement, the card holds all its
  buttons pending, so one card never has two presses in flight. A refusal enables them
  again and shows why. A lost acknowledgement is retried with the same `pressId`. The
  answered state comes from the row, so the card stores nothing in `localStorage` and looks
  the same in every browser.
- Where the view has no live socket (history views, non-live sessions, shared read-only
  views), buttons render disabled. Link buttons stay usable.

## 7. Security model

- **No executable content.** The model chooses components and props from a closed catalog.
  It cannot supply HTML, script, CSS, class names, or component types. json-render renders
  through the registry, and `Text` goes through the same Markdown pipeline as agent
  replies, which skips raw HTML.
- **Validation on both sides.** The daemon refuses an invalid spec before the reader sees
  anything. The Console validates again because the transcript row is persisted data.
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
- **Chat platforms.** Card text is agent-authored, so each platform defuses it the way its
  existing cards do: mentions and broadcast tokens such as Slack's `<!channel>` or
  Discord's `@everyone` never notify anyone from a card (§10).
- **Size.** The structural limits in §3 bound both rendering cost and row size.

## 8. Data plane and persistence

The spec travels the same way a native form's intent does: from the daemon, on the
webchat stream through the relay, to the browser, and into the daemon's transcript store
as an app row. The press record (§6) is part of that row. On a chat platform the daemon sends the
rendered card through that platform's API, as it sends any reply. The Control Plane neither
receives nor stores it. Authorized transcript
reads proxy it like any other row. This keeps the invariant that agent output stays on
the data plane.

## 9. Compatibility and rollout

The relay and the browser decode the `app` frame against `McpAppCard`. A relay or Console
that predates the new `NativeMcpUi` member rejects the whole frame, so the reader sees
nothing while the agent believes it showed a card. The rollout therefore uses an explicit
relay feature and a per-turn client declaration:

- `protocol` adds `WEBCHAT_UI_SPEC_FEATURE = 'webchat-ui-spec-v1'`, re-exported for the
  relay–daemon handshake like `RD_WEBCHAT_IMAGES_V1`.
- The relay advertises it for its own Console, which ships with it.
- The daemon offers `showCard` only while the relay connection advertises it (§4). A daemon
  that is newer than its relay never offers the tool. A relay that is newer than its
  daemon advertises a feature that no tool uses.
- The Console declares `uiSpec` on each turn it starts, and the daemon publishes a card
  only on a declared turn (§4).

Chat platforms use neither the relay feature nor the declaration. The `uiCards` facet in
the daemon is their gate (§10).

What the declaration closes, and what remains:

- **A Console tab loaded before an upgrade** sends no declaration, so its turns get
  Markdown until the tab reloads. The agent is never told a card was published to it.
- **A second tab on the same conversation.** The declaration describes the tab that started
  the turn. An older tab that only watches the conversation drops the frame and shows the
  card after it reloads, from the transcript row. This is accepted for v1.
- **A Console downgraded below the feature.** The older Console does not know the member,
  fails to parse `nativeUi`, and shows the row as an unarmed app card. The "cannot be
  displayed" notice in §5 applies only to a Console that knows the member but not the
  spec's exact shape, such as a row written by a newer daemon.
- **A Console attached over AHP** is refused in v1 (§1). A deployment that sets
  `WEBCHAT_PROTOCOL=ahp` gets Markdown in those conversations until the AHP path in §10
  exists.

## 10. Chat platforms

The first phase also renders the card on Slack, Microsoft Teams, Google Chat, Discord and
Telegram. This section records why the existing system cards do not move to json-render,
and then how the UI spec card reaches those five platforms.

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

### First-phase platforms

Agent-authored cards are new, are display-first, and have one action, so they can share
one spec across platforms. The five platforms are the ones AgentConnect supports for which
the Chat SDK has a card adapter:

| Platform        | Rendering                                             | `Table`           |
| --------------- | ----------------------------------------------------- | ----------------- |
| Slack           | `cardToBlockKit` from `@chat-adapter/slack/blocks`    | a table block     |
| Microsoft Teams | `cardToAdaptiveCard` from `@chat-adapter/teams/cards` | an Adaptive table |
| Google Chat     | `cardToGoogleCard` from `@chat-adapter/gchat`         | monospace text    |
| Discord         | `cardToDiscordPayload` from `@chat-adapter/discord`   | monospace text    |
| Telegram        | written here: message text plus an inline keyboard    | monospace text    |

Lark, DingTalk, WeCom, WeChat, QQ and Mattermost have no Chat SDK adapter and are not in
this phase (§12).

### Converters only, not the Chat SDK runtime

The daemon converts a validated spec with `toCard` from `@json-render/chat` and then with
the platform's converter. Both are pure functions. Sending, connections, webhooks and
click routing stay in the existing platform modules, and nothing of the Chat SDK runtime
is started (§11).

- The daemon adds `@json-render/chat`, `chat`, and the four adapter packages, each pinned
  to an exact version.
- The Slack and Teams converters live in subpaths that import nothing else. The Google
  Chat and Discord converters are exported only from their package root, which also loads
  that platform's SDK, so the daemon imports them lazily on the first card. Google Chat adds
  `@googleapis/chat` as a new transitive dependency. `discord.js` is already one.
- Telegram's adapter does not export its converter, so its module renders the card itself.
  Telegram has no card format, so the result is formatted text followed by an inline
  keyboard.

### The `uiCards` facet

`TurnOutputSurface` gains one optional member beside `approvalCards`, `elicitCards`,
`capabilityCards` and `fillCards`, shaped like `CapabilityCardFacet`:

```ts
interface UiCardFacet {
  readonly limits: UiCardLimits
  // The card in the platform's own wire shape, opaque to core.
  render(card: UiCardModel): UiCardDraft
  post(place: UiCardPlace, draft: UiCardDraft): Promise<UiCardHandle>
  // Rewrites the posted card once a press is delivered.
  settle(handle: UiCardHandle, card: UiCardModel, pressed: { label: string; by: string }): Promise<void>
}
```

A missing facet means the session is never offered `showCard`. Five surfaces implement the
member in the change that adds it, so it is not extracted from a single implementer, and
no core `switch` learns a platform name.

Core does the same work for every platform:

1. Validate the spec with `UiSpecIntent` (§4, step 2).
2. Check the surface's `limits`, described below.
3. Replace each button `id` with a press token, and convert the spec with `toCard`.
4. Record the card row and await it, as on the Console path (§4, step 3).
5. Call `render` and `post`, and add the returned handle to the row. If the post fails,
   rewrite the row with the `closed` outcome and refuse.
6. Return the same `{ published: true, appId }` receipt.

The checks from §4 that are not about the Console still apply: output is not suppressed,
and a turn publishes at most four cards.

### Limits and refusals

A card that a platform cannot show in full is refused, never truncated. The refusal names
the limit, so the agent can shorten the card or answer in Markdown. `toCard` enforces the
counts it knows (`tables`, `fields`, `tableRows`, `tableColumns`) from the facet's
`limits`, and core checks the rest.

- **Message limits** come from each platform: for example Slack's 50 blocks, Discord's
  five buttons in a row and 4,096 characters in an embed description, and Telegram's 4,096
  characters in a message.
- **Tables as text.** Google Chat, Discord and Telegram have no table element in the
  format the card uses, so a `Table` becomes aligned monospace text. That text breaks on a
  narrow screen and with wide characters, so these three platforms refuse a table with more
  than 4 columns, more than 20 rows, or a rendered line longer than 48 characters. The
  refusal tells the agent to use a list. These numbers are starting values to adjust after
  the cards are seen on real clients.

### Text

`Text` content is Markdown. Each platform converts it with the converter its replies
already use, such as `markdownToTelegramHtml`, and not with the adapter's own, which left
a Markdown link unconverted in the spike (§12). That converter also applies the platform's
mention defusing (§7).

### Press tokens and clicks

- **Token.** A button's `id` in the posted card is a random token of at most 32 bytes,
  which fits Telegram's 64-byte `callback_data`, Discord's 100-character `custom_id` and
  the other platforms' limits. The daemon keeps the token's card and button beside the card
  row, and the platform never sees the `appId`.
- **Decoding.** `ChatCardAnswer` gains `{ kind: 'reply'; token: string }`. A click reaches
  the daemon the way that platform's existing card clicks do, through the relay's
  `platform_action` or the daemon's own connection, and the platform module decodes it.
- **Deriving the turn.** From the token the daemon follows §6 from step 2: it loads the
  stored row, takes the button's label, and starts a turn marked as a press. The author is
  the member who clicked, and the turn is admitted as a message from that member in that
  conversation would be. A click on the agent's own card counts as addressed to the agent.
- **One press.** The record on the row works as in §6. The platform's interaction id is the
  `pressId`, so a redelivered click starts nothing.
- **Settling.** When the derived turn starts, the daemon calls `settle`, which rewrites the
  posted card without its buttons and with a line naming the member and the label. A refused
  press is answered to the clicker alone where the platform allows it, as existing cards do.

### What stays excluded

A console continuation of a platform session shows no card on either surface (§1). A
platform session continued in the Console is the same case. Elicitation remains the way to
ask a question on every platform (§1).

### API and AHP clients

The agent chat API and AHP clients are refused in v1 (§4). A client joins the way the
legacy Console does: it declares that it renders UI spec cards, for example as a capability
in its protocol handshake, and that declaration lifts the `apiProtocol` refusal for it. For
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
  re-derivation in §10. Only its card converters are used (§10).
- **Hand-written renderers for all five platforms.** This avoids the new dependencies, at
  the cost of maintaining four card formats that the adapters already produce. It remains
  the fallback for a platform whose converter stops fitting, as it already is for Telegram.
- **Migrating system cards to json-render.** Rejected in §10.
- **A fenced `json-render` block inside Markdown.** This requires web changes only. However,
  the block would be delivered verbatim to any platform that receives the same reply, it can
  be validated only after the reader sees it, and the agent cannot learn whether it
  rendered.
- **json-render's inline JSONL patch stream** (`catalog.prompt({ mode: 'inline' })`). The
  daemon chunks text at paragraph boundaries for every platform, so JSONL lines would be
  split, and they would leak onto non-Console surfaces. Streaming a card while it is built
  is not worth a second output channel in v1.
- **An MCP App in a sandboxed frame.** This works for third-party servers, but it is the wrong
  shape for first-party structured output: the agent would author HTML, the card would
  occupy a live slot, and every interaction would go through a bridge.
- **A hand-written recursive renderer without json-render.** This is enough for v1's static
  catalog. json-render is chosen so that the spec format and the renderer already match
  what later versions need (§10, §12).
- **A Control Plane admin MCP tool.** This would route agent output through the Control
  Plane, contrary to §8.

## 12. Scope, validation, and open questions

### v1 scope

- Protocol: the schemas, the `uiSpec` field on the webchat send frame, the press event,
  the `press` record on the app row body, the press provenance on the user turn row, and
  the feature constant.
- Relay: the feature advertisement, the declaration copied onto the forwarded turn, and
  the roster check on a press.
- Daemon: the tool and its gates, the awaited card row, the press derivation and record,
  and the readers excluded in §4.
- Daemon platforms: the `uiCards` facet and its five implementations, the press token, the
  `reply` card answer, and the converter dependencies (§10).
- Web: the renderer, with a lint rule (`no-restricted-imports`) so that nothing outside
  `components/console/ui-spec/` imports `@json-render/*`.
- Text: the `getToolGuide` entry, and a [product conventions](../product-conventions.md)
  entry stating where cards appear, that a card too large for a platform is refused and not
  truncated, and that a press is recorded as a press, not as typed words.
- Threat model: an entry in `.oss-scanner/threat_model.md` for agent-authored native
  content and the reader-attributed press.

### Validation

- Protocol unit tests accept the example spec and reject: an unknown component, an extra
  prop, a `$state` expression, a non-`Card` root, a nested `Card`, a child type its parent
  does not allow, a dangling child, a shared child, a cycle, an unreachable element, a
  duplicate button `id`, a malformed element id, an empty container, a `Table` row whose
  length differs from `headers`, a `value` on a `Button`, a `javascript:` URL, and each
  size limit.
- Daemon unit tests cover:
  - the tool absent without the relay feature;
  - refusal outside a webchat turn, in a console continuation, on a turn with any
    `apiProtocol`, on a turn without a `uiSpec` declaration, and for a fifth card in one
    turn;
  - zod issues returned as a tool error;
  - a valid call recording one app row and then opening exactly one card, with `orgId`
    taken from the agent's organization;
  - a failed row write refusing the call and publishing nothing;
  - no `LiveAppRegistry` entry, and a UI spec row that `reviveAppRow` never revives;
  - the receipt not parsing as an intent;
  - a press taking the `label` from the stored row, recording provenance on the user turn,
    and refusing an unknown card, an unknown button, a card from another conversation, a
    card of another agent, or a card from a session the conversation has left;
  - a press admitted like a composer message: the relay-stamped author, queued behind a
    running turn and acknowledged as accepted, never steering, and in the stored row's
    thread;
  - a repeated `pressId` returning the original acceptance and starting no second turn,
    including after a restart;
  - a different press on a card with a record being refused, and a cancelled queued press
    making the card pressable again.
- Platform tests cover, for each of the five platforms:
  - the example spec rendering to the expected payload, with tokens in place of button
    ids;
  - a card over each limit being refused with the limit named, and a wide table being
    refused on the three monospace platforms;
  - `Text` Markdown going through the platform's own converter, and a broadcast mention
    being defused;
  - a click decoding to the `reply` answer, deriving the label from the stored row, and
    starting a turn authored by the member who clicked;
  - a redelivered interaction starting no second turn, and a second press being refused;
  - `settle` rewriting the card without buttons;
  - a failed post leaving a `closed` row and a refusal.
- Relay unit tests cover a press whose `agentId` is not on the conversation's roster being
  refused before it is forwarded, and the `uiSpec` declaration reaching the forwarded turn.
- Web tests cover:
  - every component renders, `Text` Markdown skips raw HTML, and a Markdown image renders
    as a link with no `img` element;
  - a composer message carries the `uiSpec` declaration;
  - an invalid persisted spec degrades to the notice;
  - a UI spec card registers no pending action and shows no Waiting or Done state;
  - a press sends only `{ agentId, appId, buttonId, pressId }`, holds every button pending
    until it is acknowledged, and enables them again with the reason after a refusal;
  - a retry of the same press reuses its `pressId`;
  - a settled card shows the pressed button from the row, with nothing in `localStorage`;
  - buttons are disabled without a live socket;
  - a press renders in the transcript as a press.
- Acceptance: a local webchat conversation in which Claude and Codex each show a card,
  repair a deliberately invalid spec after the refusal, and continue after a button press.
  Check the result on mobile and in dark mode. On each of the five platforms, post the
  example card from a test workspace, press a button, and confirm the rewritten card.

### Later candidates

These are not designed here. Each needs its own review.

- `uiCards` for Lark, DingTalk, WeCom, WeChat, QQ and Mattermost, each hand-written.
- A real table on Google Chat built from its grid widgets instead of monospace text.
- Cards for a Console attached over AHP, and for other declaring clients (§10).
- `Button.value`, with the full text shown to the reader before the press.
- `Image`, after a decision on fetching agent-chosen hosts, and `Chart`.
- Local state and form inputs (`$state`, `$bindState`, text and select inputs) with a
  `submit` action, in the Console only, since chat cards have no inputs.

### Spike results

A spike against `@json-render/core`, `@json-render/react` and `@json-render/chat` 0.23.2
settled the questions this proposal had left open. json-render fits, so the hand-written
renderer from §11 is not needed.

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

A second spike, against Chat SDK 4.45.0 and its Slack, Teams, Google Chat, Discord and
Telegram adapters, converted one spec with a title, Markdown text, fields, a table, a
divider, two buttons and a link button:

- **Converters are callable on their own.** `cardToBlockKit`, `cardToAdaptiveCard`,
  `cardToGoogleCard` and `cardToDiscordPayload` each returned a payload without the
  adapter being constructed. Each adapter also exports a fallback-text function. The
  Telegram adapter exports no converter.
- **Import cost.** The Slack and Teams subpaths import no other package. The Google Chat
  and Discord package roots load their SDKs and took 125 ms and 250 ms to import.
- **Buttons.** The button `id` becomes Slack's `action_id`, Teams' `data.actionId`, Google
  Chat's action function and Discord's `custom_id`, unchanged and without a card id, which
  is why §10 replaces it with a token first.
- **Tables.** Teams received a native table and Slack a `data_table` block. Google Chat
  and Discord received aligned text.
- **Markdown links.** The Slack and Google Chat output kept `[text](url)` as written, which
  those platforms do not render as a link, so §10 uses each platform's own converter.

Not covered by the spikes: posting a converted card to a real platform, including whether
Slack accepts the `data_table` block, and each platform's exact limits, which the build
PR takes from the platform's documentation. Also not covered: the Console components themselves, the Next.js lazy loading, and
the bundle size json-render adds to a page that shows a card.
