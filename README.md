# claude-remote

Keep Claude Code agents running on this machine and drive them from your phone or laptop browser (over Tailscale).

- Each agent is a real `claude` process in a server-owned PTY: it keeps working when you close the tab or lock the phone.
- Session list with live/busy status, a folder browser to start new agents (recent folders, `--continue`/`--resume`, optional first prompt).
- Terminal view (xterm.js) plus a phone composer: a native textarea, so Android autocomplete and voice typing work, and quick keys (Esc, ⇧Tab, arrows, ^C, 1/2/3 for permission prompts).
- Several devices can watch the same session at once. The session reconnects on its own after the phone sleeps.

## Run
```
npm install
npm start                      # first run creates user "admin" and prints a random password
```
Set your login (the password is stored only as a scrypt hash in `config.json`, and changing it logs out every device):
```
npm run set-password -- <user> <password>
```
Open `http://<tailscale-ip>:5018/`, log in, and you stay logged in for a year on that device. The URL never contains a secret, so it's safe to bookmark. Logins are rate-limited after 5 failed attempts.

Config lives in `config.json`: `user`, `passwordHash`, `port`, `host`, `home`, `favorites` (folder paths shown as chips), `claudeBin`.

## Run as a service
```
cp claude-remote.service ~/.config/systemd/user/
systemctl --user daemon-reload && systemctl --user enable --now claude-remote
loginctl enable-linger $USER   # keep it running while you're logged out
```
Agents do not survive a restart of the server itself. After a restart they show as stopped, and **Restart** relaunches each one with `claude --continue` in the same folder.
