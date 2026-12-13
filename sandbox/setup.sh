#!/usr/bin/env bash
# One-time setup for the worker inside the Vercel Sandbox. The sandbox is persistent,
# so this state survives stop/resume and only the first wake pays for it.
set -euo pipefail
[ -f "$HOME/.rf-ready" ] && exit 0
curl -fsSL https://app.factory.ai/cli | sh                       # droid → ~/.local/bin
npm install --no-audit --no-fund
sudo apt-get install -y -q fonts-noto-color-emoji >/dev/null 2>&1 || true   # emoji in screenshots
sudo npx -y playwright@1 install-deps chromium && npx -y playwright@1 install chromium   # headless browser for the walk
git config --global user.name "retention-factory"
git config --global user.email "retention-factory@users.noreply.github.com"
git config --global credential.helper '!f() { echo username=x-access-token; echo "password=$GH_TOKEN"; }; f'
touch "$HOME/.rf-ready"
