# Console styling conventions (Tailwind migration)

The console is migrating from inline `style={{}}` objects to Tailwind 4 utility
classes. Design tokens stay in `src/app/globals.css` (`:root` + the
`data-theme='dark'` remap) and remain the single source of truth — utilities
reference them, never restate them.

## Golden rules

1. **Colors always go through tokens, via var-shorthand utilities.**
   `bg-(--surface-card)`, `text-(--text-secondary)`, `border-(--border-subtle)`,
   `border-t-(--brand)`. Never resolve a token to hex. Literal colors that had
   no token stay literal: `text-[#cdd6e0]`, `text-white`.
   Var-shorthand is used for **color positions only** — sizes are always
   literal (`text-[13px]`, never `text-(length:--x)`).

2. **`font:` shorthand decomposes to four utilities — the line-height part is
   mandatory.** The CSS `font:` shorthand resets `line-height` to `normal`
   when no `/LH` is given, while Tailwind preflight sets `html { line-height:
1.5 }`. So:
   - `font: '600 16px var(--font-sans)'` → `font-sans text-[16px] font-semibold leading-normal`
   - `font: '400 13px/1.55 var(--font-sans)'` → `font-sans text-[13px] font-normal leading-[1.55]`
   - `font: '500 11px var(--font-mono)'` → `font-mono text-[11px] font-medium leading-normal`
     **`leading-normal` is redefined in our `@theme` to CSS `normal`** (not
     Tailwind's stock 1.5) because replicating the shorthand reset is what the
     whole console needs. Omitting it changes vertical rhythm.
     A bare `fontSize: 12` (no shorthand) translates to `text-[12px]` with **no**
     leading utility — those elements inherited 1.5 before and must keep doing so.
     (Side effect, accepted: the shorthand also used to reset
     `font-feature-settings`; utilities restore inheritance of the body's
     `'cv01','ss03'` — a consistency fix, not a bug.)

3. **Spacing/size: multiples of 4px use the scale, everything else is arbitrary
   px.** `gap: 8` → `gap-2`, `padding: 16` → `p-4`, `width: 40` → `w-10`,
   `minHeight: 72` → `min-h-18`; but `gap: 7` → `gap-[7px]`, `padding: '13px
14px'` → `px-[14px] py-[13px]`, `width: 46` → `w-[46px]`. Never rem literals.

4. **Radius maps to the token scale** (globals.css `:root` overrides Tailwind's
   defaults, so these resolve to the app values): 4 → `rounded-xs`, 6 →
   `rounded-sm`, 8 → `rounded-md`, 12 → `rounded-lg`, 16 → `rounded-xl`,
   999/`'50%'`-on-a-square → `rounded-full`. Odd values stay arbitrary
   (`rounded-[7px]`).

5. **Shadows always use the var-shorthand**: `shadow-(--shadow-xs)`,
   `shadow-(--shadow-md)`, … Never the named `shadow-xs`/`shadow-sm` utilities:
   Tailwind inlines its own default shadow values at build time (to inject the
   `--tw-shadow-color` machinery), so those IGNORE the app's `--shadow-*`
   tokens — and with them the dark theme's deepened shadows. (Radius named
   utilities are safe — they reference `var(--radius-*)` at runtime; verified.)

6. **Borders**: `border: '1px solid var(--border-subtle)'` → `border
border-(--border-subtle)` (preflight supplies `solid`). Dashed → add
   `border-dashed`. Single side → `border-t` etc. `border: 0` → `border-0`.
   The ellipsis trio `overflow:hidden; textOverflow:ellipsis;
whiteSpace:nowrap` → `truncate`.

