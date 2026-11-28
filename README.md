# Ishan's A.R.C.H.I.E.

**Always Ready, Constantly Helping Ishan, *Eventually*.**
A voice-first personal AI assistant for macOS, created by Ishan Bhimani and powered by Claude.

## Install

On a Mac, open Terminal and paste:
```bash
cd ~ && curl -L https://github.com/ishanbhimani4-stack/archie/archive/refs/heads/main.tar.gz | tar xz && bash archie-main/install.sh
```
The installer:
- sets everything up and signs you in to Claude
- adds **ARCHIE** to your Applications folder and Dock
- if you're upgrading from JARVIS, carries over your settings, memories and voice and removes the old app

From then on, updates are one click: an **⬆ UPDATE** button appears in the top bar.

For the British neural voice, install Python 3.13 from python.org before running the installer (Python 3.14+ isn't supported by the voice engine yet).

## Talking to Archie

| Action | How |
|---|---|
| Wake word | Turn on **WAKE**, then say "Archie, …" |
| Follow-ups | After he answers, just keep talking for a few seconds. No wake word needed |
| Interrupt | Start talking while he speaks and he stops and listens |
| Always listening | Optional, in Settings → Voice & Look. No wake word at all |
| Push-to-talk | Mic button or **Ctrl + Space** |
| Look at screen | The eye button (3-second countdown), or "Archie, what am I looking at?" |

## Features

- **Text messages:** new iMessages and SMS are announced or held. Priority contacts and urgent texts come through right away; everything else waits while you're busy (focus mode, a macOS Focus, or a call or presentation app). Message text lives in memory only and is never saved. Needs Full Disk Access.
- **Screen insight:** Archie looks at your screen only when you ask, and the screenshot is deleted right after. Needs Screen Recording permission.
- **Gmail and study planner:** read-only access through a private Google Apps Script in your own account (`google_bridge.gs`). Settings → Connections walks you through it.
- **Live news** from Google News and BBC, plus **weather**. Both are free, with no keys needed.
- **Daily briefing:** weather, headlines, email that needs attention, planner deadlines and held messages, in one go. Optionally automatic each morning.
- **Focus mode** and a quick-action bar for briefing, screen, messages, planner, news and focus.
- **Themes:** **Solar** by day and **Aurora** by night, switching automatically. A Classic theme is also available.

## Usage protection

Archie runs on your Claude Pro/Max plan through Claude Code, defaulting to Haiku. He pauses himself at a set percentage of your 5-hour or weekly limit (60% by default), and also has a daily request cap and a per-request step limit. The **PLAN** meter shows live usage. Message triage, voice and wake-word listening all run locally and use none of your plan.

## Shutting down

Use any of these:
- the red power button
- say "Archie, shut down"
- close the window (he powers off 90 seconds later)
- open the **Stop ARCHIE** app

## Privacy and files

- **App:** `~/Library/Application Support/ARCHIE`
- **Settings, memories and log:** `~/.archie`
- **Messages, emails and screenshots:** never written to disk
- **Shell commands and file writes:** always need your approval
