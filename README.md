# palindrom-cli

Local-first CLI & role-scoped MCP server for **Palindrom** (*La musique jouée, déclarée et payée*).

- **100 % offline by default**: extract SOCAN/CISAC cue sheets from Pro Tools, EDL, FCPXML/Premiere XML, or DaVinci Resolve CSV, or parse venue box-office reports locally with **zero media files and zero ticket-buyer PII** leaving your workstation.
- **Optional Palindrom connection**: connect a scoped API key (`palindrom_producer_...` or `palindrom_venue_...`) to cryptographically seal cue sheets (Ed25519) or push non-PII venue concert aggregates to `app.palindrom.ca`.
- **AI-agent native**: deterministic `--json` CLI + role-scoped local MCP server (`palindrom mcp --profile producer|venue`) + ready-to-use `SKILL.md` guides.

## Install

Requires Node 22+.

```bash
npx @palindrom-app/cli@0.2.0 --help
# or build locally
pnpm install && pnpm run build
```

## AV Post-Production (`palindrom cue`)

Supported local exports (no media upload):
- **Pro Tools Session Info `.txt`** (`File → Export → Session Info as Text…` with Track EDL)
- **CMX 3600 `.edl`** (Avid Media Composer, Premiere Pro, DaVinci Resolve)
- **FCPXML `.fcpxml` & Premiere XMEML `.xml`**
- **DaVinci Resolve Edit Index / Marker `.csv` & Reaper Region `.csv`**

```bash
# 1. Extract exact timecodes & durations deterministically
palindrom cue extract session.txt --title "Ma série" --broadcaster "ICI Radio-Canada Télé" --out cue-sheet.json

# 2. Validate against SOCAN / CISAC rules
palindrom cue validate cue-sheet.json

# 3. Export SOCAN-ready CSV (100 % offline, no account required)
palindrom cue export cue-sheet.json --lang fr --out cue-sheet-socan.csv

# 4. Optional: submit & seal on Palindrom (requires palindrom_producer_... key)
palindrom auth login   # asks for the key without showing it
palindrom cue submit cue-sheet.json
```

## Venues (`palindrom venue`)

Parses Tuxedo, Le Point de Vente, Ticketpro, Eventbrite, and Zeffy **CSV, TSV, and Excel `.xlsx`** reports **in memory locally**, stripping all ticket buyer PII and estimating SOCAN Tariff 4.A (2025–2027) + Ré:Sonne fees.

```bash
# 1. Parse locally (CSV, TSV, or Excel .xlsx — zero buyer PII)
palindrom venue parse rapport-billetterie.xlsx --out concerts.json

# 2. Optional: push aggregates to Palindrom (requires palindrom_venue_... key)
palindrom auth login
palindrom venue submit concerts.json

# 3. Folder-watch mode for ticketing systems without an API (drop file -> auto-sync)
palindrom venue watch ./exports-billetterie --submit
# Or one-shot batch for cron / scheduled tasks:
palindrom venue watch ./exports-billetterie --submit --once
```

A file whose lines do not match its header (missing quote, extra comma) is refused as a whole: a buyer's name could otherwise land in the artist column.
In watch mode, a file that could not be sent (network down, server error) is tried again every minute.

## Collective societies (`palindrom society`)

Sends members their statements in Palindrom, from the file you already export at each distribution (CSV, TSV or `.xlsx`).
**The full file never leaves your computer**: it is split locally, and only the lines of members who agreed *and* whom you confirmed are sent.
Nothing connects to your database.

```bash
# 1. Once: save the key that Palindrom gave you
palindrom auth login

# 2. Confirm who asked (check with the member, using the contact details you have on file)
palindrom society members
palindrom society approve <id>      # or: refuse <id>

# 3. At each distribution: see what would be sent, then send
palindrom society check distribution.csv --member-column "No membre"
palindrom society send distribution.csv --member-column "No membre"

# Or let a folder do it: drop the file, the rest is automatic
palindrom society watch ./distributions --member-column "No membre"
# One pass, for cron or Windows Task Scheduler:
palindrom society watch ./distributions --member-column "No membre" --once
```

- A member approved in Palindrom but never with `approve` on this computer is not sent anything, and is reported: a stolen key is not enough to receive someone's lines. Run `approve` with the same user account as `send` and `watch`.
- The member column is always named by you, never guessed. Leading zeros count: `0042` and `42` are two members.
- Sending the same file again is safe: Palindrom ignores what it already received.
- The other columns of a member's lines are sent as they are. Leave out of the export any column the member should not see.
- One member's lines must fit in 4 MB per file.

## Local MCP Server (Claude Desktop / AI Agents)

Tools are strictly isolated by profile — a venue assistant never sees AV editing tools, and a post-production assistant never sees venue tools.

### Production house (`--profile producer`)
```json
{
  "mcpServers": {
    "palindrom-cue": {
      "command": "npx",
      "args": ["-y", "@palindrom-app/cli@0.2.0", "mcp", "--profile", "producer"],
      "env": {
        "PALINDROM_API_KEY": "palindrom_producer_..."
      }
    }
  }
}
```

### Venue (`--profile venue`)
```json
{
  "mcpServers": {
    "palindrom-venue": {
      "command": "npx",
      "args": ["-y", "@palindrom-app/cli@0.2.0", "mcp", "--profile", "venue"],
      "env": {
        "PALINDROM_API_KEY": "palindrom_venue_..."
      }
    }
  }
}
```

The version is written on purpose (`@0.2.0`): your key is never given to a release you did not choose. Change it to update.

The assistant cannot submit on its own: your client shows you what would be sent, and you approve. If your client cannot ask, nothing is sent and you run `palindrom cue submit` or `palindrom venue submit` yourself. To skip the question, set `PALINDROM_MCP_SUBMIT` to `allow` in `env`.

The assistant can only write new `.csv` files, inside your home folder. To allow another folder (an external drive, for example), set `PALINDROM_OUTPUT_DIR` in `env`. It never replaces an existing file.

Agent skill files are included in `skills/palindrom-cue/SKILL.md` and `skills/palindrom-venue/SKILL.md`.