7. **One breakpoint: `desktop:` (≥769px) / `max-desktop:` (≤768px).** The stock
   `sm:`–`2xl:` variants are **disabled** in `@theme` — the app's mobile
   boundary is `max-width: 768px` (see `useIsMobile`), and stock `md:` would
   disagree at exactly 768px. Inside an `if (isMobile)` fork you normally need
   no variant at all. The one exception is `wide:` (≥1316px, `@theme` in
   `globals.css`) — the session detail page's nav·body·dock three-column
   threshold; below it the dock collapses to an overlay (right drawer, or a
   bottom sheet at ≤768px). It is scoped to that one layout, not a second
   general breakpoint. Its value is arithmetic, not taste:
   `240 rail (expanded) + 60 .content padding + 26 gap − 30 dock-track bleed + 380 min dock + 640 transcript floor`,
   mirrored by `DOCK_WIDE_MIN` in `components/console/dock/dock-width.ts` (a test
   asserts the two agree). Above the threshold the dock's APPLIED width is clamped
   so the transcript keeps that 640px floor — change either number in both places.

   The dock's own width is the one size that does **not** ride an inline `style`
   despite being data: it is the `--dock-width` property, set on `<html>` by the
   `(app)` layout's pre-paint script (`DOCK_WIDTH_INIT`) and spent through
   `w-[var(--dock-width)]`. localStorage does not exist during SSR and React 19
   will not patch a mismatched inline style over server markup, so a width React
   rendered would paint at the default for a round-trip. Keep it a property.

8. **What stays as inline `style`**: values computed from data — status colors
   from a map, `orgColor(id)`, progress-bar `width: pct%`, grid templates held
   in a variable. Boolean toggles do NOT qualify: write a ternary between two
   complete literal class strings (`c.enabled ? '' : 'opacity-55'`). **Never
   assemble a class name from fragments** — Tailwind's scanner only sees full
   literals in the source text. (A `const GRID = 'grid-cols-[2fr_1fr_44px]'`
   literal is fine; `` `grid-cols-[${x}]` `` is not.)

9. **Semantic classes** (`card`, `row`, `mono`, `fld`, …) stay where
   they're used; they now live in `@layer components`, so utilities on the same
   element override them (`className="psub mt-0"` works). Don't re-implement an
   existing semantic class with utilities — compose with it.

10. **`if (isMobile)` forks are style-only in this migration** — translate the
    styles inside both branches, never merge, drop, or restructure the
    branches themselves.

11. **The mobile CSS hacks in globals.css** (`[style*='grid-template-columns:
1fr 1fr']`, `div:has(> .card.stat)` — both `!important`) target inline
    styles / class structures. When migrating the code they target, express
    the same responsive behavior with utilities in the same change: modal
    two-up form grids → `grid grid-cols-1 desktop:grid-cols-2` with full-width
    fields `desktop:col-span-2`; stat strips → `grid grid-cols-2
desktop:grid-cols-4`. The hack rules stay in globals.css (harmless — they
    agree with the utilities) until the final cleanup pass removes them.

12. **No new globals.css classes** for one-off styling. If something genuinely
    can't be a utility (rare), keep a minimal inline `style` with a comment.

13. **Hover/press states and motion come from the design system, not per
    component.** The tokens are `--duration-fast|normal|slow` (120/200/320ms)
    and `--ease-standard|out|in-out`; `@theme` points Tailwind's bare
    `transition-*` utilities at fast + standard, so `transition-colors` is
    already correct and **`duration-*` utilities should not appear** — a literal
    duration is how the console drifts back apart. globals.css carries one
    grouped `transition: var(--transition-interactive)` rule listing every
    interactive class; add new ones to that list rather than writing a local
    `transition:`. The hover VALUES are fixed per control kind:

    | Kind                                                                | Hover                                                    |
    | ------------------------------------------------------------------- | -------------------------------------------------------- |
    | Solid button (`.dsbtn-primary`)                                     | `--brand-hover` (one step darker)                        |
    | Bordered control (`.iconbtn`, `.chip`, `.selbtn`, `.sso`)           | `--surface-hover` + `--border-strong`                    |
    | Ghost row (`.dmi`, `.fopt`, `.row.click`, menu items, `SendButton`) | `--surface-hover`                                        |
    | Card that navigates (`.card.click`)                                 | `--border-strong` + `--shadow-md` — a lift, never a fill |
    | Tab / segment (`.tab`, `.pill`)                                     | `--text-primary` only                                    |
    | Rail item on plum (`.navitem`)                                      | `rgba(255,255,255,0.04)` (`.on` is 0.07)                 |

    A `prefers-reduced-motion` block at the end of globals.css collapses every
    transition to one frame; end states are unchanged, so nothing needs a
    reduced-motion variant of its own.

