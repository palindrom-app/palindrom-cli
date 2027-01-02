# palindrom-cli

Local-first CLI & role-scoped MCP server for **Palindrom** (*La musique jouée, déclarée et payée*).

- **100 % offline by default**: extract SOCAN/CISAC cue sheets from Premiere Pro `.prproj`, Pro Tools `.ptx`/`.txt`, EDL, FCPXML/Premiere XML, or DaVinci Resolve/Reaper CSV, or estimate venue (concerts, sports, bars/clubs) music licences locally with **zero media files and zero ticket-buyer PII** leaving your workstation.
- **Optional Palindrom connection**: connect a scoped API key to cryptographically seal cue sheets (Ed25519, `palindrom_producer_...`), push non-PII venue concert aggregates (`palindrom_venue_...`) or send members their statements (`palindrom_society_...`) on `app.palindrom.ca`.
- **AI-agent native**: deterministic `--json` CLI + role-scoped local MCP server (`palindrom mcp --profile producer|venue`) + ready-to-use `SKILL.md` guides.

## Install

Requires Node 22+.

```bash
npm install -g @palindrom-app/cli@0.3.2
palindrom --help
```

To try it without installing, replace `palindrom` with `npx @palindrom-app/cli@0.3.2` in any command below.

To build it from this repository: `pnpm install && pnpm run build`, then `node dist/cli.js --help`.

## Connect to Palindrom (optional)

Reading, validating and exporting files needs no account. Sending to Palindrom needs the key that Palindrom gave you:

```bash
palindrom auth login     # asks for the key without showing it
palindrom auth status    # which key is saved, and for which server
palindrom auth logout    # removes it from this computer
```

The key is saved in `~/.config/palindrom/config.json`, readable by your user account only. One key is saved at a time: a new login replaces it. On a server, use the `PALINDROM_API_KEY` variable instead: it comes before the saved key.

## AV Post-Production (`palindrom cue`)

Supported local files (no media upload):
- **Premiere Pro project `.prproj`**: read directly, no export needed
- **Pro Tools session `.ptx`** (Pro Tools 10 or later): read directly, no export needed
- **Pro Tools Session Info `.txt`** (`File → Export → Session Info as Text…` with Track EDL)
- **CMX 3600 `.edl`** (Avid Media Composer, Premiere Pro, DaVinci Resolve)
- **FCPXML `.fcpxml` & Premiere XMEML `.xml`**
- **DaVinci Resolve Edit Index / Marker `.csv` & Reaper Region `.csv`**

```bash
# 1. Extract exact timecodes & durations deterministically
palindrom cue extract session.txt --title "Ma série" --broadcaster "ICI Radio-Canada Télé" --out cue-sheet.json
# Only the music tracks of a session that also has dialogue and effects:
palindrom cue extract session.txt --track "MX|Music|Musique" --out cue-sheet.json

# With the folder that holds the project's music: also fills what the music files say about themselves
palindrom cue extract session.txt --media ./project/music --out cue-sheet.json

# A Premiere Pro project, without any export (the music files it points to are read too)
palindrom cue extract Ep01.prproj --out cue-sheet.json

# A Pro Tools session, without any export (the music files it points to are read too)
palindrom cue extract Ep01.ptx --out cue-sheet.json

# 2. Validate against SOCAN / CISAC rules
palindrom cue validate cue-sheet.json

# 3. Export SOCAN-ready CSV (100 % offline, no account required)
palindrom cue export cue-sheet.json --lang fr --out cue-sheet-socan.csv

# 4. Optional: submit & seal on Palindrom (requires palindrom_producer_... key)
palindrom cue submit cue-sheet.json
```

### Export to AVR+ (CISAC's JSON format)

