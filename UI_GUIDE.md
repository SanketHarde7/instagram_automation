# UI_GUIDE.md: Reply Studio

Read with SPEC.md and AGENTS.md. This guide replaces any earlier UI instructions.

## 1. What this product is
A local control room for ONE person who must trust software with their main Instagram account.
Every screen answers: Is it running? What happens next? Is my account safe? Does anything need me?
Calm, precise, dense enough to scan. Not a marketing page.

## 2. Allowed libraries (only these)
- lucide-react (icons)
- sonner (toasts)
- @radix-ui/react-dialog, react-tooltip, react-switch, react-alert-dialog, react-dropdown-menu
Styling stays plain CSS with tokens. No Tailwind, no component kit. Fonts bundled locally.

## 3. Tokens (define once, never hardcode values in components)
Color
- bg #0F1218, surface #171B23, raised #1F2430, border #2B3140
- text #E8EBF2, muted #9AA3B5
- accent #6E8BFF (actions only)
- ok #3FBF87, warn #E5A63D, danger #E5606A (status only, always with icon + word)
Type: Inter; 12 / 14 / 16 / 20 / 28; weights 400, 500, 600. Tabular numbers for counts and timers. Sentence case.
Spacing: 4, 8, 12, 16, 24, 32. Radius: 6 controls, 10 panels, full for status pills.
Motion: 120-180ms ease-out, only in response to a user action or a real state change. Respect prefers-reduced-motion.

## 4. App shell
- Sidebar: full viewport height and sticky (current bug: its background ends before the page does). Icon + label per item, review count badge, engine status at the bottom.
- Collapses to icons below 1100px.
- Top of every page: title, one-line purpose, page actions on the right.
- Content max-width 1200px, centered.
- DRY RUN / LIVE is visible on every page. Show it once in the sidebar plus one slim banner on Dashboard.

## 5. Signature element: the send queue
On Dashboard, a vertical timeline of what the engine will do: the reply being sent now, the next 5 queued comments (who, what they wrote), and a countdown to the next send.
This is the one memorable element; keep everything around it quiet.
If the API has no next-send time, add ONE read-only field (nextReplyAt) to the engine state. No other backend behavior changes.

## 6. Component states (required for every interactive element)
default, hover, active, focus-visible, disabled (with a tooltip saying why), loading (spinner inside the button, width does not jump, double click impossible).
Clickable things look clickable; static cards get no hover effect.

## 7. Feedback
Toasts (sonner, bottom right):
- Every save, create, delete, approve, reject, retry, start, stop, resume gives a toast.
- Verb matches the button: "Save rule" -> "Rule saved".
- Error toasts say what happened and what to do, and stay until dismissed.
Persistent banners (not toasts) for: blocked (368), token expired, token expiring soon, server unreachable.
Confirm dialogs for: Start in LIVE (show queued count and pace), Resume after block, Delete rule or reply.
Desktop notification (Web Notifications API, ask permission from Settings) when the engine gets blocked or the token fails.

## 8. Pages
Dashboard: status panel with Start/Stop -> send queue -> counts (compact single row) -> activity -> connection health.
Rules: list first, search and reel filter. "New rule" opens a side drawer with steps: which reel, when to reply, replies. Each reply previews as an Instagram-style comment. Priority and spelling tolerance sit under "Advanced". Warn on near-identical replies.
Review: one card per comment, plain-words reason, preview of the reply that would go out, Approve / Reject, keyboard A / R, bulk select.
Comments: table with sticky header, search, status and reel filters, pagination, row detail drawer, retry on failed.
Settings: Basic (gap, daily cap, auto-discover, notifications) and collapsed "Advanced safety". Sticky save bar only when there are unsaved changes; warn before leaving.

## 9. Words
Plain English, active voice. Never show: RR index, internal ids, fuzzy distance as "d=2", debug_token, raw error codes without explanation.
Empty states say what to do next and offer the button.

## 10. Quality bar
- Skeleton loaders, not "Loading..." text.
- Auto-refresh must not flicker, move scroll, or overwrite what the user is typing.
- Keyboard usable everywhere, visible focus, labels on icon buttons, contrast AA.
- Works at 1366x768 and 1920x1080.
- Split large page files into small components.

## 11. Order of work (stop after each for review)
1. Tokens, shell, shared components (Button, Input, Badge, Drawer, Dialog, Toast, Tooltip, Skeleton, EmptyState)
2. Dashboard
3. Rules
4. Review + Comments
5. Settings + notifications

After each step: typecheck, lint, tests, build all clean. If something fails, find the root cause. Check the page in a headless browser with mock data if possible; do not use my Chrome profile.