14. **`title` is the console's tooltip API.** `components/console/Tooltip.tsx`
    mounts once in the shell, lifts each `title` off its element on hover, and
    re-renders it on the tokens above after a 120ms dwell (the browser's own
    tooltip waits ~1s and ignores the theme). So keep writing plain
    `title="…"` — don't hand-roll a hover popover, and don't add a
    `duration-*`/delay of your own. A hint that needs rich content, or that a
    tap must be able to open, is the exception: it is a `useHoverCard` with
    `focus` (rule 28), as `OutputModeHelp.tsx` is. Do not write a `group-hover`
    card positioned with `absolute`: a dialog's scroll body clips it.

    Three hints place themselves on purpose, because they follow something other
    than their trigger: the conversation map's tip in `TranscriptNav`, the
    section map's tip in `PageAnchors` (rule 32) and the node and link cards on
    the `ReachabilityCanvas`.

    The layer only restyles hints that were already doing tooltip work — it is
    not a reason to add `title` to something that had none. Where a `title`
    exists for another purpose and would only repeat text the user can already
    read, omit it in that state. The nav rail, for example, sets `title` only
    while collapsed, so icon-only controls use the themed tooltip and expanded
    labels stay silent. When a focused row contains several titled descendants,
    mark its intended focus hint with `data-tooltip-focus`; the layer ignores
    responsive copies hidden by CSS. Mark a whole subtree `data-no-tooltip` only
    when its titles must remain available to the browser without entering this
    layer. Hints open above their control; mark a bar `data-tooltip-below` where
    they would cover other controls.

15. **JSX whitespace after an inline element (SWC gotcha).** Turbopack/SWC
    drops the space in `</span> long text…` when that text run wraps to the
    next source line (Babel would keep it — and prettier assumes Babel
    semantics, so it happily collapses `{' '}` into exactly this broken
    shape). When prose follows an inline `<span>` and is long enough to wrap,
    write the space as the entity `&#32;` (`</span>&#32;will be removed …`) —
    prettier preserves it and SWC can't trim it. Short same-line text
    (`</span> to confirm`) and expression neighbours (`</span> {expr}`) are
    unaffected.

16. **Focus and selection are quiet; magenta is not a focus colour.**

    | Kind                                                     | Treatment                                                                                                                                                                             |
    | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
    | Field (input, select, textarea, composer `focus-within`) | border one step darker than at rest (`--border-default` → `--border-strong`, `--border-strong` → `--border-focus`) + `shadow-(--focus-shadow)`; an invalid field keeps its red border |
    | Button, icon button, toggle, link                        | `focus-visible:shadow-(--focus-ring) focus-visible:outline-none`; mouse focus shows nothing                                                                                           |
    | Selected card / row / option / picker item               | `--border-strong` + `--surface-hover`, no shadow                                                                                                                                      |

    Magenta stays for the primary button, checked/on states and the active tab or
    nav indicator. `--brand-ring` is legacy — never use it for focus. A control with
    no focus style of its own falls back to a base `:focus-visible` outline in the
    same gray, so don't leave the browser's blue ring showing.

17. **A modal layer is a `Dialog`.** `components/ui/Dialog.tsx` owns the
    backdrop, the focus trap, handing focus back, the Escape stack and the
    dialog's accessible name. None of that is written at a call site.
    - Open one with `<Dialog onClose={…}>` and give it a `<DialogHeader>`:
      `icon` + `tone`, or `leading` for an avatar or mark, plus `subtitle` and
      `actions`. A yes/no question is `ConfirmationDialog`.
    - Do not write `.scrim`, `.modal` or `.modalhead` by hand, `aria-modal`, a
      `keydown` listener for Escape, or `window.confirm` / `alert` / `prompt`.
    - A drawer is `<Dialog bare scrimClassName=… onEscape=…>`;
      `EvaluationsDrawer` is the pattern to copy.
    - A phone's bottom sheet is `<BottomSheet onClose=… ariaLabel=…>` from
      `components/ui/BottomSheet.tsx`. It draws the grab handle and the home
      row, closes on a press on the backdrop, and renders nothing at desktop
      width. Do not hide a `Dialog` with `desktop:hidden`: its focus trap would
      stay.
    - Anything that takes focus above a dialog (a menu, a picker, a drawer, a
      nested dialog) portals into `useOverlayRoot()`, not `document.body`, and
      claims Escape for itself, with `EscapeLayer` or by being a `Dialog`. A
      `DropdownMenu` (rule 26) or a menu built on `AnchoredFlyout` gets both.
    - Content hosted by `ModalProvider` passes its own `onClose` to
      `DialogHeader`; the host's is a different function.
    - Only `components/ui` imports `@radix-ui/*`, and `components/ui` imports
      nothing from `components/console`.
    - `Dialog` and `EscapeLayer` are Radix layers. They share one stack with
      every menu, flyout and popover, so whichever opened last takes Escape,
      whatever kind it is. Do not listen for Escape on `window` or `document`
      to get ahead of that stack.
    - A control inside a dialog that uses Escape itself, such as a suggestion
      list or an inline edit, calls `preventDefault()` in its own `keydown`.
      The dialog decides only after the key has bubbled up, so it stays open.
    - A test sends Escape as a bubbling `keydown` from the focused element.

    A few layers are hand-written on purpose and are not patterns to copy: the
    decision chain sheet (it isolates what is beneath with `inert`), the image
    lightboxes, `SessionDock`'s mobile mode, the heads of the decision rules
    dialogs, and the heads whose title is not 16px (Change plan and its plan
    picker, the session, artifact and agent share dialogs, keyboard shortcuts,
    Connect your AI).

