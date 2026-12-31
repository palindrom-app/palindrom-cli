---
name: palindrom-venue
description: Parse Québec venue box-office reports (Tuxedo, Le Point de Vente, Ticketpro, Eventbrite, Zeffy) locally with zero ticket-buyer PII, estimate SOCAN Tariff 4.A + Ré:Sonne fees, and push aggregates to Palindrom.
---

# Palindrom Venue Box-Office Workflow

## Golden Rules
1. **Zero buyer PII**: ALWAYS use `palindrom venue parse` (or MCP `palindrom_venue_parse_report`). Never print, copy, or send ticket buyer names, emails, addresses, or payment details.
2. **Never guess taxes**: If the parser returns `taxes: "unknown"`, you MUST ask the venue whether the receipts column already excludes GST/QST or includes Québec taxes (14.975 %). Only pass `--taxes-included` / `taxesIncluded: true` once the venue confirms.
3. **Human approval before submission**: Present the parsed past concerts, skipped upcoming shows, Tariff 4.A estimate (`3 %`, min `$49.93`, plus `$15` Ré:Sonne when recorded music is played unless CAPACOA/PACT/RIDEAU member), and any `notices` (e.g. free concerts are 3 % of performer fees; classical concerts use Tariff 4.B). NEVER call `palindrom venue submit` (or MCP `palindrom_venue_submit`) until the venue explicitly approves. The MCP tool asks the user itself; if it answers that this client cannot ask, tell the user to run `palindrom venue submit` themselves.
4. **Palindrom never files to Entandem**: Remind the venue that Palindrom prepares the facts and declaration; the venue always reviews, signs, and sends the declaration to Entandem itself.

5. **Never count a sports event as a concert**: ask whether the report has games, races or competitions. They need their own report and `palindrom venue parse <report> --event sports` (Tariff 9, declared per quarter). They are never submitted to Palindrom.
6. **Bars and clubs have annual licences, not a licence per concert**: ask how many days a week and months a year they are open, their legal capacity if people dance, karaoke days a week, what they pay live musicians a year, and their area in square metres if they play background music. Then run `palindrom venue bar --open-days … --months … [--dance-capacity …] [--karaoke-days …] [--performer-fees …] [--area …] --json`. Never invent an answer. Show the `notices` with the total.

## Standard Procedure
1. **Parse locally** (`.csv`, `.tsv`, or Excel `.xlsx`):
   ```bash
   palindrom venue parse <report.csv|xlsx> --out concerts.json --json
   ```
2. **Check ambiguities**:
   - If `taxes === "unknown"`, ask whether the receipts column (`amountColumn`) includes taxes. Re-run with `--taxes-included` if yes.
   - Confirm whether the venue is a member of CAPACOA, PACT, or RIDEAU (`--association-member`).
3. **Submit to Palindrom** (only after venue approval, with a `palindrom_venue_...` key):
   ```bash
   palindrom venue submit concerts.json --json
   ```
4. **Optional watched folder** (for venues or ticketing partners exporting recurring CSV/XLSX files without an API):
   ```bash
   palindrom venue watch <folder> --submit --once --json
   ```
   Files with ambiguous tax columns are automatically skipped (`needs_tax_confirmation`) and never guessed.
