# J.A.R.V.I.S. — powered by Claude

A voice-first personal assistant that runs on your own computer. It uses **your Claude Pro/Max plan** through Claude Code, so you don't need an API key. It speaks with a local neural British voice.

## Install (one time)

1. **Install Python** if you don't have it: <https://www.python.org/downloads/> (the yellow button). The Python that ships with macOS is too old.
2. **Double-click `Install JARVIS.command`** in this folder.
   - If macOS says it "can't be opened", **right-click → Open → Open**. This happens once.
   - The installer sets everything up, installs Claude Code if needed, and opens a browser so you can **sign in with your Claude account**. It also offers to add JARVIS to your Dock.
3. JARVIS opens. Click **INITIALIZE**. On the very first launch, the neural voice downloads in the background (about 350 MB, one time).

Use **Google Chrome** if you can. JARVIS opens in its own Chrome window, and voice input works best there.

## Every day

- **Open:** Spotlight (⌘ Space → type **JARVIS**), Launchpad, or the Dock icon. You don't need Terminal.
- **Shut down**, any of these:
  - the red **power button** (top right)
  - say or type **"Jarvis, shut down"** (handled on your computer, so it uses none of your plan)
  - just **close the JARVIS window**: it powers itself off 90 seconds later
  - open the **Stop JARVIS** app

## Usage protection

JARVIS runs on your Claude plan, so it's built to use as little as possible. You can change all of this in Settings:

| Guard | Default |
|---|---|
| Model | **Haiku**, the lightest and fastest (Sonnet or Opus available) |
| Usage cap | Pauses itself at **60%** of your 5-hour or weekly plan limit |
| Daily limit | **100** requests per day |
| Steps per request | At most **6** tool uses (searches, commands) |
| Conversation refresh | Starts a fresh context every **12** exchanges or after 20 idle minutes |
| Web search | On; turn it off to save more |

The **PLAN** meter in the top bar shows live 5-hour and weekly usage and today's request count. It turns amber when you get close to the cap and red at the cap. Voice, wake-word listening and the HUD run locally and use **none** of your plan.

## Talking to it

| Action | How |
|---|---|
| Push-to-talk | Click the mic or press **Ctrl + Space** |
| Hands-free | Turn on **WAKE**, then say *"Jarvis, what's on my calendar?"* |
| Type | Press `/` to focus the input, then press Enter |
| Interrupt | Press **Esc** |

## The voice

JARVIS speaks with **Kokoro**, a neural text-to-speech model that runs locally. You can choose from four refined British male voices: **George** (default, a composed butler tone), Fable, Lewis and Daniel. A subtle "holographic" filter gives it an AI-system sheen. Adjust the voice, speed and filter in Settings → Voice, and use **Play sample** to audition them.

## What it can do

It can search and read the web, report your Mac's status (CPU, memory, disk, top apps), open apps and websites, read files, set timers, and remember things about you across sessions. **Shell commands and file writes always ask for your approval** first.

## Updates

JARVIS updates itself from this repository. When a new version is out, an **⬆ UPDATE** button appears in the top bar. You can also check yourself under Settings → **Updates**. Click **Update now**, and JARVIS downloads the new version, installs it and restarts in a few seconds. Your settings, memories, sign-in and voice are kept.

**Fresh install on a new Mac** (Terminal, one line):
```bash
cd ~ && curl -L https://github.com/ishanbhimani4-stack/jarvis/archive/refs/heads/main.tar.gz | tar xz && bash jarvis-main/install.sh
```

## Files and troubleshooting

- The app is installed to `~/Library/Application Support/JARVIS`. Settings, memory and logs are in `~/.jarvis` (log: `~/.jarvis/jarvis.log`).
- **"Claude Code isn't signed in":** open Terminal and run `claude auth login`.
- **To reinstall or update:** double-click `Install JARVIS.command` again.
- **API-key mode:** in Settings → Intelligence, choose "API key" for faster, pay-as-you-go replies.