18. **Use `Segmented` for a single choice in a pill bar.** Give it a localized
    `ariaLabel`, a controlled `value`, `onChange` and `options`. Use `size="sm"`
    for compact fields. Keep independent toggles and multi-select controls separate.

19. **Use `RadioGroup` and `RadioItem` for single-choice cards.** Name the group
    with `aria-label` or `aria-labelledby`. Keep layout and styling at the call
    site. Put independent actions, such as a documentation link, beside the item.

20. **Use `Tabs`, `TabList`, `TabTrigger` and `TabPanel` for in-page tabs.**
    Name the list. Match panel values to triggers. A shared panel takes the full
    list of `values`. For drafts that must survive a switch, use `forceMount`
    with an explicit `hidden` condition. Route links use a named `nav` and
    `aria-current="page"` on the current link. Keep SessionDock's own keyboard handling.

21. **Use `Select` for a custom single-choice dropdown.** Draw the trigger
    `<button>` and each row's content; `Select` owns the list, the arrow keys,
    Enter, Escape and where it opens. Add `searchable` for a long list. Do not
    write another `.fmenu` with its own key handling: it clips inside a scroll
    container, and one that forgets Escape closes the dialog around it. A native
    `<select>` stays the first choice when plain text rows are enough.
    - A list `Select` cannot draw, such as a multi-select or one whose rows the
      caller fetches, is an `AnchoredFlyout` (rule 27) around the caller's own
      list. `.fscrim` is gone; `.fmenu` remains for the suggestion list under a
      text box only.
    - A text box that suggests as you type takes its keys and ARIA from
      `useCombobox` (`components/ui/useCombobox`): spread `inputProps`,
      `listProps` and `optionProps(option)`, and call `queryChanged()` from
      `onChange`. The caller keeps the query, filters, and draws the list where
      it belongs. Focus stays in the box, and Escape closes the list before the
      dialog around it. Radix has no combobox primitive, so this hook is ours.
    - The composer's `@` and `/` pickers keep their own hooks, whose keys depend
      on the caret. Spread the hook's `fieldProps` on the textarea and pass its
      `listId` to the menu, so a screen reader hears the highlighted row.

22. **Name every form field, and use the shared field and button styles.**
    - A text input, textarea or native `<select>` needs a programmatic label.
      Make its visible `fldlbl` a `<label className="fldlbl" htmlFor={id}>` and
      give the control that id, from one `useId()` per component with a suffix
      per field (`${fid}-name`, or `${fid}-${i}` in a list). With no visible
      label, give the control an `aria-label`.
    - A field with a hint or an error is `Field` from `components/ui/Field.tsx`:
      `<Field label hint error>{(control) => <input {...control} />}</Field>`.
      It names the control, links the hint and error through
      `aria-describedby`, sets `aria-invalid` and owns their styles. New fields
      use it too; a non-function child gets a `span` caption for a group.
    - Do not wrap the whole `.fld` in a `label`: its hint, error and prefix text
      would join the field's name. Existing `label.fld` wrappers with nothing
      but the label and the control are fine. A `fldlbl` over a button or radio
      group stays a `span`; name the group as rules 18 and 19 say.
    - A bordered form field uses `.inp`, with `.inp mn` for mono text. Search
      boxes (`.fsearch`), a bare input inside a `div.inp` and the waitlist's
      `wl-input` are the exceptions.
    - An invalid field sets `aria-invalid` on the control (`Field` does it from
      `error`) and `.inp` draws the red border from that, on the control or a
      wrapping `div.inp`. Never write `border-(--status-error)` on an `.inp`,
      and set `aria-invalid` only once the field has been validated, not on an
      untouched empty field.
    - A button with the `dsbtn` look is `<Button>`. It takes `title` and
      `data-*`, so do not write the classes by hand.
    - There is no testing-library: a test checks a field's name through
      `input.labels` or `getAttribute('aria-label')`.

