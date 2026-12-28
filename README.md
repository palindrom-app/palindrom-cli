# palindrom-cli

Local-first CLI & role-scoped MCP server for **Palindrom** (*La musique jouée, déclarée et payée*).

- **100 % offline by default**: extract SOCAN/CISAC cue sheets from Pro Tools, EDL, FCPXML/Premiere XML, or DaVinci Resolve CSV, or parse venue box-office reports locally with **zero media files and zero ticket-buyer PII** leaving your workstation.
- **Optional Palindrom connection**: connect a scoped API key (`palindrom_producer_...` or `palindrom_venue_...`) to cryptographically seal cue sheets (Ed25519) or push non-PII venue concert aggregates to `app.palindrom.ca`.
- **AI-agent native**: deterministic `--json` CLI + role-scoped local MCP server (`palindrom mcp --profile producer|venue`) + ready-to-use `SKILL.md` guides.

## Install

Requires Node 22+.

```bash
npx @palindrom-app/cli --help
# or build locally
pnpm install && pnpm run build
```

## AV Post-Production (`palindrom cue` / `palindrom-cue`)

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
export PALINDROM_API_KEY="palindrom_producer_..."
palindrom cue submit cue-sheet.json
```

## Venues (`palindrom venue` / `palindrom-venue`)

Parses Tuxedo, Le Point de Vente, Ticketpro, Eventbrite, and Zeffy **CSV, TSV, and Excel `.xlsx`** reports **in memory locally**, stripping all ticket buyer PII and estimating SOCAN Tariff 4.A (2025–2027) + Ré:Sonne fees.

```bash
# 1. Parse locally (CSV, TSV, or Excel .xlsx — zero buyer PII)
palindrom venue parse rapport-billetterie.xlsx --out concerts.json

# 2. Optional: push aggregates to Palindrom (requires palindrom_venue_... key)
export PALINDROM_API_KEY="palindrom_venue_..."
palindrom venue submit concerts.json

# 3. Folder-watch mode for ticketing systems without an API (drop file -> auto-sync)
palindrom venue watch ./exports-billetterie --submit
# Or one-shot batch for cron / scheduled tasks:
palindrom venue watch ./exports-billetterie --submit --once
```

## Local MCP Server (Claude Desktop / AI Agents)

Tools are strictly isolated by profile — a venue assistant never sees AV editing tools, and a post-production assistant never sees venue tools.

### Production house (`--profile producer`)
```json
{
  "mcpServers": {
    "palindrom-cue": {
      "command": "npx",
      "args": ["-y", "@palindrom-app/cli", "mcp", "--profile", "producer"],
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
      "args": ["-y", "@palindrom-app/cli", "mcp", "--profile", "venue"],
      "env": {
        "PALINDROM_API_KEY": "palindrom_venue_..."
      }
    }
  }
}
```

Agent skill files are included in `skills/palindrom-cue/SKILL.md` and `skills/palindrom-venue/SKILL.md`.
