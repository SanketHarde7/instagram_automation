# AGENTS.md: rules for the coding agent

Read SPEC.md fully before writing any code. SPEC.md is the source of truth. If something is unclear or conflicts, ASK the user before coding. Do not guess.

## Working rules
- After writing code, run typecheck, lint and tests. If anything fails, find the ROOT CAUSE and fix it properly. No temporary patches, no `any`, no `@ts-ignore`, no commented-out hacks. Repeat until clean.
- Build in the order given in SPEC.md section 12. Finish and verify one step before the next.
- Keep modules small and single-purpose (see folder structure). No business logic in routes or UI.
- All settings come from the DB settings table, secrets only from `.env`. Nothing hardcoded (gap, limits, error codes live in constants or settings).
- Explain non-obvious code with short comments saying WHY.

## Safety rules (never break)
- The user's MAIN Instagram account is at risk. Default to safe behavior.
- Mark a comment `sending` in the DB BEFORE calling the reply API. Never send twice for the same comment id.
- On error codes 368: stop and wait for manual Resume. Never auto-resume.
- Never log, store or return the access token. Redact `access_token` in all URLs/logs.
- Reject variation text containing phone numbers or links.
- Never reply to own username, never fetch nested replies.
- Provide a `DRY_RUN=true` mode that runs the whole pipeline but does not call the reply API. Use it for all tests. Real sends only when the user asks.

## Testing
- Unit tests: matcher (exact, fuzzy boundaries, review zone, normalization, emoji), round-robin persistence, cooldown/gap math, phone-number validator.
- Integration: dispatcher with a mock Instagram client simulating success, rate limit (4/17/32/613), block (368), token error (190), network error, crash while `sending`.
- Do not run tests that hit the real Instagram API unless the user says so.

## Don't
- Don't add features outside SPEC.md (DMs, ads, multi-user, auth).
- Don't add dependencies without a reason; mention each new one to the user.
- Don't change the DB schema without a migration.

## Definition of done per step
Typecheck clean, lint clean, tests for that step pass, and a 3-line summary for the user: what was built, what was tested, what is next.