23. **A copy button is `CopyButton`.** `components/ui/CopyButton.tsx` owns the
    clipboard write, the check icon, the Copied label, how long it shows and
    the screen-reader announcement; pass the button's look as `className`, a
    `label` for a text button or an `ariaLabel` for an icon button. A value
    shown in a field with a copy button beside it is `CopyField`. When the
    trigger has to be a `<Button>`, use `useCopy()` from `lib/use-copy.ts`
    instead. Do not call `navigator.clipboard` with your own Copied state.

24. **An on/off switch is `Toggle`.** `components/ui/Toggle.tsx` wraps the
    Radix Switch, which owns `role="switch"` and `aria-checked`; `.dstoggle`
    draws it. Name it with `ariaLabel`, and do not write `role="switch"` by
    hand. It submits no form value.

25. **Import `Icon`, `Avatar`, `Button` and `Toggle` from `@/components/ui`;
    import everything else in `components/ui` by its own path**, such as
    `@/components/ui/Dialog`. A file inside `components/ui` imports its
    siblings by relative path, never through the barrel.

26. **A menu behind a button is `DropdownMenu`.** `components/ui/DropdownMenu.tsx`
    wraps the Radix menu. It owns the arrow keys, typeahead, Escape, a click
    outside, placement and handing focus back to the trigger.
    - Pass the trigger element as `trigger`, with no `onClick` or `aria-*`
      state of its own, and give the menu an `ariaLabel`. Pass `open` and
      `onOpenChange` only when something else opens or closes it.
    - Rows are `MenuItem` (`danger` for a destructive one; `asChild` around a
      `Link` or `<a>`), `MenuRadioGroup` with `MenuRadioItem` for a single
      choice, `MenuSeparator`, `MenuLabel`, and `MenuSub` or `MenuSubmenu` for
      a nested list. Put an action in `onSelect`; the menu closes by itself,
      unless the handler calls `event.preventDefault()` to stay open.
    - A filter box is `MenuSearch`. Its menu clears a query on Escape through
      `onEscapeKeyDown`.
    - Style with `className`, `.dmenu` and `.dmi` by default. Place with `side`,
      `align` and `sideOffset`, never with `absolute`, `top-*` or `right-*`.
    - It is not modal, and its own backdrop takes the press that closes it,
      from the click rather than the pointerdown: a touch outside would
      otherwise land its click on the control under the finger.
    - Do not write a click-catching backdrop, an outside-click listener, a
      `keydown` handler for the arrows or Escape, or `role="menu"` by hand.
    - Escape and focus while a menu is open: the menu takes Escape first and
      marks it handled, so the `Dialog` or `EscapeLayer` under it stays open.
      After an item runs, focus goes back to the trigger, unless the item moved
      it on, for example into a `Dialog` it opened. That dialog hands focus back
      to the menu's trigger when it closes.
    - The menu portals out of the page, so a test looks for its rows in
      `document`, not in the component's container.

    One menu is hand-written on purpose: `ThreadRootActions`, which opens on a
    long press and has no trigger.

