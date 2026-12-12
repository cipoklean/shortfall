# Shortfall — Devpost submission text

## Tagline

When the FDA puts a drug on shortage, Shortfall shows what it touches, who
owns it, and what you did last time — then runs the response in Jira and
Confluence.

## The problem

US hospitals spent 20.2 million staff hours and $894 million in labor
managing drug shortages in a year (Vizient 2024). Large hospitals spend up
to 66 staff hours a week on overall drug-shortage mitigation work (ASHP 2024). The work is not the clinical
decision — it's the scavenger hunt: which protocols and order sets name the
drug, who owns each one, what was decided last time, and remembering to undo
the temporary changes when supply returns.

## What Shortfall does

- **Watch**: syncs the FDA shortage list daily (using a SHA-256 content-hash
  skip so unchanged sweeps perform zero shortage writes) and matches it to
  the site's drug list via true 10→11-digit HIPAA NDC normalization first,
  then whole-word, strict single-vs-combination RxNorm ingredient + dosage
  form matching (never merging presentations).
- **Map impact**: scans selected clinical Confluence spaces directly via
  Confluence v2 (zero CQL indexing lag) plus non-response Jira work, resolves
  human owners, teams, and **2nd-hop blast radius** linked protocols via
  Teamwork Graph curated queries, and pulls earlier responses to the same
  ingredient.
- **Respond**: at most one Jira `[Shortage]` work item per shorted ingredient
  with status-based priority (`High`/`Medium`), clickable ADF page and FDA
  links, linked `[Owner Review]` tasks (real Jira `Relates` links), a
  Shortage Detail Drawer on the dashboard, a Jira issue panel, and a
  Temporary Changes & Reversal Checklist.
- **Mark pages**: a dynamic `contentBylineItem` notice on each affected page
  linking straight to the active Jira response and openFDA record.
- **Draft**: the Rovo **Shortfall** agent (launched directly from the
  dashboard via `rovo.open()` or the Rovo agent picker) drafts conservation
  plans and clinician messages from the site's own past decisions and
  returns actionable 4-step reversal checklists with human status labels. A
  person approves before any write runs.
- **Reverse**: when FDA marks supply resolved, `[Reversal]` Jira tasks open
  with clickable protocol links and page-owner assignment, and Confluence
  page notices clear when reversal completes.

## How the Forge requirement is met

Built entirely on Forge (TypeScript, `nodejs24.x`): `jira:globalPage`
dashboard (with a Guided First-Run Setup Wizard, Shortage Detail Drawer,
and Atlassian Design Tokens for light/dark themes), `jira:issuePanel`
response view (including per-owner tasks and the Temporary Changes &
Reversal Checklist), `confluence:contentBylineItem` page notices,
`scheduledTrigger` + async `consumer` for the sync pipeline, parameterized
Forge SQL (`sql.prepare` with a versioned `migrationRunner` schema) and KVS
storage, and eight `action` modules. External fetch is declared for exactly
two public hosts: `api.fda.gov` and `rxnav.nlm.nih.gov`.

## Bonus prize justifications

- **Rovo agent**: `rovo:agent` with a rules-enforcing prompt, conversation
  starters, eight actions (six read actions + two confirmation-gated write
  actions), and a `rovo:skill` playbook (assess → conserve → restrict →
  communicate → review → reverse).
- **Atlassian MCP**: `rovo:mcp` exposes all six read actions as tools in
  Rovo Studio, paired with a standalone `mcp/SKILL.md` for external MCP
  clients.
- **Teamwork Graph**: `api.asUser().requestTeamworkGraph` runs curated
  queries (`confluencePageOwners`, `confluencePageCreator`,
  `confluencePageLinkedConfluencePages`, `atlassianTeamsBySpace`,
  `atlassianUserInTeams`) to resolve owners, teams, and 2nd-hop linked
  protocols — with explicit reduced-mode reporting when granular scopes
  aren't granted.

## Safety & engineering rigor

No patient data anywhere. No substitute-drug recommendations — only
alternatives the site's own pages already approve, quoted with links. Every
fact links to its source (both the human-readable FDA Drug Shortages Database
and clearly labeled `openFDA record (raw data)`) and carries the verbatim
openFDA disclaimer. All SQL uses parameterized `sql.prepare` bindings (17
total statements for a no-change sync + dashboard load). Automatic Jira
writes default OFF; agent writes always confirm first. Sample hospital data
is created through the normal Confluence v2 APIs and tested with 79 offline
Vitest unit tests against saved openFDA/RxNav fixtures.

## Links

- Demo video: `TODO`
- Repository: https://github.com/cipoklean/shortfall
- Website & Privacy Policy: https://cipoklean.github.io/shortfall/ (Privacy: https://cipoklean.github.io/shortfall/privacy)
- Installation link: https://developer.atlassian.com/console/install/7d933213-b315-4322-ad8e-cdc7b45de7c3?signature=AYABeN26uyaypl4Mg%2Bh%2B%2FkZm3dIAAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucB3I2gYt4Y0TIU2%2FRqayhWyAAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDM6tI24RduuLYSb7pQIBEIA7w4Rr7%2Ba8Ift8pybNLzmtFGjiIQ7%2B351lwODL3%2BBbQ%2BjfT%2B9AxzYXYxEX8lgRGB6hHP2cmPwnGi%2B0zpgAB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgFzNrSGUkn4RvWiasUAy983AAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQMZsBmTbdoGc3KWOwpAgEQgDvcraGbYqsrP1LawWDoXauRPkz0s3niACh%2BTyVBIGZY%2B637tEo6NpPH73n7Oa91J2iAa7ct5nVGO%2Byl6wAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEAUWaliprKOHhCn%2FnY3xjY1MAAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAyLc8uV9ZDfTScHiHgCARCAO5pSZmM4I11WcmXSHbZj1thNSf2d%2BtM6zJuWLjzjltA5ykEeO21H8Yo4N4BkeE0DDQR%2FmUfTPFJTK6evAgAAAAAMAAAQAAAAAAAAAAAAAAAAAJClgIiCh4oxqIxKlUbCd8j%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADJgp943IrEM6IQAlZdCXSe%2F5cQonj2qTD8rMQh0Nod%2F%2FhB22hZc%2BWL%2BxAV3qHL3iq0SYa3Ftn%2FZlLY75t51%2F5VWZCs%3D&product=jira&product=confluence