[AVR+ 1.0](https://formats.cisac.org/avr/) is the cue sheet format that CISAC launched in June 2026. Ask the society that receives the cue sheet if it accepts AVR+ already; the CSV above stays the default.

```bash
palindrom cue export cue-sheet.json --format avr \
  --category SER --duration 00:42:00 --year 2026 --country CA \
  --role PR --provider "Productions du Fleuve" --email musique@example.com \
  --prepared-by "Camille Roy" --reference PF-103 --out cue-sheet-avr.json
```

AVR+ needs facts that an edit does not hold. The tool lists all the missing ones and writes nothing until they are there. It never guesses them.

- `--category`: `SER` series, `MIN` mini-series, `FIL` film, `DOC` documentary, `REA` reality, `SHW` show, `COM` commercial… The error message lists all the codes.
- `--role`: who provides the cue sheet, such as `PR` (production company) or `BR` (broadcaster).
- `--year` of production, or `--first-release`. The air date is not used: it can be a rerun.
- `--classification`: `O` original (default), `R` revision or `D` draft.

Some facts belong to a cue. Write them in its `avr` block in `cue-sheet.json`. They stay on this computer: `cue submit` does not send them.

```json
{
  "cueTitle": "Ouverture",
  "usageType": "main_title",
  "durationSeconds": 45,
  "iswc": "T-123.456.789-0",
  "avr": {
    "type": "V",
    "work": {
      "source": "C",
      "territory": "+2136",
      "parties": [
        { "lastName": "Roy", "firstName": "Camille", "role": "CA", "society": "101", "performing": 50, "mechanical": 50 },
        { "lastName": "Éditions du Quai", "role": "E", "society": "101", "performing": 50, "mechanical": 50 }
      ]
    }
  }
}
```

- `type`: `I` instrumental or `V` vocal. Needed for opening and closing themes, logos, bumpers and "other".
- `usage`: needed for a logo (`L`) or a bumper (`U`), and for "other".
- `work`: **without it, the composer, the publisher and the ISWC are not in the AVR+ file**, because AVR+ only takes them with each party's share and society. The tool says which cues are concerned. `101` is SOCAN, `099` is "no society", `+2136` is the world.

A valid file is well written, not necessarily right: check it, and try it in the validator of [CISAC's portal](https://formats.cisac.org/avr/).

### Let a folder do it

```bash
palindrom cue watch ./series --out ./cue-sheets --broadcaster "Télé-Québec"
# One pass, for cron or Windows Task Scheduler:
palindrom cue watch ./series --out ./cue-sheets --once
```

The editor saves as usual. Every new or changed `.prproj`, `.ptx`, `.edl`, `.fcpxml` or Pro Tools `.txt` in the folder and its subfolders gets a cue sheet (`.csv` for the SOCAN, `.json` for this tool) in the `--out` folder. Nothing is written among the editor's files, and nothing is sent: someone checks the cue sheet, then sends it.
Correct the cue sheet itself: it is then kept, and later versions are written beside it with `.new` in their name.

### What is read in a Premiere Pro project

- **Kept:** sound files, nested sequences included. A song cut in several pieces that touch is one cue.
- **Left out:** the sound of video files, muted tracks, clips turned off, and what the Essential Sound panel calls dialogue, effects or ambience.
- **A voice or an effect recorded in its own file and not marked in Premiere is kept as music.** Use `--track "Musique"` if the tracks have names (`A3 Musique`) or numbers (`A3`).
- **Several sequences:** the tool asks which one, with `--sequence "Ep01 final"`. It never guesses.

### What is read in a Pro Tools session

- **Kept:** the clips that each audio track plays, clip groups included. When some tracks are named as music (`MX 1`, `MUS_02`, `Musique`, `Songs`…), only those are read, and the tool names the others. Choose yourself with `--track "MX|Source"`.
- **Left out:** muted clips, muted or inactive tracks, and the former playlists of a track.
- **Avid does not document this format.** If something is not as expected, the tool stops and asks for the text export instead (`File → Export → Session Info as Text…`). Sessions older than Pro Tools 10 (`.ptf`, `.pts`) also need this export.
- **Looped clips:** check their duration.

### What `--media` reads

It finds each clip's file by its name, in the folder and its subfolders, and reads its tags (WAV, AIFF, MP3, FLAC, M4A): title, composer and ISWC go in the cue sheet. The artist, the ISRC and the "publisher or label" tag are kept beside, to help you identify the work: an artist is not always the composer, nor a label the publisher.
The sound is not listened to and nothing is sent. A file without tags, or renamed since the edit, fills nothing. Check the result: a tag is only as good as the person who wrote it.

## Venues (`palindrom venue`)

Parses Tuxedo, Le Point de Vente, Ticketpro, Eventbrite, and Zeffy **CSV, TSV, and Excel `.xlsx`** reports **in memory locally**, stripping all ticket buyer PII and estimating SOCAN Tariff 4.A (2025–2027) + Ré:Sonne fees.

```bash
# 1. Parse locally (CSV, TSV, or Excel .xlsx — zero buyer PII)
palindrom venue parse rapport-billetterie.xlsx --out concerts.json

# 2. Optional: push aggregates to Palindrom (requires palindrom_venue_... key)
palindrom venue submit concerts.json

# 3. Folder-watch mode for ticketing systems without an API (drop file -> auto-sync; polls every 60 s or --interval <seconds>)
palindrom venue watch ./exports-billetterie --submit
# Or one-shot batch for cron / scheduled tasks:
palindrom venue watch ./exports-billetterie --submit --once
```

Two options change the result. Give them to `parse` and to `watch`:

- `--taxes-included`: the receipts include GST and QST, which are then removed (÷ 1.14975). When the column does not say that taxes are excluded ("Recettes hors taxes", for example), Palindrom does not guess: `watch --submit` skips the file and says so. Use this option only if the amounts really include taxes; otherwise, rename the column to "Recettes hors taxes".
- `--association-member`: the venue is a member of CAPACOA, PACT or RIDEAU. The $15 Ré:Sonne fee per concert is left out of the estimate (concerts only).

### Sports events

Games, races and competitions have another tariff (SOCAN Tariff 9 + Ré:Sonne), declared once per quarter. Without this option they would be counted as concerts, at 3 %:

```bash
palindrom venue parse rapport-billetterie.xlsx --event sports
```

The estimate stays on your computer: sports events cannot be sent to Palindrom yet. Keep them apart from your concerts, in their own report. Complimentary tickets are not counted: add each one at half the lowest price paid in its category.

### Bars and clubs

Bars and clubs pay annual licences, by January 31. There is no file to read: the command asks a few questions, then adds up the licences for dancing, karaoke, live musicians and background music. Nothing is sent.

```bash
palindrom venue bar --lang fr
# Or give the answers, for a script or an AI assistant:
palindrom venue bar --open-days 3 --months 12 --dance-capacity 200 --karaoke-days 1 --json
```

- `--open-days`: days a week the place is open, not only the nights with dancing: the tariff counts opening days.
- `--dance-capacity`: legal capacity of the room where people dance to recorded music (a DJ counts).
- `--performer-fees`: what live musicians are paid in a year.
- `--area`: square metres with background music. Leave it out if your music supplier already pays the licence.

An option left out means the place does not do this (`--dance-capacity` and `--area` also need `--open-days` and `--months`). Amounts are estimates before taxes. For dancing, they follow the SOCAN tariff published in March 2026 (years 2023 to 2025): Entandem's online form may show a lower amount. Ticketed concerts, and recorded music that accompanies a show, have other tariffs.

### Damaged files

A file whose lines do not match its header (missing quote, extra comma) is refused as a whole: a buyer's name could otherwise land in the artist column.
In watch mode, a file that could not be sent (network down, server error) is tried again every minute.

## Collective societies (`palindrom society`)

Sends members their statements in Palindrom, from the file you already export at each distribution (CSV, TSV or `.xlsx`).
**The full file never leaves your computer**: it is split locally, and only the lines of members who agreed *and* whom you confirmed are sent.
Nothing connects to your database.

### 1. Once: connect

```bash
palindrom auth login    # the palindrom_society_... key that Palindrom gave you
```

### 2. When a member asks: confirm who they are

```bash
palindrom society members
palindrom society approve <id>    # several at once: approve <id> <id> <id>
palindrom society refuse <id>
```

**Before you approve, check with the member, at the address or phone number you have on file.** Anyone can type a member number and a name.

Approve on the computer that sends, with the same user account as `send` and `watch`. A member approved elsewhere (in the web space, for example) is shown as `NOT confirmed on this computer`, and receives nothing from it until you run `approve` there. This way, a stolen key is not enough to receive someone's lines. The list is kept in `~/.config/palindrom/approved-members.json`: back it up if you change computers.

### 3. Prepare the file

- **One line per payment, with the member number in one column.** You always name this column: it is never guessed.
- **Member numbers are compared as they are written.** Leading zeros count: `0042` and `42` are two members. Spaces and upper or lower case do not. In Excel, format the column as text, or it drops the zeros.
- **The first line holds the column names.** In a workbook, only the first visible sheet is read.
- **Every column of a member's lines is sent.** Leave out of the export any column the member should not see.
- **CSV files** can use commas, semicolons or tabs, in UTF-8 or in the Windows encoding.

### 4. At each distribution: check, then send

```bash
palindrom society check distribution.csv --member-column "No membre"   # sends nothing
palindrom society send distribution.csv --member-column "No membre"
```

`check` says how many lines each confirmed member would receive, how many lines of other members stay on your computer, and how many have no member number. After `send`, each member has one of these results:

| Result | Meaning |
|---|---|
| `added` | The member sees the statement in Palindrom. |
| `received, the member must confirm the format once` | First file with these columns: the member answers one question in Palindrom, then the next files are added alone. |
| `already received` | Nothing changed. Sending the same file again is safe. |
| `FAILED` | Nothing was added for this member; the others are not affected. Run `send` again. `too_large` means that this member's lines are over 4 MB: split the file. |

### Or let a folder do it

```bash
palindrom society watch ./distributions --member-column "No membre"
# One pass, for cron or Windows Task Scheduler:
palindrom society watch ./distributions --member-column "No membre" --once
```

Drop the file in the folder, the rest is automatic. The folder is read every 60 seconds (`--interval <seconds>` to change it), network drives included. A file that failed is tried again, and the files are read again when you approve a new member. Test a new export with `check` first: `watch` sends without asking.

For your scripts, `--json` gives the same results as JSON, and the command ends with code 1 when a file or a member failed (`check`, `send` and `watch --once`).

### When a file is refused

A file that could mix two members is refused as a whole, and nothing is sent. The message says why:

| Message | What to do |
|---|---|
| `No column is named "..."` | The names found in the file are listed: copy the right one. |
| `Data line N has more cells than the header` | A comma or semicolon inside a text without quotes. Export again with quotes, or in `.xlsx`. |
| `A quoted cell never ends`, `text after a closing quote` | A missing quote, or an incomplete file. Export it again. |
| `Damaged .xlsx file` | Open the file in Excel and save it again. |

An assistant (MCP) never has access to these commands: it would read a whole distribution.

## Local MCP Server (Claude Desktop / AI Agents)

Tools are strictly isolated by profile — a venue assistant never sees AV editing tools, and a post-production assistant never sees venue tools.

### Production house (`--profile producer`)
```json
{
  "mcpServers": {
    "palindrom-cue": {
      "command": "npx",
      "args": ["-y", "@palindrom-app/cli@0.3.2", "mcp", "--profile", "producer"],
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
      "args": ["-y", "@palindrom-app/cli@0.3.2", "mcp", "--profile", "venue"],
      "env": {
        "PALINDROM_API_KEY": "palindrom_venue_..."
      }
    }
  }
}
```

The key in `env` is readable in that file. To avoid it, run `palindrom auth login` and remove the whole `env` block; keep `env` if this computer uses both a producer and a venue key.

The version is written on purpose (`@0.3.2`): your key is never given to a release you did not choose. Change it to update.

The assistant cannot submit on its own: your client shows you what would be sent, and you approve. If your client cannot ask, nothing is sent and you run `palindrom cue submit` or `palindrom venue submit` yourself. To skip the question, set `PALINDROM_MCP_SUBMIT` to `allow` in `env`.

The assistant can only write new `.csv` files, inside your home folder. To allow another folder (an external drive, for example), set `PALINDROM_OUTPUT_DIR` in `env`. It never replaces an existing file.

## Settings and limits

| Variable | Use |
|---|---|
| `PALINDROM_API_KEY` | Key to use instead of the saved one. |
| `PALINDROM_API_URL` | Another Palindrom server. `https` only. |
| `PALINDROM_OUTPUT_DIR` | Folder where the MCP server may write CSV files (default: your home folder). |
| `PALINDROM_MCP_SUBMIT` | `allow`: the MCP server sends without asking you. |
| `XDG_CONFIG_HOME` | Folder that holds `palindrom/config.json`, `palindrom/approved-members.json` and `palindrom/society-watch-state.json` (default: `~/.config`). |

A file can be up to 100 MB. `palindrom --help` lists every command and option.

Agent skill files are included in `skills/palindrom-cue/SKILL.md` and `skills/palindrom-venue/SKILL.md`.
