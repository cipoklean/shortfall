# Judge guide — Shortfall

Shortfall is a Forge app that turns the public FDA drug shortage list into a
tracked, reversible response inside your Jira and Confluence site.

**Requires an Atlassian Cloud site with Rovo enabled**, with Jira and
Confluence both present.

## Install

1. Open the installation link: [Install Shortfall on Jira & Confluence](https://developer.atlassian.com/console/install/7d933213-b315-4322-ad8e-cdc7b45de7c3?signature=AYABeN26uyaypl4Mg%2Bh%2B%2FkZm3dIAAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucB3I2gYt4Y0TIU2%2FRqayhWyAAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDM6tI24RduuLYSb7pQIBEIA7w4Rr7%2Ba8Ift8pybNLzmtFGjiIQ7%2B351lwODL3%2BBbQ%2BjfT%2B9AxzYXYxEX8lgRGB6hHP2cmPwnGi%2B0zpgAB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgFzNrSGUkn4RvWiasUAy983AAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQMZsBmTbdoGc3KWOwpAgEQgDvcraGbYqsrP1LawWDoXauRPkz0s3niACh%2BTyVBIGZY%2B637tEo6NpPH73n7Oa91J2iAa7ct5nVGO%2Byl6wAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEAUWaliprKOHhCn%2FnY3xjY1MAAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAyLc8uV9ZDfTScHiHgCARCAO5pSZmM4I11WcmXSHbZj1thNSf2d%2BtM6zJuWLjzjltA5ykEeO21H8Yo4N4BkeE0DDQR%2FmUfTPFJTK6evAgAAAAAMAAAQAAAAAAAAAAAAAAAAAJClgIiCh4oxqIxKlUbCd8j%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADJgp943IrEM6IQAlZdCXSe%2F5cQonj2qTD8rMQh0Nod%2F%2FhB22hZc%2BWL%2BxAV3qHL3iq0SYa3Ftn%2FZlLY75t51%2F5VWZCs%3D&product=jira&product=confluence)
2. Pick your site and approve the requested scopes.
3. Grant the Teamwork Graph scopes — this needs an **organization admin**:
   - Atlassian Administration → Apps → your site → Connected apps
   - Select **Shortfall** → Permissions
   - Enable the Teamwork Graph scopes (users, teams, Confluence pages, Jira
     work items). Scope changes take about a minute.

## Set up (about five minutes)

1. In Jira, open **Apps → Shortfall**. On a fresh site, the **Guided
   First-Run Setup Wizard** walks you through every step (the UI follows
   Atlassian Design Tokens for both light and dark themes).
2. **Clinical spaces**: pick the Confluence spaces holding protocols/order
   sets. Only these count toward the impact map.
3. **Drug list**: paste or upload a CSV (10-digit NDCs are normalized to
   11-digit HIPAA format automatically), or press **Load sample hospital**
   (creates a fictional perioperative/ICU Confluence space `SHOSP` with 10
   protocol pages owned by your user and a 12-item surgical drug list using
   the normal product APIs — no patient data anywhere, and maps impact
   immediately with zero CQL indexing lag).
4. **Response mode**: automatic Jira response creation is **OFF by default**
   on fresh installs. Choose an existing Jira project for responses, and only
   enable automatic creation if you want sync to open Jira work items without
   a manual click (capped at 1 open response per shorted ingredient).
5. **Run first sync**. The dashboard shows matched shortages (matched by
   10→11-digit HIPAA NDC first, then whole-word, combination-aware RxNorm
   ingredient + dosage form), distinct affected protocols, owners, and the
   last sync result.

## What to try

- Click a matched shortage row → the **Shortage Detail Drawer** shows the
  FDA presentation facts, direct Confluence/Jira hits, **2nd-hop blast
  radius** linked protocols, resolved owners/teams, and earlier responses.
- Click **Enrich owners & links (Teamwork Graph)** → runs user-context
  Teamwork Graph curated queries (`confluencePageOwners`,
  `confluencePageCreator`, `confluencePageContributors`,
  `confluencePageLinkedConfluencePages`, `atlassianTeamsBySpace`,
  `atlassianUserInTeams`) to map owners, teams, and linked 2nd-hop pages.
- Open the Jira response work item → the panel lists affected pages,
  linked per-owner Jira review tasks, earlier decisions, an **Approved
  Clinical Decision** capture form with source-page attribution, and the
  **Temporary Changes & Reversal Checklist** where page-bound workarounds can
  be logged and checked off.
- Open an affected Confluence page → the byline shows a shortage notice
  linking straight to the Jira response. After FDA resolution, a distinct
  **Reversal pending** notice stays visible until the temporary changes are
  confirmed reversed.
- **Rovo Chat — IMPORTANT: select the `Shortfall` agent (do not use the
  default generic Rovo agent).** Either click **"Ask Shortfall in Rovo"** in
  the Shortfall dashboard header (launches the `Shortfall` Forge agent
  directly), or open Rovo Chat and choose **Shortfall** from the agent
  picker. Ask: *"What does the cefazolin shortage affect, what did we do
  last time, and which temporary changes still need to be reversed?"* —
  Shortfall calls `get-active-shortages`, `get-shortage-impact`,
  `get-past-responses`, and `get-reversal-checklist` (all 8 actions +
  `rovo:skill` playbook) and cites every fact with a source link. The
  default Rovo agent only runs generic Confluence search and does not have
  access to Shortfall's actions or reversal checklist.
- In Rovo Studio, the `Shortfall` `rovo:mcp` server exposes all 6 read
  actions as tools for custom agents, and `mcp/SKILL.md` provides a
  standalone skill definition for external MCP clients.
- Mark a shortage resolved (or wait for FDA to) → reversal tasks open per
  tracked temporary change; page notices remain as **Reversal pending** until
  each workaround is confirmed reversed.
- Leave a Teamwork Graph scope off → the dashboard runs in reduced mode and
  lists exactly what it cannot read.

## What it deliberately does not do

- Holds no patient data.
- Never recommends a substitute drug — only quotes alternatives your own
  pages already approve.
- Never merges presentations (NDCs); every strength/package stays separate.
- Shows the openFDA disclaimer wherever FDA data appears.
- Uses parameterized Forge SQL (`sql.prepare`) across all queries.
- Creates nothing automatically unless your admin enabled it (and agent
  writes always confirm first).

## Verified on the reference demo site

All of the following ran against live openFDA data on
`one-atlas-ojjg.atlassian.net` (development `v7.22.0` / production `v2.2.0`), not fixtures:

- Sync queued as an async job fetched 1,614 FDA records
  (`meta.last_updated` 2026-12-18) and matched 189 presentations (`174`
  Current, `3` To Be Discontinued, `12` Resolved) against the 12-item
  surgical formulary with strict single-vs-combination symmetry; re-running
  produced zero duplicates and used **17 Forge SQL statements combined**
  (`11` no-change sync + `6` dashboard load).
- The sample hospital loader idempotently created/updated space `SHOSP` with
  10 fictional perioperative/ICU protocol pages (owned by the logged-in user)
  and 12 surgical formulary items via Confluence v2 APIs.
- Direct Confluence v2 scanning + Teamwork Graph enrichment mapped **10
  distinct affected protocols** (`8 direct · 2 2nd-hop` via
  `confluencePageLinkedConfluencePages`: *ED airway escalation checklist* and
  *Orthopedic arthroplasty admission order set*), with zero self-matching
  Jira tickets.
- Response creation opened 1 `[Shortage]` work item per shorted ingredient
  with status-based priority (`High` / `Medium`), clickable ADF links, and
  6 linked `[Owner Review]` tasks (`PROC-405`–`PROC-410`) assigned to the
  resolved human owner with real Jira `Relates` links.
- Reversal flow opened `PROC-404` for resolved Bumetanide Injection, and the
  Rovo **Shortfall** agent answered *"Which temporary changes still need to
  be reversed?"* with `PROC-404`, `"Reversal in progress"`, a 4-step
  actionable checklist with owner & Confluence page link, and the clickable
  `openFDA record (raw data)` link next to the disclaimer.

## Reduced mode

- Teamwork Graph calls run only in a real user context (Forge cannot
  impersonate for the graph API). Owner, team, and 2nd-hop linked-page
  enrichment therefore runs when a user clicks **Enrich owners & links
  (Teamwork Graph)** on the dashboard rather than in the scheduled job;
  missing graph scopes are listed under "Reduced mode" on the dashboard
  instead of failing.
- The openFDA disclaimer appears wherever FDA data is shown.
