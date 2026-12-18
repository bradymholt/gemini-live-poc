# Gemini-Live-POC

Talk to Claude Code on your Raspberry Pi by voice. A web page with a big talk button uses
Gemini Live for the ears and mouth, and hands real work to Claude Code running on the Pi.

```
phone browser ──https (Tailscale)──> Pi: server.mjs ──> Gemini Live (voice)
                                                  └──> `claude -p` (does the work)
```

Your Gemini API key stays on the Pi. The browser never sees it.

## Run it on the Pi

```bash
git clone https://github.com/bradymholt/Gemini-Live-POC.git
cd Gemini-Live-POC
./start.sh
```

`start.sh` asks for your Gemini API key once (saved in `.env`), installs the one
dependency, turns on `tailscale serve` for HTTPS on port 8444, and prints the URL and access token.

On your phone, open `https://<pi-name>.<tailnet>.ts.net:8444/#token=<token>` once. The token is
remembered after that. Tap **Tap to talk**.

Needs: Node 18+, Claude Code logged in on the Pi, Tailscale, and HTTPS enabled for your tailnet
(Tailscale admin console, DNS tab). Browsers only allow the microphone over HTTPS, which is why
Tailscale serves the page.

## How it behaves

- Say what you want done. Gemini passes it to Claude Code, says it's started, and keeps talking.
- When Claude Code finishes, Gemini speaks up with a short summary. Tasks run one at a time.
- Each call gets its own Claude Code session: one process that stays running for the call, so
  follow-ups like "now commit that" have context and there's no start-up wait between tasks.
- A dropped connection or reloaded page rejoins the same call and session. The session ends when you
  hang up in the app, or `CALL_IDLE_MIN` after the last connection closes.
- Say "start fresh" for an empty session, or "pick up where we left off" to continue the previous
  call's conversation.
- Long tasks show each step as it happens, and Gemini gives a short spoken update every minute or two.
- You can also type a message instead of talking.

## Settings (environment variables or `.env`)

| Variable | Default | Meaning |
|---|---|---|
| `GEMINI_API_KEY` | none | Required |
| `GEMINI_MODEL` | `gemini-4-live` | Live API model |
| `GEMINI_VOICE` | Gemini default | Voice name, optional |
| `CLAUDE_CWD` | home directory | Folder Claude Code works in |
| `CLAUDE_ARGS` | `--permission-mode auto` | Extra flags for `claude -p`. Auto mode runs commands such as `ssh` on its own and refuses risky ones. Anything refused fails rather than hanging. Use `--permission-mode acceptEdits` to allow only file edits. |
| `VOICE_TOKEN` | random, saved in `.token` | Access token |
| `PORT` / `BIND` | `8787` / `127.0.0.1` | Local listener, proxied by Tailscale |
| `HTTPS_PORT` | `8444` | Tailscale HTTPS port. Its own port so it doesn't replace whatever is already on 443. Tailnet only. |
| `JOB_TIMEOUT_MIN` | `30` | Stops a runaway task |
| `CALL_IDLE_MIN` | `10` | How long a call's Claude Code session waits for a reconnect before ending |

## Security notes

Anyone with the token and tailnet access can make Claude Code run tasks on the Pi, so keep
`CLAUDE_CWD` and `CLAUDE_ARGS` as tight as you're comfortable with. The server only listens on
localhost, and Tailscale limits who can reach it.

## Status

Untested against the real Gemini Live API and a real Pi; the server and Claude Code hand-off were
checked against local stand-ins. If something fails, the page shows the error.

## Android app

The web page stops when the phone's screen turns off. The Android app in `android/` keeps the call
going in the background, like a phone call, with Mute and Hang up in its notification.

- GitHub Actions builds it on every push to `android/` and publishes `pi-voice.apk` as the latest
  release: https://github.com/bradymholt/gemini-live-poc/releases/latest/download/pi-voice.apk
- Install it on the phone (Android 10+), allow installs from your browser or Files app when asked,
  then paste the bridge link with `#token=` into Settings and tap **Start call**.
- Tailscale must be connected on the phone. For long calls, tap **Allow running in background** so
  battery saving doesn't stop it.
- Signing: set the `ANDROID_KEYSTORE_B64` (base64 PKCS12, alias `pivoice`) and
  `ANDROID_KEYSTORE_PASSWORD` repo secrets so every build uses the same key and installs as an
  update. Without them each build has a different key and the old app must be uninstalled first.
