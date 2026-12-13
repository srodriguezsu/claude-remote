#!/usr/bin/env bash
# Installs a systemd user service pointing at this checkout, using the current node and claude paths.
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
NODE="$(command -v node)"
CLAUDE_DIR="$(dirname "$(command -v claude || echo "$HOME/.local/bin/claude")")"
mkdir -p ~/.config/systemd/user
sed -e "s|%h/claude-remote|$DIR|" \
    -e "s|/usr/bin/env node|$NODE|" \
    -e "s|^Environment=PATH=.*|Environment=PATH=$CLAUDE_DIR:$(dirname "$NODE"):/usr/local/bin:/usr/bin:/bin|" \
    "$DIR/claude-remote.service" > ~/.config/systemd/user/claude-remote.service
systemctl --user daemon-reload
systemctl --user enable --now claude-remote
echo "Installed. Logs: journalctl --user -u claude-remote -f"
echo "Tip: run 'loginctl enable-linger $USER' so it keeps running while you're logged out."