27. **Anything else that pops out of a trigger is `AnchoredFlyout`.**
    `components/ui/AnchoredFlyout.tsx` runs on Radix Popover. Radix places it,
    flips it at the viewport edge and follows the trigger as the page scrolls.
    It handles Escape for the flyout alone, closes on a press outside, and
    portals into `useOverlayRoot()`.
    - Use it for a flyout that holds more than a list of actions: a panel of
      settings (`role="dialog"`), a list that owns its own keys
      (`role="group"`, as `Select` does), or rows with controls of their own.
      A plain list of actions is a `DropdownMenu`.
    - The caller draws the trigger from `toggle`, `open` and `menuId`, and
      closes with `close()`; `close(true)` also hands focus back. Pass `open`
      and `onOpenChange` when something outside opens or closes it, such as
      a composer that keeps one picker open at a time.
    - It is not modal. It sets no focus trap, and a backdrop takes the press
      that closes it, so nothing under it fires. Moving focus elsewhere does not
      close it. Tab from its last control wraps to its first, and Shift+Tab
      back; Escape leaves it.
    - Focus on open: a `menu` takes it at its checked or first item, a `dialog`
      at its first control, and a `group` keeps what its own list focused.
    - Size it with `width`, `matchTriggerWidth` and `maxHeight`. Radix measures
      the height, so there is no estimate to pass.
    - A split button is one flyout: draw both halves inside `trigger` and give
      each `toggle`, as `WorkspaceScopePicker` does. The flyout anchors to the
      whole box and hands focus back to its first button.

28. **Details on hover are `useHoverCard`.** `components/ui/HoverCard.tsx`
    keeps the dwell before opening and, for an `interactive` card, the grace
    that lets the pointer cross onto it. Radix Popover places the card, keeps
    it in the viewport and portals it into `useOverlayRoot()`. Escape or a press
    outside closes the card alone.
    - Spread `triggerProps` on the trigger, render `card(content)` beside it,
      and call `hide()` when the trigger opens something of its own.
    - Pass `focus` for a hint that keyboard users need too; the card never
      takes focus. Pressing its trigger opens the card or keeps it open, so
      leave `focus` off a trigger with an action of its own. A label/value grid
      is `HoverCardRows`.
    - An info button's hint passes `focus`, and `side: 'top'` to stay off the
      field it explains. The card exists only while it is up, so point the
      button's `aria-describedby` at an `sr-only` copy of the hint that is
      always there; `CompactFieldLabel` is the pattern to copy.
    - A plain `title` stays a `title`: the console's `TooltipLayer` draws
      every one of them.

29. **A row of buttons that stay pressed is a `ToggleGroup`.**
    `components/ui/ToggleGroup.tsx` wraps the Radix ToggleGroup. It is one tab
    stop, and the arrow keys move between its items.
    - `type="multiple"` is for chips that turn on and off on their own, such as
      chart series, platforms or answers; each item gets `aria-pressed`.
    - `type="single"` is for one choice among buttons that act at once, such as
      a view, a browser tab or a category. Its items become `role="radio"` with
      `aria-checked`, and pressing the chosen item again keeps it chosen. Use a
      value other than `''` for an "All" item.
    - A single group is always controlled: it takes `value` and never
      `defaultValue`, because Radix clears an uncontrolled choice before the
      wrapper can keep it. The props type enforces this.
    - Name the group with `aria-label` or `aria-labelledby`, and style each
      `ToggleItem` with `className`.
    - Choice cards stay a `RadioGroup` (rule 19), and a pill bar stays
      `Segmented` (rule 18). A lone on/off button keeps `aria-pressed` on its
      own `<button>`.
    - Not converted, on purpose: rows inside a picker or flyout list that
      handles its own keys, the reachability canvas's nodes, buttons mixed with
      other controls in one row (the composer's recipients, the header's agent
      focus), and the chips on an elicitation card, which pick at once or hold
      a pick until Submit.

30. **A page header's hover-or-tap panel is `HeaderPopover`.**
    `components/ui/HeaderPopover.tsx` holds `useHeaderPopover()`. Hovering
    with a mouse or focusing the trigger shows the panel, a tap or click pins
    it, and Escape dismisses it until the pointer and focus have left. Radix
    Popover places the panel, portals it into `useOverlayRoot()`, and closes it
    on Escape or a click outside. A panel pinned by a touch or a pen sits over
    a backdrop that takes the tap that closes it, so nothing under it fires; a
    mouse click outside still reaches what it lands on.
    - Spread the trigger's props from the `trigger` render prop, and put the
      panel's content in `children`.
    - Pass `onEnter` to close a sibling header popover, so only one is open at
      a time; pass `openOnFocus={false}` where only a click should pin it.
    - The panel never takes focus on its own. It is portaled, so Tab from an
      open trigger goes to its first control, Shift+Tab from that control back
      to the trigger, and Tab from the last control on to what follows the
      trigger. It mounts only while open, so a test opens it before reading
      it.
    - Session Details, Requests, the people behind the header faces and
      artifact Details use it. Do not write another `absolute top-full`
      panel with a padding bridge, a document `mousedown` listener or an
      Escape `keydown` listener.

