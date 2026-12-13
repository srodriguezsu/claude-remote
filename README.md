# claude-remote

Keep Claude Code agents running on this machine and drive them from your phone or laptop browser (over Tailscale).

- Each agent is a real `claude` process in a server-owned PTY: it keeps working when you close the tab or lock the phone.
- Session list with live/busy status, a folder browser to start new agents (recent folders, `--continue`/`--resume`, optional first prompt).
- Terminal view (xterm.js) plus a phone composer: a native textarea, so Android autocomplete and voice typing work, and quick keys (Esc, ⇧Tab, arrows, ^C, 1/2/3 for permission prompts).
- Several devices can watch the same session at once. The session reconnects on its own after the phone sleeps.

## Run
```
npm install
npm start                      # prints the login URL with the token
```
Open `http://<tailscale-ip>:5018/login?token=<token>` once on each device. This sets a cookie for a year. In Chrome, use "Add to Home screen" to get an app-like window.

Config lives in `config.json`, which is created on first run: `token`, `port`, `host`, `home`, `favorites` (folder paths shown as chips), `claudeBin`.

## Run as a service
```
cp claude-remote.service ~/.config/systemd/user/
systemctl --user daemon-reload && systemctl --user enable --now claude-remote
loginctl enable-linger $USER   # keep it running while you're logged out
```
Agents do not survive a restart of the server itself. After a restart they show as stopped, and **Restart** relaunches each one with `claude --continue` in the same folder.
