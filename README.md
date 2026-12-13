# claude-remote

A small, self-hosted web UI to run [Claude Code](https://docs.claude.com/en/docs/claude-code) agents on your machine and drive them from your phone or another computer, typically over [Tailscale](https://tailscale.com).

Typing into a terminal app on a phone is painful: no autocomplete, no voice typing, and missing keys. Navigating folders is painful too. claude-remote keeps the **real `claude` TUI** (every slash command, plan mode and permission prompt still works) and adds a phone-friendly layer around it.

## Features

- **Agents keep running in the background.** Each agent is a real `claude` process in a server-owned PTY. Close the tab or lock your phone and it keeps working. Reopen it and the output is replayed.
- **Session list** shows which agents are running or busy and when each one was last active.
- **Folder browser to start agents.** Tap through directories, filter them, and jump to recent folders or favorites. Git repos are marked. You can start a new conversation, `--continue` or `--resume`, add an optional first prompt, and optionally skip permissions.
- **Phone composer.** A native textarea, so Android/iOS autocomplete and voice typing work. Multi-line messages are sent as a single paste.
- **Quick keys.** Esc, ⇧Tab (mode switch), Tab, arrows, Enter, ^C, `/`, and 1/2/3 for permission prompts.
- **Touch scrolling.** A large draggable scrollbar, swipe-to-scroll, and a jump-to-bottom button.
- **Multiple devices at once.** Watch the same session from your laptop and phone. The session reconnects on its own after the phone sleeps or the network changes.
- **Installable as a PWA.** Use "Add to Home screen" for an app-like window.
- **Small.** A single Node server (~400 lines), vanilla JS frontend, no build step. Dependencies: `node-pty`, `ws`, `xterm.js`.

## Requirements

- Linux or macOS. Windows is untested.
- Node.js 20+ and a C/C++ toolchain, for `node-pty` (`build-essential` / `base-devel` / Xcode CLT).
- [Claude Code](https://docs.claude.com/en/docs/claude-code) installed and logged in, with `claude` on your `PATH`.

## Quick start

```bash
git clone https://github.com/srodriguezsu/claude-remote.git
cd claude-remote
npm install
npm run set-password -- myuser 'a-long-password'
npm start
```

Open `http://<your-machine>:5018/` and log in. The login cookie lasts a year per device, and the URL contains no secret, so you can bookmark it.

> If npm blocks `node-pty`'s install script (npm 11+), run `npm install-scripts approve node-pty && npm rebuild node-pty`.

### Run as a background service (Linux, systemd)

```bash
./install-service.sh
loginctl enable-linger $USER   # keep running when you're logged out
```

## Configuration

`config.json` is created on first run and is gitignored:

| key | default | |
|---|---|---|
| `user` / `passwordHash` | generated | set with `npm run set-password -- <user> <password>` (scrypt hash; changing it logs out every device) |
| `host` | `0.0.0.0` | **set this to your Tailscale IP** to listen only on the tailnet |
| `port` | `5018` | also `PORT` env var |
| `home` | `$HOME` | where the folder browser starts |
| `favorites` | `[]` | folder paths shown as quick chips |
| `claudeBin` | `claude` | path to the Claude Code binary |
| `scrollback` | `400000` | bytes of output kept per session for replay |

## Security

This app gives **full shell-level access to your machine** to anyone who logs in, especially if you start agents with skip-permissions. Treat it accordingly:

- **Don't expose it to the public internet.** Use Tailscale, WireGuard or a LAN, and set `host` to that interface's IP.
- If you must expose it, put it behind HTTPS (a reverse proxy, or `tailscale serve`) and use a strong password.
- Logins are rate-limited per IP after 5 failures. Login cookies are HttpOnly and stored server-side, hashed.

## Limitations

- Agents live inside the server process. **If the server restarts, running agents stop.** They stay listed, and **Restart** relaunches them with `claude --continue` in the same folder. (tmux-backed sessions that survive restarts are planned.)
- Single user.
- No push notifications yet.

## Contributing

Issues and PRs welcome. The whole codebase is `server.js` plus `public/`.

## License

[MIT](LICENSE)

---

Not affiliated with or endorsed by Anthropic. "Claude" and "Claude Code" are trademarks of Anthropic.