31. **Every page and component holds in both themes.** Dark is a remap of the
    semantic tokens under `:root[data-theme='dark']` in `globals.css`; nothing
    else switches. A change is not done until it reads well in light and dark.
    - **A page outside the console shell opts in.** The attribute is set only
      while the shell or `ThemeSync` is mounted. A new route directory beside
      `(app)` gets a `layout.tsx` that re-exports the sign-in layout
      (`export { default } from '../login/layout'`), or it stays light on a dark
      device. `src/theme-coverage.test.ts` fails when one is missing; add a
      route to its exemptions only when the page never paints themed content.
    - **A literal color needs a surface that is the same in both themes.**
      White on `bg-(--brand)`, the ink of a fixed dark rail, viewer or code
      block, a brand logo and the white plate under an uploaded image qualify.
      Text, an icon or an SVG fill that sits on a token surface
      (`--surface-*`, a `-soft` tint) takes a token.
    - **When no token fits, add one to both blocks** — `:root` and the dark
      remap — instead of writing a hex with a dark override beside it. A token
      defined in one block only resolves to nothing in the other theme.
    - **Text on a soft status tint uses the `-text` token**:
      `--status-online-text`, `--status-paused-text`. The solid status color
      is for dots, borders and fills; a light-theme hex is unreadable on the
      dark tint.
    - **An SVG takes its fill from a utility**, `fill-(--token)` or
      `stroke-(--token)`, not from a hex in a `fill` attribute. The brand
      wordmark uses `--wordmark-ink` and `--wordmark-accent`; pass `inverse`
      only on a surface that is dark in both themes.
    - **Check both themes before sending.** Switch with the theme button in the
      rail footer, or emulate `prefers-color-scheme` for a page outside the
      shell, and look for a light plate, text near its background's color, and
      a logo or icon that disappears.

32. **A long page's section map is `PageAnchors`.** `components/ui/PageAnchors.tsx`
    draws one tick per section in the page's right gutter, marks the section in
    view, names a tick on hover or focus and scrolls to its section on a press.
    - Render `<PageAnchors />` once, as a direct child of the page's root, and
      give each section `data-anchor={t('itsTitle')}`. The map reads the
      sections from the tree, so one that renders on a condition needs nothing
      more, and a component that owns its section marks it itself.
    - It finds the pane that scrolls the page on its own, and draws nothing on
      a phone, for fewer than three sections or while the page fits its pane.
    - A section that renders once per form factor takes the attribute on its
      desktop copy alone; the map skips a section CSS hides.
    - The conversation's turn map in `TranscriptNav` is a separate component
      with a turn's own rules. Do not use it for a page.

## Worked example

```tsx
// Before
<span style={{ width: 30, height: 30, borderRadius: 7, background: 'var(--surface-sunken)',
  border: '1px solid var(--border-subtle)', display: 'flex', alignItems: 'center',
  justifyContent: 'center', flex: 'none' }}>

// After
<span className="flex h-[30px] w-[30px] flex-none items-center justify-center rounded-[7px] border border-(--border-subtle) bg-(--surface-sunken)">
```

Reference migrations: `components/console/modals/AddDaemonModal.tsx`,
`components/console/views/CronsView.tsx`.

## Checks

Per file: `pnpm --filter @agentconnect.md/web exec tsc --noEmit -p tsconfig.json`
and `pnpm exec oxlint <file>`. Visual verification (light/dark ×
desktop/mobile, mock + no-auth stack) is done centrally after each batch.

After adding or changing a dialog, run this from `packages/web`. It should list
only the layers rule 17 names as hand-written:

```bash
grep -rnE 'aria-modal|className=["{]`?([^"]* )?(scrim|modal|modalhead)[ "]' src --include='*.tsx' --exclude='*.test.tsx' --exclude-dir=ui
```
