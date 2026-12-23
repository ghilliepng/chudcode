# Several Claude accounts

Chud Code can keep more than one of **your own** Claude accounts signed in, for example work and personal. Each added
account is a separate Claude Code config folder, which is the method Anthropic documents for this. There is no proxy.

Checked 2026-12-23 against T3 Code commit `322e1412` and Claude Code 2.1.332.

## What T3 Code does

T3 Code does **not** use CLIProxyAPI to run or switch Claude accounts.

- Each account is a "provider instance" with its own `CLAUDE_CONFIG_DIR`
  ([user docs](https://github.com/pingdotgg/t3code/blob/322e1412bb33658e8b90d8b7639edb3e866bcddf/docs/user/providers-claude.md#multiple-accounts-and-presets),
  [`ClaudeHome.ts`](https://github.com/pingdotgg/t3code/blob/322e1412bb33658e8b90d8b7639edb3e866bcddf/apps/server/src/provider/Drivers/ClaudeHome.ts)).
- Sign-in runs the unmodified `claude auth login`; T3 Code says it never reads, stores or sends Claude's credentials
  ([`ClaudeAuth.ts`](https://github.com/pingdotgg/t3code/blob/322e1412bb33658e8b90d8b7639edb3e866bcddf/apps/server/src/provider/ClaudeAuth.ts)).
- A thread can only move between instances that share the same config folder.
- Its [FAQ](https://github.com/pingdotgg/t3code/blob/322e1412bb33658e8b90d8b7639edb3e866bcddf/docs/user/faq.md) says it
  "intentionally does not include an automatic multi-account switcher to avoid risking provider TOS bans" and that a
  separate work/personal account is supported.
- CLIProxyAPI appears as an optional **usage display**: T3 Code can show the limits of a hub someone runs themselves
  ([`cliproxyApi.ts`](https://github.com/pingdotgg/t3code/blob/322e1412bb33658e8b90d8b7639edb3e866bcddf/apps/server/src/usage/cliproxyApi.ts)).
  A user can also point an instance at any endpoint by hand.

## What Anthropic says

- **Side by side is documented.** "To stay signed in to multiple accounts at once, such as work and personal accounts, give
  each account its own configuration directory." ([Authentication](https://code.claude.com/docs/en/authentication),
  [`CLAUDE_CONFIG_DIR`](https://code.claude.com/docs/en/env-vars))
- **Third-party apps must not offer the login or handle credentials.** They may not "offer Claude.ai login into their own
  applications", "route requests through Free, Pro, Max, or Ultra plan credentials on behalf of their users", or "collect,
  store, or intermediate Claude.ai credentials or session tokens". A user signing in to the unmodified Claude Code binary
  with their own subscription is not prevented. ([Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance))
- **Proxying is named as abuse.** The [Usage Policy](https://www.anthropic.com/legal/aup) forbids providing access through
  "services that route requests through consumer subscriptions or misrepresent the product or client being used", and
  getting around a ban with a different account.
- **Accounts are personal.** Login details may not be shared, nor the account made available to anyone else.
  ([Consumer terms](https://www.anthropic.com/legal/consumer-terms); the UK version was read, other regions may differ)

No page read forbids having two accounts, and none promises it is safe to use a second one to get past a usage limit.
Limits "assume ordinary, individual usage". A proxy such as CLIProxyAPI makes a ban more likely, not less.

## How it works here

| | |
|---|---|
| Account | A folder, `<data>/claude-accounts/<id>`, or an existing Claude folder you pick. Stored: name, path, email. |
| Sign-in | A visible terminal running `claude auth login --claudeai`. Chud Code doesn't see the page, code or token. |
| Identity | `claude auth status --json`. If the CLI reports another folder, the account shows an error. |
| Chat | `Session.claudeAccountId`; unset means this PC's own login. Fixed after the first message. |
| New chat | The account picked in the composer, else the parent chat's, else the default for new chats. |
| Process | `CLAUDE_CONFIG_DIR` is set, and inherited API keys, tokens, base URLs and cloud-provider switches are dropped. |
| Limits | The CLI's `get_usage` control request, from a live chat of that account or a short process with no model turn. |
| Limit hit | The chat waits on its own account (auto-resume included). Nothing switches or suggests another account. |
| Remove | Refused while chats run. A folder Chud Code made is signed out. Bound chats stay readable and won't run until restored. |

With no added account nothing changes: no new fields are saved, no extra processes run and the picker is hidden.

## Plan limits

Every login, this PC's own included, is read the same way: Claude Code's `get_usage` control request, answered by an idle chat
of that account or by a short process that runs no model turn. Until December 2026 this PC's login could also be read with
the token from Claude Code's credential file and a private Anthropic endpoint. That code is gone, along with the
`CLAUDE_USAGE_*` and `CLAUDE_OAUTH_*` variables, and so is reading Claude Code's internal usage cache in `~/.claude.json`.

| Claude Code | What Chud Code shows |
|---|---|
| Answers | The limits. A process is started at most every 100 s, unless you press Refresh. |
| Can't answer (outdated, missing, offline, crashed) | The last reading with its time, for up to 15 minutes and without windows that reset since. Then no percentages, and why. |
| Says this login has no plan limits, or another login is found | The old reading goes at once. |

Auto-resume, the roadmap's quota and the `get_usage` session tool use current readings only. Local token counts don't depend on
any of this. The plan name and the reset hand-over (`electron/claudePlan.ts`) cover this PC's login only; a reset is always
confirmed on Claude's own page.

## Limits and risks

- Anthropic decides on enforcement and can act without notice. This lowers risk by using the documented path; it is not a
  guarantee.
- An added account has its **own** Claude settings, `CLAUDE.md`, skills, plugins, hooks and MCP servers. Nothing is copied.
- Only Claude subscription sign-in is offered: Claude Code keeps Console sign-ins outside the config folder, so two of them
  can't be kept apart.
- `get_usage` is what the Agent SDK exposes as experimental, so it may change. If it does, limits show an error.
- Usage analytics (tokens, cost, history) and Import still read only this PC's own Claude folder.
- Roadmap workers always run on this PC's login, because the roadmap's quota checks read that login.
- The browser's own claude.ai session decides which account `claude auth login` offers first. A different login in an
  account folder is noticed at the next check, and its chats pause until you confirm it.
- After an update, limits need a Claude Code version that answers `get_usage`. An older one shows "This version of Claude
  Code can't report plan limits" instead of percentages.

## For other branches

- **Plan and limits UI:** `feature/claude-plan-and-resets` (`52bce45`) is merged into this branch. Use `getClaudeAccountUsage(id)` (`"main"` or an account id) and `ClaudeAccountView.plan`.
  `getClaudeUsage()` still means this PC's login only. Anything keyed by provider `claude` (budgets, rate-limit warning) is
  also this PC's login only.
- **Provider visibility:** the picker shows only for Claude chats. `providers:status` still reports this PC's login, so
  don't hide Claude as signed out while `activeClaudeAccounts(settings)` has entries.
- **New ways to create a chat:** go through `store.createSession`, which applies the binding. Pass `claudeAccountId: null`
  for this PC's login.
- **New Claude processes for a chat:** build the environment with `claudeAccountEnv` after `claudeAccountProblem`.
- Account events carry emails: send them with `rendererEvents.push`, not `broadcast`, which also reaches paired phones.
