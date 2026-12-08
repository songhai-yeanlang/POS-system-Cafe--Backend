#!/usr/bin/env bash
set -euo pipefail

# Safe production deploy script:
#   1. Backup MySQL/MariaDB database (without exposing password on argv)
#   2. Pull latest fast-forward commit from Git
#   3. Install production dependencies (npm ci --omit=dev)
#   4. Run pending database migrations (aborts before restart on failure)
#   5. Restart backend process (PM2 / systemd / manual aaPanel Node)
#
# Usage:
#   bash scripts/deploy.sh
#   PM2_APP_NAME=pos-coffee-backend bash scripts/deploy.sh
#   GIT_BRANCH=main KEEP_BACKUPS=14 bash scripts/deploy.sh

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$APP_DIR"

GIT_BRANCH="${GIT_BRANCH:-main}"
BACKUP_DIR="${BACKUP_DIR:-$HOME/db-backups}"
KEEP_BACKUPS="${KEEP_BACKUPS:-14}"
SKIP_BACKUP="${SKIP_BACKUP:-false}"
PM2_APP_NAME="${PM2_APP_NAME:-}"
SYSTEMD_SERVICE="${SYSTEMD_SERVICE:-}"

if [[ ! -f "$APP_DIR/.env" ]]; then
  echo "[deploy][ERROR] Missing .env file in $APP_DIR" >&2
  exit 1
fi

TMP_CNF=""
BACKUP_FILE=""
cleanup() {
  if [[ -n "$TMP_CNF" && -f "$TMP_CNF" ]]; then
    rm -f "$TMP_CNF"
  fi
}
trap cleanup EXIT

if [[ "$SKIP_BACKUP" != "true" ]]; then
  DUMP_BIN=""
  if command -v mariadb-dump >/dev/null 2>&1; then
    DUMP_BIN="mariadb-dump"
  elif command -v mysqldump >/dev/null 2>&1; then
    DUMP_BIN="mysqldump"
  else
    echo "[deploy][ERROR] Neither mariadb-dump nor mysqldump is installed. Set SKIP_BACKUP=true only if you already have a fresh backup." >&2
    exit 1
  fi

  TMP_CNF="$(mktemp)"
  chmod 600 "$TMP_CNF"

  DB_NAME="$(node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const rawEnv = fs.readFileSync(path.join(process.cwd(), ".env"), "utf8");
    let parsed;
    try {
      parsed = require("dotenv").parse(rawEnv);
    } catch {
      parsed = {};
      for (const line of rawEnv.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const eq = trimmed.indexOf("=");
        if (eq === -1) continue;
        const key = trimmed.slice(0, eq).trim();
        let val = trimmed.slice(eq + 1).trim();
        if ((val.startsWith("\"") && val.endsWith("\"")) || (val.startsWith("\x27") && val.endsWith("\x27"))) {
          val = val.slice(1, -1);
        }
        parsed[key] = val;
      }
    }
    const esc = (v) => String(v ?? "").replace(/\\/g, "\\\\").replace(/"/g, "\\\"");
    const host = parsed.DB_HOST || "localhost";
    const port = parsed.DB_PORT || "3306";
    const user = parsed.DB_USER || "";
    const password = parsed.DB_PASSWORD || "";
    const dbName = parsed.DB_NAME || "";
    if (!user || !dbName) {
      console.error("[deploy][ERROR] DB_USER and DB_NAME must be set in .env");
      process.exit(1);
    }
    const cnf = [
      "[client]",
      `host="${esc(host)}"`,
      `port="${esc(port)}"`,
      `user="${esc(user)}"`,
      `password="${esc(password)}"`
    ].join("\n") + "\n";
    fs.writeFileSync(process.argv[1], cnf, { mode: 0o600 });
    process.stdout.write(dbName);
  ' "$TMP_CNF")"

  mkdir -p "$BACKUP_DIR"
  TIMESTAMP="$(date +%F_%H%M%S)"
  SAFE_DB_FILE="${DB_NAME//[^A-Za-z0-9._-]/_}"
  BACKUP_FILE="$BACKUP_DIR/${SAFE_DB_FILE}_${TIMESTAMP}.sql"

  echo "[deploy] 1/5 Backing up database '$DB_NAME' to $BACKUP_FILE ..."
  "$DUMP_BIN" --defaults-extra-file="$TMP_CNF" --single-transaction --routines --triggers "$DB_NAME" > "$BACKUP_FILE"
  chmod 600 "$BACKUP_FILE"
  rm -f "$TMP_CNF"
  TMP_CNF=""

  # Keep only the newest KEEP_BACKUPS snapshots for this database
  if [[ "$KEEP_BACKUPS" =~ ^[0-9]+$ ]] && [[ "$KEEP_BACKUPS" -gt 0 ]]; then
    ls -1t "$BACKUP_DIR/${SAFE_DB_FILE}_"*.sql 2>/dev/null | tail -n +"$((KEEP_BACKUPS + 1))" | xargs -r rm -f
  fi
else
  echo "[deploy] 1/5 Skipping backup (SKIP_BACKUP=true)"
fi

echo "[deploy] 2/5 Pulling origin/$GIT_BRANCH (fast-forward only) ..."
git fetch origin "$GIT_BRANCH"
git pull --ff-only origin "$GIT_BRANCH"

echo "[deploy] 3/5 Installing production dependencies ..."
npm ci --omit=dev

echo "[deploy] 4/5 Running pending database migrations ..."
if ! npm run migrate; then
  echo "[deploy][ERROR] Migration failed — backend was NOT restarted." >&2
  if [[ -n "$BACKUP_FILE" ]]; then
    echo "[deploy][HINT] To restore backup: mysql -u <DB_USER> -p '$DB_NAME' < '$BACKUP_FILE'" >&2
  fi
  exit 1
fi

echo "[deploy] 5/5 Restarting backend service ..."
if [[ -n "$PM2_APP_NAME" ]]; then
  pm2 restart "$PM2_APP_NAME"
elif [[ -n "$SYSTEMD_SERVICE" ]]; then
  sudo systemctl restart "$SYSTEMD_SERVICE"
else
  echo "[deploy][INFO] Migration succeeded. Restart your backend in aaPanel -> Node (or pass PM2_APP_NAME=<name>)."
fi

echo "[deploy] Done."
