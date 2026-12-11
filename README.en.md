<div align="center">

# Netease 163key Tagger

**Write `163key` tags into local music files so the client recognizes which catalog track they are**

[![GitHub](https://img.shields.io/badge/GitHub-181717?logo=github&logoColor=white)](https://github.com/H0NG1Y/netease-163key-tagger)
[![Stars](https://img.shields.io/github/stars/H0NG1Y/netease-163key-tagger?color=yellow&label=stars&logo=github)](https://github.com/H0NG1Y/netease-163key-tagger/stargazers)
[![Downloads](https://img.shields.io/github/downloads/H0NG1Y/netease-163key-tagger/total?color=orange&label=downloads)](https://github.com/H0NG1Y/netease-163key-tagger/releases/latest)
[![Windows Download](https://img.shields.io/github/v/release/H0NG1Y/netease-163key-tagger?color=brightgreen&label=Windows%20Download&logo=windows&logoColor=white)](https://github.com/H0NG1Y/netease-163key-tagger/releases/latest)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A522-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-4CAF50)](package.json)

</div>

![UI](docs/screenshot.png)

## Overview

A local-only Windows tool that scans your music files, matches them against the Netease Cloud Music catalog by "artist - title", and writes the `163 key(Don't modify)` tag into each file.

Once tagged correctly, the client treats them as ordinary catalog tracks — **they show up with proper titles and cover art in Local Music, and appear in the Downloaded list** (provided the files sit inside the directory the client scans; see below).

Nothing is downloaded, no paid content is bypassed. Only tags on files you already own are modified.

## Download

Get the latest build from [GitHub Releases](https://github.com/H0NG1Y/netease-163key-tagger/releases/latest).

Every release ships **two builds with identical features**; the only difference is whether it installs into your system:

| Download | Best for | Notes |
| --- | --- | --- |
| `netease-163key-tagger-vX.Y.Z.exe` | Occasional use, keep it on a USB stick | **Portable** — no install, no extraction, just double-click. No Node.js needed. |
| `netease-163key-tagger-setup-vX.Y.Z.exe` | Regular use, want it on your PATH | **Installer** — installs per-user, registers itself on PATH, adds a standard uninstall entry. **No admin rights needed.** |

Each release also ships `checksums.txt` so you can verify the download:

```powershell
Get-FileHash .\netease-163key-tagger-v0.3.1.exe -Algorithm SHA256
```

### Portable build

Double-click it. That's it — no installation, no extraction. Your browser opens automatically.

- Config and reports always live in `%USERPROFILE%\.netease-163key-tagger`, so you can move the EXE anywhere
- The first launch takes a few seconds (it unpacks its bundled runtime into `%TEMP%`); later launches are instant
- To remove it, delete the EXE and that folder

The command line works too, but you have to spell out the path:

```powershell
.\netease-163key-tagger.exe scan           # scan your music folder
.\netease-163key-tagger.exe match          # match against the catalog
.\netease-163key-tagger.exe apply --write  # write the tags
.\netease-163key-tagger.exe verify         # verify the result
```

### Installer build

Download `...-setup-...exe`, double-click it, click **Install**. It will:

1. Install to `%LOCALAPPDATA%\Programs\netease-163key-tagger\` (current user only)
2. Add that folder to the **user** PATH
3. Register a standard uninstall entry in **Settings → Apps → Installed apps**

**No administrator rights, no UAC prompt** (per-user since 0.3.1; the 0.3.0 build installed into Program Files as admin — uninstall that one first if you have it). The wizard lets you choose whether to add the PATH entry, whether to create a desktop shortcut, and whether to launch the app when done.

Then open a **new** terminal window and run it from anywhere:

```powershell
netease-163key-tagger                 # launch the web UI
netease-163key-tagger scan            # scan your music folder
netease-163key-tagger match           # match against the catalog
netease-163key-tagger apply --write   # write the tags
netease-163key-tagger verify          # verify the result
```

No arguments gives you the GUI; `scan` / `match` / `apply` / `verify` / `self-test` run the CLI.

<details>
<summary>Silent install / custom folder / silent uninstall</summary>

These are the standard Inno Setup switches:

```powershell
# silent install (adds the PATH entry by default)
.\netease-163key-tagger-setup-v0.3.1.exe /VERYSILENT /SUPPRESSMSGBOXES /NORESTART

# custom folder
.\netease-163key-tagger-setup-v0.3.1.exe /VERYSILENT /DIR="D:\Tools\163key"

# skip the PATH entry (no /TASKS means no optional task)
.\netease-163key-tagger-setup-v0.3.1.exe /VERYSILENT /TASKS=""

# silent uninstall
"%LOCALAPPDATA%\Programs\netease-163key-tagger\unins000.exe" /VERYSILENT /SUPPRESSMSGBOXES /NORESTART
```

Install logs land in `%TEMP%\Setup Log *.txt`.

</details>

<details>
<summary>Which environment variable does it touch? Can it break my PATH?</summary>

It edits **`Path`** under `HKCU\Environment` — the **current user's** PATH. The system PATH is never touched, so other accounts on the machine are unaffected.

Three deliberate choices to avoid making a mess:

- The value is read **raw**, so existing `%USERPROFILE%\...`-style variable references in your PATH are **not** expanded (verified by experiment, not assumed)
- `ValueType: expandsz` plus `preservestringtype` keeps the type as `REG_EXPAND_SZ` instead of downgrading it to `REG_SZ`
- It checks first, so an already-present folder is never added twice

On uninstall, Inno Setup restores `Path` from its uninstall log, with an extra `CurUninstallStepChanged` fallback in the script. **Install then uninstall returns your PATH byte-for-byte to what it was** (also verified by experiment).

It broadcasts `WM_SETTINGCHANGE` afterwards, but **already-open terminal windows still won't see the new command** — that's how Windows works. Open a new one.

</details>

<details>
<summary>Run from source</summary>

Requires Node.js 22+, zero npm dependencies:

```powershell
node server.mjs      # web UI
node apply.mjs scan  # CLI
```

Build both release artifacts yourself:

```powershell
pwsh .\Build-Release.ps1
```

</details>

## Usage

1. Double-click the EXE; your browser opens `http://127.0.0.1:port`.
2. Open **Settings** and confirm your **music folder** (gets written). Leave it blank to use the system music folder (`%USERPROFILE%\Music`).
3. Click **① Scan** to read tags, duration and real bitrate.
4. Click **② Match** to search the catalog. A live progress bar shows the current file.
5. For anything uncertain, click **Review** to compare candidates side by side — audition the file, see cover art and duration deltas, or paste a song ID / share link for an exact lookup.
6. Click **③ Write tags**. Only auto-matched entries are written by default; everything else needs your explicit approval.
7. Click **④ Verify** to re-parse every file and confirm the 163key is self-consistent and the audio duration is unchanged.

Tick the two checkboxes to also fix title / artist / album / cover art (off by default).

## Features

- MP3 (ID3v2.3 `COMM` frame) and FLAC (Vorbis comment `DESCRIPTION`, plus a `COMMENT` compatibility copy)
- Matching uses a search depth of 100 plus a three-signal decision (duration, album, catalog identity) to avoid covers and backing tracks
- Review panel shows cover thumbnails, official/UGC badges and duration deltas; supports lookup by ID or share link
- Batch re-pick for pending items, with a confirmation list before anything is applied
- In-place writes whenever the new tag fits the existing padding — audio bytes stay untouched
- Optional metadata rewrite for title, artist, album and cover art (`--meta` / `--cover`)
- Dry-run by default; nothing is written without explicit confirmation
- Any folder can be registered read-only (the `protect` config key) with segment-aware path checks
- Zero npm dependencies, Node built-ins only

## About the "Downloaded" state

`163key` is just a metadata tag telling the client which catalog track a file is. It is **not** proof of a download.

The client tracks downloads in `webdb.dat`, table `offlineTrack`:

1. A native scanner walks the **configured download folder** and hands each file's comment (the decrypted `music:{...}` payload) to the frontend;
2. The frontend takes everything before the first colon, parses it, and extracts a song ID;
3. It inserts a row into `offlineTrack` with `relativePath = absolute path − download root`.

So three conditions must hold:

| Condition | Responsible |
| --- | --- |
| The file carries a valid 163key | ✅ this tool |
| The file sits inside the configured download root | ⬜ you |
| The client has scanned that folder at least once | ⬜ restart the client |

The **Client Check** panel reads `offlineTrack` **read-only** and tells you which step is missing.

### Verified on a real machine

With all three conditions met, both directions hold: Local Music goes from blank artist/album to properly matched tracks (`library.dat`'s `tid` becomes a real song ID identical to the `musicId` inside the tag), and the Downloaded list populates (`offlineTrack` goes from 0 rows to positive).

Natural control group: files without a key keep an empty `tid` and never enter `offlineTrack`.

## Rewriting file metadata

After matching, you can also replace the visible metadata with the catalog's:

```bash
node apply.mjs apply --report out/matches.json --write --meta            # title/artist/album
node apply.mjs apply --report out/matches.json --write --meta --cover    # plus cover art
```

| Flag | What changes | Cost |
| --- | --- | --- |
| `--meta` | MP3 `TIT2`/`TPE1`/`TALB`/`TPE2`; FLAC `TITLE`/`ARTIST`/`ALBUM`/`ALBUMARTIST` | plain text, negligible size change |
| `--cover` | MP3 `APIC` frame; FLAC `PICTURE` block (single image, old one removed) | downloads art, file size changes |

Audio payload is never touched — there is a regression test for exactly that.

## CLI

With the **installer build**, just use the exe name:

```powershell
netease-163key-tagger scan     --root D:\Music
netease-163key-tagger match    --root D:\Music
netease-163key-tagger apply    --report out/matches.json --dry-run
netease-163key-tagger apply    --report out/matches.json --write
netease-163key-tagger verify   --root D:\Music
netease-163key-tagger self-test
```

With the **portable build** or from source, swap `netease-163key-tagger` for `.\netease-163key-tagger.exe` or `node apply.mjs` — the arguments are identical.

Release ladder for `apply`: auto-matched only by default; `--include-review` allows medium confidence; `--all` allows everything. Duration mismatches and suspected UGC uploads can only be forced through with `--all`.

Add `--meta` to also rewrite title/artist/album, and `--cover` to embed album art too (both **off by default**).

## Algorithm

```
163key = "163 key(Don't modify):" + base64( AES-128-ECB/PKCS#7( "music:" + compact JSON ) )
```

A fixed 16-byte key, no signature, no MAC. Verified bidirectionally against a file the client itself downloaded: decrypt then re-encrypt reproduces the original Base64 byte for byte.

## Matching pitfalls

Anonymous search is **UGC-first**: covers and type-beats flood the first 10–20 hits, and catalog originals only appear around rank 20–100. Measured with `s=简单爱 周杰伦`:

| Hits requested | Real originals found |
| --- | --- |
| 10 | 0 |
| 30 | 1 (rank 21, a live version) |
| 100 | 32 |

Hence the default depth of 100. Three signals pick the original:

- **Duration** — candidates off by more than 5 s are demoted; identical name/artist with a wildly different duration is almost always a backing track or compilation edit
- **Album** — the same recording is scattered across compilations with 1 ms duration differences; only the album name separates the original release
- **Catalog identity** — `artist.id === 0` with an empty album usually means an uploader impersonating the original artist

Two more subtle ones: the client only reads the **last** `COMM` frame (a key placed before an empty `COMM` is read as an empty string), and `bitrate` must be the file's real bitrate, not a hardcoded 320000.

## Data and privacy

- Only reads the music folder you choose.
- Network is used for three things: catalog search, cover download (only when you tick the cover option), and login.
- Reports, caches and logs stay in the app data folder; nothing is uploaded.
- Any folder you register as protected is refused at write time; write attempts error out.
- Dry-run by default; writing requires explicit confirmation.
- Never modifies anything inside the client install directory; the Client Check opens a copy of the database read-only.

> Writing to the client's `webdb.dat` by hand is dangerous and unnecessary — the client creates the row itself once the tag is right.

### About logging in (optional)

**The tool works fully without logging in.** Anonymous mode searches, matches and writes 163key just
the same — logging in is not a prerequisite. It only improves metadata hit rate for VIP / high-bitrate
tracks, where anonymous requests may return `code 404 / -110`.

If you do log in:

| | |
| --- | --- |
| **What is stored** | Your NetEase Cloud Music cookie, restricted to `MUSIC_U`, `__csrf`, `NMTID`, `MUSIC_A`, `__remember_me`, plus nickname, user id, avatar URL and a timestamp |
| **Where** | `%USERPROFILE%\.netease-163key-tagger\cookie.json` (one plain-text JSON file) |
| **How it is protected** | Immediately after writing, ACLs are tightened with `icacls /inheritance:r /grant:r <you>:F` so only your account can read it (`chmod 600` off Windows) |
| **Leak surface** | Never written into any report, log or progress event under `out/`, never shown in the web UI or terminal (`whoami` prints a masked value only). `cookie.json` is in `.gitignore` |
| **How to remove** | Avatar menu → "Log out", `node apply.mjs logout`, or just delete the file |
| **When it expires** | The tool detects an invalid cookie, deletes the file and falls back to anonymous mode. `node apply.mjs whoami` verifies on demand |

⚠ **Plain-text storage, stated plainly**: that file is equivalent to your account credentials — anyone
who reads it can sign in as you. There is deliberately **no encryption**, because the key would have to
live on the same machine; encrypting would only move the plaintext and imply a safety that is not there.
So: do not commit it, do not send it to anyone, do not put it on a synced or shared drive.
If that risk is not acceptable, **just don't log in** — anonymous mode is fully functional.

#### Three ways to log in

Open the login dialog from the "登录" button in the header. **The first one is recommended:**

| Way | How | Notes |
| --- | --- | --- |
| **① Sign in with a browser** (recommended) | Click "用浏览器登录" → a separate Chrome window opens → sign in to NetEase Cloud Music normally → the tool reads the session and closes the window | Signing in from a real browser does not trip NetEase's risk control; no DevTools, no pasting |
| ② QR code | Expand "用手机扫码登录" → scan with the mobile app → confirm on the phone | Some networks get blocked by NetEase's risk control (code 8821 + a captcha); if so, use way ① |
| ③ Paste the cookie manually (fallback) | Sign in in your own browser → F12 → Application → Cookies → copy the `MUSIC_U` value → paste it in | Last resort when the other two don't work |

Command line equivalent is `node apply.mjs login` (QR). Your password never passes through this tool.

**Details of way ①**, since it launches a browser:

- **Which browser**: it prefers whichever of Edge / Chrome is **already running right now**, and falls
  back to Edge first when neither is. Windows ships Edge and that is what most people use day to day, so
  Chrome is no longer hard-coded first — doing that produced "the tool opened a Chrome window even though
  I was using Edge", which looks like a window that refuses to close. Pass `{"prefer":"edge"}` or
  `{"prefer":"chrome"}` to force one; the default is `auto`.
- It runs the browser in `--app=` mode, so the window has a title bar only — **no address bar, tab strip or
  toolbar**, the same look as a typical third-party sign-in popup.
- The window is centred on screen at 580×740. That size is measured, not guessed: NetEase's PC login
  dialog is a fixed 542×433 and is not responsive, so anything narrower clips it.
- It uses a **throwaway profile**, so it never touches your everyday browser — no need to close your
  existing Chrome windows, and your session is not left behind in your normal profile.
- The tool can only see cookies from that throwaway profile; it **cannot read anything from your other sites**.
- The window closes itself after login and the temp profile is deleted (a failed delete only logs a warning).
- It gives up after 5 minutes of waiting; cancelling or closing the window also aborts and cleans up.
- Browser discovery checks common install paths first, then the Windows registry, so a non-default drive works.

**What a blocked QR login looks like**: red text saying NetEase considers the network risky (code 8821),
plus a button that switches you to manual import. It is not a bug in this tool — just switch methods.

## FAQ

**Low match rate?** Make sure filenames follow `artist - title`. For stubborn ones, edit the keyword in the review drawer or paste a song ID / share link.

**Why are some files intentionally skipped?** Better to skip than to write the wrong thing. Unreliable album data, mismatched artist accounts, or durations hugging the tolerance edge are left for you to decide.

**Client still ignores the file?** Check: is it inside the download root, was the client fully restarted (tray included), and did the tag actually land (run Verify).

**Which FLAC field?** `DESCRIPTION` (the canonical Vorbis comment field) plus a `COMMENT` compatibility copy. Backed by secondary evidence only, so `--flac-field` remains switchable.

## Project layout

- `server.mjs` — zero-dependency local web server wrapping the CLI
- `web/` — frontend, no framework, no build step
- `apply.mjs` — CLI entry (scan / match / apply / verify / self-test)
- `lib/163key.mjs` — encode/decode
- `lib/tags.mjs` — ID3v2 and Vorbis comment read/write, duration and bitrate parsing
- `lib/match.mjs` — filename parsing and candidate scoring
- `lib/netease-api.mjs` — catalog search and song details
- `test/` — four suites, 212 assertions, offline
- `verify/` — independent verification suites
- `notes/` — API behavior, client mechanics, binary forensics, pitfalls, acceptance report
- `build.mjs` — portable single-file EXE packaging via Node SEA
- `installer/netease-163key-tagger.iss` — Inno Setup script for the installer build
- `Build-Release.ps1` — emits both builds plus `checksums.txt` in one go

## Development

```powershell
node server.mjs          # run from source
node apply.mjs self-test # 212 assertions, fully offline
node build.mjs           # package the portable build (needs Node 22+ and network for postject)
pwsh .\Build-Release.ps1 # produce both builds + checksums.txt
```

The portable and installer builds are **two artifacts of the same release**; `Build-Release.ps1` emits both and fails if either is missing.

The installer is built with [Inno Setup](https://jrsoftware.org/isdl.php) (6 or 7), matching the neighbouring projects: `gacha-link-fetcher` uses Inno Setup for its `Setup.exe`, `OptiScalerInstaller` uses WiX for its MSI.

## Disclaimer

Unofficial tool, not affiliated with Netease Cloud Music. Use it only on music you legally own and do not redistribute copyrighted content. The API is reverse-engineered and may need updates when the service changes.

[中文 README](README.md)
