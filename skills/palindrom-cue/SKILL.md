---
name: palindrom-cue
description: Prepare, validate, export, and seal SOCAN/CISAC audiovisual cue sheets locally from Pro Tools, EDL, FCPXML, or DaVinci Resolve exports without ever uploading media files.
---

# Palindrom Cue Sheet Workflow (AV Post-Production)

## Golden Rules
1. **Deterministic facts only**: ALWAYS run `palindrom cue extract` (or MCP `palindrom_cue_extract`) to read timecodes and durations. NEVER calculate SMPTE durations or invent timecodes yourself.
2. **Zero hallucinated rights metadata**: NEVER guess an ISWC, composer, publisher, or split share. If missing from the NLE export or production notes provided by the user, keep it `null` and report it clearly to the editor or music supervisor.
3. **Human approval before submission**: NEVER call `palindrom cue submit` (or MCP `palindrom_cue_submit`) until the user has reviewed the cue list and explicitly confirmed submission/sealing. The MCP tool asks the user itself; if it answers that this client cannot ask, tell the user to run `palindrom cue submit` themselves.
4. **Local-first / NDA-safe**: Never read or upload video/audio media files. Only parse text/XML/CSV timeline exports.

## Standard Procedure
1. **Extract deterministically** from the local export (`Pro Tools .txt`, `.edl`, `.fcpxml`, Premiere `.xml`, Resolve/Reaper `.csv`):
   ```bash
   palindrom cue extract <file> --title "<Production>" --out cue-sheet.json --json
   ```
   Use `--track "MX|Music|Musique"` if the session includes dialogue/SFX tracks.
2. **Clean ambiguous clip names**:
   - Inspect `rawClipName` vs `cueTitle` in the extracted JSON.
   - Cross-check ONLY against files/notes the user explicitly provided (e.g. music supervisor tracker, composer cue list).
   - Verify CISAC usage codes (`MT`, `ET`, `VV`, `VI`, `BV`, `BI`, `LT`, `OT`). Ask the user for any cue whose usage, composer, or ISWC is uncertain.
3. **Validate** against SOCAN / CISAC rules:
   ```bash
   palindrom cue validate cue-sheet.json --json
   ```
   Fix all blocking `errors` (`missing_production_title`, `missing_cues`, `invalid_duration`, `invalid_share`). Summarize non-blocking `warnings` (`missing_composer`, `missing_iswc`, `missing_broadcaster`, `missing_air_date`) for the user.
4. **Export offline SOCAN CSV** (works with no account):
   ```bash
   palindrom cue export cue-sheet.json --lang fr --out cue-sheet-socan.csv
   ```
5. **Submit & seal on Palindrom** (only if user confirms and has a `palindrom_producer_...` key):
   ```bash
   palindrom cue submit cue-sheet.json --json
   ```
   Return the `fingerprintCode` and `proofUrl` to the user.
