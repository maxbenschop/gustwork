#!/bin/sh
# Gustwork on one server: the installer, and the `gustwork` command it leaves behind.
#
#   curl -fsSL https://github.com/maxbenschop/gustwork/releases/latest/download/install.sh | sudo sh
#
#   gustwork install    set up or reconfigure (safe to run again; never changes existing secrets)
#   gustwork doctor     check everything the install depends on and print a fix for each failure
#   gustwork upgrade    back up the database, pull the new release, migrate, restart
#   gustwork backup     back up the database now (install schedules it nightly), optionally copying it off the server
#   gustwork restore    put a backup back, here or on a new server
#   gustwork images     load the images of an offline bundle, or push them to your own registry
#   gustwork compose    run `docker compose` for this install, e.g. `gustwork compose logs -f worker`
#   gustwork <other>    a server command in the worker, e.g. `gustwork auth link you@example.com`
#
# Everything lives in one directory (/opt/gustwork as root, ~/gustwork otherwise): .env (settings
# and secrets), docker-compose.yml (the release's own), compose.server.yml (Caddy and what is
# published), caddy/Caddyfile, backups/. Docs: docs/install.md, docs/install/day-2.md (backups).
#
# Without internet access: unpack the offline bundle of a release and run this script from it
# (it is the bundle's `gustwork`). It then takes the release files and images from the bundle
# and downloads nothing. Docs: docs/air-gapped.md.
set -eu

REPO="${GUSTWORK_REPO:-maxbenschop/gustwork}"

# Sizing table (docs/install.md): below the minimum the install stops, below the recommendation it warns.
MIN_CPUS=2 REC_CPUS=4
MIN_MEM_MB=3500 REC_MEM_MB=7500
MIN_DISK_GB=15 REC_DISK_GB=40

say() { printf '%s\n' "$*"; }
step() { printf '\n==> %s\n' "$*"; }
warn() { printf 'Warning: %s\n' "$*" >&2; }
die() {
  printf '\nError: %s\n' "$*" >&2
  exit 1
}

usage() {
  cat <<'EOF'
Usage: gustwork <command>

  install [--domain <name>] [--email <address>] [--version <x.y.z>] [--dir <path>] [--build] [--yes] [--force]
          [--tls internal | --tls-cert <file> --tls-key <file>] [--registry <host/path>] [--bundle <dir>]
          [--no-backup-schedule | --backup-schedule]
      Set up Gustwork here, or change its domain. Safe to run again: values already
      in .env are never changed, apart from the domain and email you give.
        --domain   DNS name that points at this server, or "localhost" (HTTP, this machine only)
        --email    The owner's email: their sign-in, and certificate notices
        --version  Release to run (default: the newest on a first install, the installed one after)
        --build    Build the images from this checkout instead of pulling a release
        --yes      Don't ask; fail if something needed is missing
        --force    Continue on a server below the minimum size
        --tls internal          HTTPS from Caddy's own certificate authority instead of Let's Encrypt
        --tls-cert, --tls-key   HTTPS with your own certificate (PEM), for example from an internal CA
        --registry Pull the images from your own registry (see `images push`) instead of ghcr.io
        --bundle   An unpacked offline bundle to install from (default: the one this script is in)
        --no-backup-schedule    Don't back up the database nightly (kept in .env; --backup-schedule undoes it)
  doctor              Check the install and print a fix for each failure
  upgrade [<x.y.z>]   Back up the database, pull that release (default: the newest), migrate, restart
  backup [--to <target>]
      Back up the database to backups/ now; two weeks are kept. --to also copies every backup
      to <target> from now on (saved in .env as GUSTWORK_BACKUP_TO; --to off stops it):
      a directory (/mnt/nas/gustwork), an S3 URL (s3://bucket/prefix, needs the aws CLI;
      GUSTWORK_BACKUP_S3_ENDPOINT for other S3-compatible storage) or an rclone remote
      (remote:path, needs rclone). The secret key and the GitHub App key are never in a backup.
  restore <file> [--yes]
      Replace the database with a backup of `gustwork backup` (.sql.gz). What is there now is backed
      up first. On a new server: put the old .env in place, install, then restore.
  images list | load | push --registry <host/path> [--bundle <dir>]
      The images of an offline bundle: list them, load them into Docker here, or load, retag
      and push them to your own registry (log in to it first with `docker login`).
  compose <args>      Run docker compose for this install
  url [<address>]     Show the address people open Gustwork at, or save another one
  auth link <email>   Print a one-time sign-in link (and any other server command of the worker)
EOF
}

# ── .env ────────────────────────────────────────────────────────────────────

# env_get KEY: the value in .env, or nothing.
env_get() {
  [ -f "$ENV_FILE" ] || return 0
  env_read "$1"
}
env_read() {
  sed -n "s/^$1=//p" "$ENV_FILE" | tail -n 1 | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\1/"
}

# env_rewrite COMMAND...: pass .env through a command. In one step, so that a full disk or a power cut never
# leaves half of the file with the secret key. Keeps its mode and owner, and follows a link to it.
env_rewrite() {
  env_real=$(readlink -f "$ENV_FILE" 2>/dev/null) || env_real="$ENV_FILE"
  cp -p "$env_real" "$env_real.tmp" && "$@" <"$env_real" >"$env_real.tmp" && mv -f "$env_real.tmp" "$env_real"
}

# env_set KEY VALUE: replace the line, or add it. For settings only; secrets go through env_default.
env_set() {
  if grep -q "^$1=" "$ENV_FILE" 2>/dev/null; then
    (export K="$1" V="$2" && env_rewrite awk 'index($0, ENVIRON["K"] "=") == 1 { print ENVIRON["K"] "=" ENVIRON["V"]; next } { print }')
  else
    # A file edited by hand can lack its last newline: without one, this would become part of its last value.
    [ -z "$(tail -c 1 "$ENV_FILE" 2>/dev/null)" ] || echo >>"$ENV_FILE"
    printf '%s=%s\n' "$1" "$2" >>"$ENV_FILE"
  fi
}

# env_default KEY VALUE: set only when .env has no value yet. Generated secrets are written
# once and never again: changing GUSTWORK_SECRET_KEY would make saved API keys unreadable.
env_default() {
  [ -n "$(env_get "$1")" ] || env_set "$1" "$2"
}

env_unset() {
  grep -q "^$1=" "$ENV_FILE" 2>/dev/null || return 0
  (export K="$1" && env_rewrite awk 'index($0, ENVIRON["K"] "=") != 1')
}

random_hex() { od -An -N"$1" -tx1 /dev/urandom | tr -d ' \n'; }
random_base64() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -base64 "$1"
  else
    head -c "$1" /dev/urandom | base64 | tr -d '\n'
  fi
}

# ── Setup shared by every command ───────────────────────────────────────────

SUDO=""
if [ "$(id -u)" != 0 ] && command -v sudo >/dev/null 2>&1; then SUDO="sudo"; fi

# The directory this script is in, when it is a file (not `curl | sh`). Follows the
# `gustwork` link on the PATH back to the install directory.
script_dir() {
  self="$0"
  case "$self" in
  */*) ;;
  gustwork) self=$(command -v "$self" 2>/dev/null) || return 0 ;;
  *) return 0 ;;
  esac
  [ -f "$self" ] || return 0
  if [ -L "$self" ]; then
    target=$(readlink "$self")
    case "$target" in /*) self="$target" ;; *) self="$(dirname "$self")/$target" ;; esac
  fi
  (cd "$(dirname "$self")" && pwd -P)
}

# Where the install lives: --dir, GUSTWORK_DIR, the directory of an installed `gustwork`, or the default.
resolve_dir() {
  here=$(script_dir)
  if [ "$(id -u)" = 0 ]; then base=/opt; else base="$HOME"; fi
  if [ -n "${DIR:-}" ]; then :
  elif [ -n "${GUSTWORK_DIR:-}" ]; then DIR="${GUSTWORK_DIR}"
  elif [ -n "$here" ] && [ -f "$here/.env" ] && [ -f "$here/compose.server.yml" ]; then DIR="$here"
  else DIR="$base/gustwork"; fi
  ENV_FILE="$DIR/.env"
}

need_install() {
  [ -f "$ENV_FILE" ] && [ -f "$DIR/compose.server.yml" ] || die "No Gustwork install in $DIR. Run \`gustwork install\` first, or set GUSTWORK_DIR."
  [ -r "$ENV_FILE" ] || die "Can't read $ENV_FILE. Run this with sudo."
}

find_docker() {
  if docker info >/dev/null 2>&1; then
    DOCKER="docker"
  elif [ -n "$SUDO" ] && $SUDO docker info >/dev/null 2>&1; then
    DOCKER="$SUDO docker"
  else
    return 1
  fi
}

# docker compose for this install: the release's file, the server layer, then local layers.
dc() {
  if [ -f "$DIR/compose.override.yml" ]; then set -- -f "$DIR/compose.override.yml" "$@"; fi
  if [ -f "$DIR/compose.local.yml" ]; then set -- -f "$DIR/compose.local.yml" "$@"; fi
  $DOCKER compose --project-directory "$DIR" -f "$DIR/docker-compose.yml" -f "$DIR/compose.server.yml" "$@"
}

# A server command in the worker (apps/worker/scripts/gustwork.ts). A stopped worker still has its image.
in_worker() {
  if [ -n "$(dc ps -q --status running worker 2>/dev/null)" ]; then
    dc exec -T worker gustwork "$@"
  else
    dc run --rm --no-deps -T worker gustwork "$@"
  fi
}

# undo_with COMMAND: what to do when this script stops before `no_undo`: an error, Ctrl-C, a closed connection.
undo_with() {
  trap "$1" EXIT
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM
}
no_undo() { trap - EXIT HUP INT TERM; }

# Reads one line into `answer`. Under `curl | sh` stdin is the script itself, so the answer comes
# straight from the terminal. Never `exec </dev/tty`: the shell would then read its next commands
# from the terminal once the script ends.
read_answer() {
  if [ "$ASK_TTY" = 1 ]; then read -r answer </dev/tty; else read -r answer; fi
}

confirm() {
  [ "$ASSUME_YES" = 1 ] && return 0
  [ "$INTERACTIVE" = 1 ] || return 1
  printf '%s [Y/n] ' "$1"
  read_answer || answer=n
  case "$answer" in "" | y* | Y*) return 0 ;; *) return 1 ;; esac
}

# ask VAR "Question" default
ask() {
  eval "current=\${$1:-}"
  [ -n "$current" ] && return 0
  if [ "$INTERACTIVE" = 1 ] && [ "$ASSUME_YES" != 1 ]; then
    printf '%s%s: ' "$2" "${3:+ [$3]}"
    read_answer || answer=""
    [ -n "$answer" ] || answer="$3"
  else
    answer="$3"
  fi
  eval "$1=\$answer"
}

# ── install ─────────────────────────────────────────────────────────────────

need_docker() {
  if ! command -v docker >/dev/null 2>&1; then
    [ "$(uname -s)" = Linux ] || die "Docker is not installed. Install Docker Desktop (https://docs.docker.com/get-docker/), start it, and run this again."
    [ -z "$BUNDLE" ] || die "Docker is not installed, and an offline bundle can't install it. Install Docker Engine and the Compose plugin from your internal package mirror, then run this again."
    confirm "Docker is not installed. Install it now with Docker's own script (https://get.docker.com)?" ||
      die "Gustwork needs Docker. Install it (https://docs.docker.com/engine/install/) and run this again, or pass --yes to let this script do it."
    step "Installing Docker"
    curl -fsSL https://get.docker.com | $SUDO sh
  fi
  find_docker || die "Docker is installed but not answering. Start it (\`sudo systemctl start docker\`), or run this with sudo."
  cv=$($DOCKER compose version --short 2>/dev/null) ||
    die "Docker Compose v2 is missing. Install the docker-compose-plugin package (https://docs.docker.com/compose/install/linux/) and run this again."
  cv=${cv#v}
  major=${cv%%.*}
  rest=${cv#*.}
  minor=${rest%%.*}
  if [ "$major" -lt 2 ] || { [ "$major" -eq 2 ] && [ "$minor" -lt 24 ]; }; then
    die "Docker Compose $cv is too old; Gustwork's server setup needs 2.24 or newer. Update the docker-compose-plugin package and run this again."
  fi
}

# Prints one row of the sizing check and records failures.
size_row() { # label have unit minimum recommended shown
  if [ "$2" -lt "$4" ]; then
    verdict="too small (minimum $7)"
    SIZE_FAILED=1
  elif [ "$2" -lt "$5" ]; then
    verdict="ok, below the recommended $8"
  else
    verdict="ok"
  fi
  printf '  %-8s %-14s %s\n' "$1" "$6" "$verdict"
}

check_host() {
  step "Checking this server"
  info=$($DOCKER info --format '{{.NCPU}} {{.MemTotal}} {{.DockerRootDir}}')
  cpus=${info%% *}
  rest=${info#* }
  mem_mb=$((${rest%% *} / 1048576))
  docker_root=${rest#* }
  # Images and sandboxes live in Docker's directory; fall back to the install directory (Docker Desktop keeps its own disk).
  disk_path="$DIR"
  [ -d "$docker_root" ] && disk_path="$docker_root"
  disk_gb=$(($(df -Pk "$disk_path" | awk 'NR==2 { print $4 }') / 1048576))

  SIZE_FAILED=0
  size_row CPU "$cpus" "" $MIN_CPUS $REC_CPUS "$cpus vCPU" "$MIN_CPUS vCPU" "$REC_CPUS vCPU"
  size_row Memory "$mem_mb" "" $MIN_MEM_MB $REC_MEM_MB "$(((mem_mb + 512) / 1024)) GB" "4 GB" "8 GB"
  size_row Disk "$disk_gb" "" $MIN_DISK_GB $REC_DISK_GB "$disk_gb GB free" "$MIN_DISK_GB GB free" "$REC_DISK_GB GB free"
  if [ "$SIZE_FAILED" = 1 ]; then
    if [ -f "$ENV_FILE" ]; then
      # Already installed here: say so, but don't block a reconfigure or the fix for a full disk.
      warn "This server is below Gustwork's minimum size (sizing guide: docs/install.md)."
    elif [ "$FORCE" = 1 ]; then
      warn "Continuing on a server below the minimum size (--force)."
    else
      die "This server is too small for Gustwork (sizing guide: docs/install.md). Use a larger one, or pass --force to try anyway."
    fi
  fi

  # One vCPU and 2 GB stay with Postgres, the web app and the worker; each concurrent run gets about 1 vCPU and 3 GB.
  # Memory counts in whole GB, rounded: a server sold as 8 GB reports about 7,940 MB, because the kernel keeps some.
  by_cpu=$((cpus - 1))
  by_mem=$((((mem_mb + 512) / 1024 - 2) / 3))
  RUNS=$by_cpu
  [ "$by_mem" -lt "$RUNS" ] && RUNS=$by_mem
  [ "$RUNS" -lt 1 ] && RUNS=1
  [ "$RUNS" -gt 8 ] && RUNS=8
  # An install that already chose a number keeps it.
  chosen=$(env_get GUSTWORK_WORKER_CONCURRENCY)
  say "  Agents   ${chosen:-$RUNS} at a time    (GUSTWORK_WORKER_CONCURRENCY in .env)"
}

valid_domain() {
  case "$1" in
  localhost) return 0 ;;
  *[!a-z0-9.-]* | "" | .* | *. | -* | *..*) return 1 ;;
  *[0-9]) return 1 ;; # an IP address, or a name ending in a digit: no certificate for those
  *.*) return 0 ;;
  *) return 1 ;;
  esac
}

ask_settings() {
  step "Settings"
  default_domain=$(env_get GUSTWORK_DOMAIN)
  default_email=$(env_get GUSTWORK_OWNER_EMAIL)
  ask DOMAIN "Domain name that points at this server (or \"localhost\" to try Gustwork on this machine)" "$default_domain"
  DOMAIN=$(printf '%s' "$DOMAIN" | tr '[:upper:]' '[:lower:]' | sed -e 's|^https\{0,1\}://||' -e 's|/.*$||')
  [ -n "$DOMAIN" ] || die "A domain is needed. Pass --domain gustwork.example.com (or --domain localhost)."
  valid_domain "$DOMAIN" ||
    die "\"$DOMAIN\" is not a domain name. HTTPS certificates need a DNS name, not an IP address: point a name at this server, or use a free one such as 203-0-113-7.sslip.io (your IP with dashes)."

  [ "$DOMAIN" = localhost ] && [ -z "$default_email" ] && default_email="owner@gustwork.localhost"
  ask EMAIL "Your email (the owner account, and certificate notices)" "$default_email"
  case "$EMAIL" in
  *[[:space:]]* | *@*@*) die "\"$EMAIL\" is not an email address." ;;
  ?*@?*.?*) ;;
  *) die "An email address is needed for the owner account. Pass --email you@example.com." ;;
  esac

  if [ "$DOMAIN" = localhost ]; then
    URL="http://localhost"
    ATTACH_URL="ws://localhost/_attach"
  else
    URL="https://$DOMAIN"
    ATTACH_URL="wss://$DOMAIN/_attach"
  fi
  # How Caddy gets its certificate: Let's Encrypt (acme, needs the internet), its own CA, or your files.
  [ -n "$TLS" ] || TLS=$(env_get GUSTWORK_TLS)
  [ -n "$TLS" ] || TLS=acme
  case "$TLS" in
  acme | internal) ;;
  files) [ -n "$TLS_CERT" ] || [ -f "$DIR/caddy/certs/cert.pem" ] || die "--tls-cert and --tls-key are needed: no certificate is installed in $DIR/caddy/certs yet." ;;
  *) die "--tls takes \"internal\". For your own certificate use --tls-cert <file> --tls-key <file>." ;;
  esac
  say "  Address  $URL"
  say "  Owner    $EMAIL"
  if [ "$DOMAIN" != localhost ]; then
    case "$TLS" in
    internal) say "  HTTPS    Caddy's own certificate authority (browsers must trust its root, see docs/air-gapped.md)" ;;
    files) say "  HTTPS    your certificate" ;;
    esac
  fi
}

write_env() {
  step "Writing $ENV_FILE"
  if [ ! -f "$ENV_FILE" ]; then
    (umask 077 && printf '# Gustwork settings and secrets. Written by `gustwork install`, which never changes a value that is\n# already here apart from the address and owner you give it. Every setting: env.example in the release.\n# Keep this file: GUSTWORK_SECRET_KEY decrypts the saved model API keys and cannot be recovered.\n' >"$ENV_FILE")
    created=1
  else
    created=0
  fi
  chmod 600 "$ENV_FILE"
  previous_url=$(env_get GUSTWORK_URL)
  previous_email=$(env_get GUSTWORK_OWNER_EMAIL)

  # Settings: these follow what was just asked.
  env_set GUSTWORK_DOMAIN "$DOMAIN"
  env_set GUSTWORK_URL "$URL"
  env_set GUSTWORK_OWNER_EMAIL "$EMAIL"
  # The browser terminal goes through Caddy; SSH into sandboxes is published on 2222.
  env_set GUSTWORK_ATTACH_URL "$ATTACH_URL"
  env_set GUSTWORK_SSH_HOST "$DOMAIN"
  # Published only on this machine when there is no domain.
  if [ "$DOMAIN" = localhost ]; then env_set GUSTWORK_BIND 127.0.0.1; else env_set GUSTWORK_BIND 0.0.0.0; fi
  if [ "$TLS" = acme ]; then env_unset GUSTWORK_TLS; else env_set GUSTWORK_TLS "$TLS"; fi
  if [ -n "$REGISTRY" ]; then
    # Every image from your registry, under the names `gustwork images push` gave them.
    env_set GUSTWORK_REGISTRY "$REGISTRY"
    env_set GUSTWORK_POSTGRES_IMAGE "$REGISTRY/postgres:17"
    env_set GUSTWORK_CADDY_IMAGE "$REGISTRY/caddy:2"
  fi

  # Defaults and generated secrets: written once, never changed.
  env_default GUSTWORK_SECRET_KEY "$(random_base64 32)"
  env_default POSTGRES_PASSWORD "$(random_hex 24)"
  env_default GUSTWORK_WORKER_CONCURRENCY "$RUNS"
  # Caddy is the one proxy in front of the web app, so its X-Forwarded-For is the client's address.
  env_default GUSTWORK_TRUSTED_PROXIES 1

  if [ "$created" = 1 ]; then say "  Created, with new secrets."; else say "  Updated the address and email; everything else was left as it is."; fi
  if [ -n "$previous_email" ] && [ "$previous_email" != "$EMAIL" ]; then
    OWNER_CHANGED=1
  fi
  # The app has its own saved copy of the address, which wins (save_address). The mark stays until that
  # one is changed too, so a run that stops before it is finished by the next one.
  if [ -n "$previous_url" ] && [ "$previous_url" != "$URL" ]; then
    : >"$DIR/.address-changed"
  fi
  if [ -f "$DIR/.address-changed" ]; then ADDRESS_CHANGED=1; fi
}

# A changed address, saved in the app: sign-in links, emails and single sign-on use that one, not
# GUSTWORK_URL. Before waiting for the address to answer: Caddy already serves only the new one.
save_address() {
  [ "$ADDRESS_CHANGED" = 1 ] || return 0
  if in_worker url "$URL" >/dev/null 2>&1; then
    rm -f "$DIR/.address-changed"
    ADDRESS_SAVED=1
  fi
}

write_caddyfile() {
  mkdir -p "$DIR/caddy"
  tls=""
  hsts=""
  if [ "$DOMAIN" = localhost ]; then
    site="http://localhost"
    global=""
  elif [ "$TLS" = internal ]; then
    # No certificate authority on the internet is asked: Caddy signs with its own.
    site="$DOMAIN"
    global=""
    tls="	tls internal
"
  elif [ "$TLS" = files ]; then
    site="$DOMAIN"
    global=""
    tls="	tls /etc/caddy/certs/cert.pem /etc/caddy/certs/key.pem
"
    if [ -n "$TLS_CERT" ]; then
      [ -f "$TLS_CERT" ] && [ -n "$TLS_KEY" ] && [ -f "$TLS_KEY" ] || die "--tls-cert and --tls-key must both name a file."
      mkdir -p "$DIR/caddy/certs"
      chmod 700 "$DIR/caddy/certs"
      cp "$TLS_CERT" "$DIR/caddy/certs/cert.pem"
      cp "$TLS_KEY" "$DIR/caddy/certs/key.pem"
    fi
  else
    site="$DOMAIN"
    global="{
	email $EMAIL
}

"
  fi
  # HSTS: browsers refuse plain HTTP for this name, and certificates they don't trust, for a year. Not with
  # Caddy's own authority (--tls internal), where it would lock out every browser that lacks its root.
  if [ "$DOMAIN" != localhost ] && [ "$TLS" != internal ]; then
    hsts="	header Strict-Transport-Security max-age=31536000
"
  fi
  cat >"$DIR/caddy/Caddyfile" <<EOF
# Written by \`gustwork install\`; changes here are overwritten. Settings live in ../.env.
$global$site {
${tls}${hsts}	encode zstd gzip
	# The browser terminal's WebSocket, to the worker's terminal gateway (GUSTWORK_ATTACH_URL).
	handle /_attach* {
		reverse_proxy worker:3200
	}
	handle {
		reverse_proxy web:3000
	}
}
EOF
}

# True when this install runs images built from a checkout (install --build).
local_build() { [ -n "$(env_get GUSTWORK_SOURCE)" ]; }

# Copies a file of the release being installed: from the checkout it is built from (--build),
# the checkout this script runs in, or the GitHub Release.
fetch() { # path-in-repo destination
  here=$(script_dir)
  from=""
  if local_build && [ -f "$(env_get GUSTWORK_SOURCE)/$1" ]; then
    from="$(env_get GUSTWORK_SOURCE)/$1"
  elif [ -n "$here" ] && [ -f "$here/../$1" ] && [ -f "$here/../apps/worker/Dockerfile" ]; then
    from="$here/../$1"
  fi
  # In an offline bundle the release files lie flat next to the script, which is named `gustwork` there.
  bundled="${1##*/}"
  [ "$bundled" = install.sh ] && bundled=gustwork
  if [ -z "$from" ] && [ -n "$BUNDLE" ] && [ -f "$BUNDLE/$bundled" ]; then from="$BUNDLE/$bundled"; fi
  if [ -n "$from" ]; then
    [ "$from" -ef "$2" ] || cp "$from" "$2.new"
  else
    version=$(env_get GUSTWORK_VERSION)
    release="the newest release" base="https://github.com/$REPO/releases/latest/download"
    if [ -n "$version" ]; then release="release $version" base="https://github.com/$REPO/releases/download/v$version"; fi
    curl -fsSL "$base/${1##*/}" -o "$2.new" ||
      die "Could not download ${1##*/} for $release from github.com/$REPO. Check the version (https://github.com/$REPO/releases) and this server's internet access."
  fi
  if [ -f "$2.new" ]; then mv "$2.new" "$2"; fi
}

# ── moving to another release ───────────────────────────────────────────────
#
# The old release keeps running until the new one's files and images are here and its migrations are in.
# When any of that fails, or the command is stopped, everything goes back to how it was: a mistyped
# version isn't asked for again, and a failed migration takes nothing down (gustwork#421, gustwork#430).

RELEASE_FILES="docker-compose.yml compose.server.yml compose.local.yml gustwork"

hold_release() {
  OLD_IMAGES=$(release_images)
  drop_held_release
  mkdir "$DIR/.previous-release"
  for f in $RELEASE_FILES; do [ ! -f "$DIR/$f" ] || cp -p "$DIR/$f" "$DIR/.previous-release/$f"; done
  env_get GUSTWORK_VERSION >"$DIR/.previous-release/.version"
  env_get GUSTWORK_SOURCE >"$DIR/.previous-release/.source"
  undo_with put_back_release
}

put_back_release() {
  held="$DIR/.previous-release"
  back=1
  for f in $RELEASE_FILES; do
    rm -f "${DIR:?}/${f:?}.new"
    if [ -f "$held/$f" ]; then
      { cp -p "$held/$f" "$DIR/$f.new" && mv -f "$DIR/$f.new" "$DIR/$f"; } || back=0
    else
      rm -f "${DIR:?}/${f:?}"
    fi
  done
  put_back_setting GUSTWORK_VERSION "$(cat "$held/.version")" || back=0
  put_back_setting GUSTWORK_SOURCE "$(cat "$held/.source")" || back=0
  if [ "$back" = 0 ]; then
    warn "Not everything of the release this install had could be put back, for lack of disk space for example. The next \`gustwork install\` or \`gustwork upgrade\` tries again."
    return 0
  fi
  drop_held_release
  [ "$MOVING" = 0 ] || say "This install is back on the release it had." >&2
}
put_back_setting() { if [ -n "$2" ]; then env_set "$1" "$2"; else env_unset "$1"; fi; }

# `.source` is written last and goes first: while it is there, the copies are complete.
drop_held_release() {
  rm -f "${DIR:?}/.previous-release/.source"
  rm -rf "${DIR:?}/.previous-release"
}

# The new release is the one that is installed from here on.
keep_release() {
  no_undo
  drop_held_release
}

# A server that went down halfway through a move still runs the old release.
finish_interrupted_move() {
  [ -f "$DIR/.previous-release/.source" ] || return 0
  [ ! -f "$DIR/.previous-release/gustwork" ] || say "The last move to another release was cut off. Going on from the release that is running."
  put_back_release
}

# The release to install, in .env: the checkout of --build, VERSION, or the newest, which names itself.
name_release() {
  if [ -n "$SOURCE" ]; then
    env_set GUSTWORK_SOURCE "$SOURCE"
    env_unset GUSTWORK_VERSION
  elif [ -n "$VERSION" ]; then
    # Naming a release also switches an install made with --build back to published images.
    env_unset GUSTWORK_SOURCE
    env_set GUSTWORK_VERSION "$VERSION"
  elif [ "$COMMAND" = upgrade ] && ! local_build; then
    env_unset GUSTWORK_VERSION
  fi
}

# The new release's migrations, while the old web app and worker still serve. A release only adds to the
# schema (docs/upgrading.md), so they can. `docker compose up` would remove them first, and leave nothing
# running when a migration fails.
migrate_first() {
  [ -n "$(dc ps -q --status running postgres 2>/dev/null)" ] || return 0
  step "Applying the database migrations"
  if dc run --rm --no-deps -T migrate >"$DIR/.migrate.log" 2>&1 </dev/null; then
    rm -f "${DIR:?}/.migrate.log"
    return 0
  fi
  tail -n 40 "$DIR/.migrate.log" >&2
  rm -f "${DIR:?}/.migrate.log"
  die "A database migration of the new release failed (its log is above), so nothing was restarted and Gustwork keeps running as it was. The migration was rolled back.${BACKUP_FILE:+ The backup from before it is $BACKUP_FILE.}"
}

# The images of the release in the compose files, without Postgres and Caddy.
release_images() { dc config --images 2>/dev/null | grep -E '(^|/)gustwork-(web|worker|sandbox):' || true; }

# The version a list of release_images is of. Nothing for images built from a checkout.
version_of() { printf '%s\n' "$1" | sed -n 's|^.*/gustwork-web:\([0-9].*\)$|\1|p' | head -n 1; }

# older A B: whether release A came before release B. A release candidate comes before its release.
older() {
  printf '%s\n%s\n' "$1" "$2" | LC_ALL=C awk -F '[.-]' '{ k[NR] = sprintf("%09d%09d%09d%s%09d", $1, $2, $3, $4 == "" ? "~" : $4, $5) } END { exit !(k[1] < k[2]) }'
}

# Removes the images of releases before the previous one, about 3 GB each: that one stays for a rollback.
# Only versions of Gustwork's own three images go, and none that an environment names or a container uses.
remove_old_images() {
  new_images=$(release_images)
  if local_build; then
    # A rebuild takes the names from the images it replaces.
    $DOCKER image prune -f --filter label=gustwork.build=checkout >/dev/null 2>&1 || true
  fi
  if [ -z "$new_images" ] || [ "$new_images" = "$OLD_IMAGES" ]; then return 0; fi
  in_use=$(dc exec -T postgres psql -U gustwork -d gustwork -Atc 'select image from environments' 2>/dev/null </dev/null) || return 0
  removed=0
  newest=$(version_of "$new_images")
  [ -n "$newest" ] || newest=$(version_of "$OLD_IMAGES")
  for repository in $(printf '%s\n%s\n' "$new_images" "$OLD_IMAGES" | sed -n 's/:[^:/]*$//p' | sort -u); do
    for old in $($DOCKER image ls --format '{{.Repository}}:{{.Tag}}' "$repository" 2>/dev/null | grep -E ':[0-9]+\.[0-9]+\.[0-9]+(-[a-z]+\.[0-9]+)?$'); do
      if printf '%s\n%s\n%s\n' "$new_images" "$OLD_IMAGES" "$in_use" | grep -qxF "$old"; then continue; fi
      older "${old##*:}" "$newest" || continue
      if $DOCKER image rm "$old" >/dev/null 2>&1; then removed=$((removed + 1)); fi
    done
  done
  [ "$removed" = 0 ] || say "  Removed $removed images of older releases. Those of the previous release stay, for a rollback."
}

# True when a release is already installed here: its compose files and `gustwork` are in place.
have_release_files() {
  [ -f "$DIR/docker-compose.yml" ] && [ -f "$DIR/compose.server.yml" ] && [ -f "$DIR/gustwork" ]
}

install_files() { # "keep": leave the release files that are already here
  mkdir -p "$DIR/backups"
  chmod 700 "$DIR/backups"
  if [ "${1:-}" = keep ]; then
    say "  Keeping the release that is installed; \`gustwork upgrade\` moves to a newer one."
  else
    fetch docker-compose.yml "$DIR/docker-compose.yml"
    fetch deploy/compose.server.yml "$DIR/compose.server.yml"
    fetch deploy/install.sh "$DIR/gustwork"
  fi
  chmod +x "$DIR/gustwork"
  if local_build; then
    cat >"$DIR/compose.local.yml" <<'EOF'
# Written by `gustwork install --build`: run the images built from the checkout in GUSTWORK_SOURCE.
services:
  migrate: { image: "gustwork-worker:local" }
  sandbox-image: { image: "gustwork-sandbox:local" }
  web: { image: "gustwork-web:local" }
  worker:
    image: gustwork-worker:local
    environment:
      GUSTWORK_SANDBOX_IMAGE: ${GUSTWORK_SANDBOX_IMAGE:-gustwork-sandbox:local}
EOF
  else
    rm -f "$DIR/compose.local.yml"
  fi
}

# `gustwork` on the PATH. Not fatal: the script also works by its full path.
link_command() {
  bin="${GUSTWORK_BIN_DIR:-/usr/local/bin}"
  if [ -d "$bin" ]; then
    if [ -w "$bin" ]; then ln -sf "$DIR/gustwork" "$bin/gustwork"; elif [ -n "$SUDO" ]; then $SUDO ln -sf "$DIR/gustwork" "$bin/gustwork" 2>/dev/null || true; fi
  fi
  if [ "$(readlink "$bin/gustwork" 2>/dev/null)" = "$DIR/gustwork" ]; then GUSTWORK_CMD=gustwork; else GUSTWORK_CMD="$DIR/gustwork"; fi
}

# True when Docker on this server already has every image the compose files name.
images_present() {
  names=$(dc config --images 2>/dev/null) || return 1
  [ -n "$names" ] || return 1
  for image in $names; do
    $DOCKER image inspect "$image" >/dev/null 2>&1 || return 1
  done
}

get_images() { # "keep": the installed release stays, so images that are already here are enough
  if local_build; then
    src=$(env_get GUSTWORK_SOURCE)
    [ -f "$src/apps/web/Dockerfile" ] || die "GUSTWORK_SOURCE ($src) is not a Gustwork checkout. Run install with --build from one, or with --version to use a release."
    step "Building images from $src (several minutes the first time)"
    # Labelled, so that remove_old_images finds what a later build replaces.
    $DOCKER build -q --label gustwork.build=checkout -t gustwork-web:local -f "$src/apps/web/Dockerfile" "$src"
    $DOCKER build -q --label gustwork.build=checkout -t gustwork-worker:local -f "$src/apps/worker/Dockerfile" "$src"
    $DOCKER build -q --label gustwork.build=checkout -t gustwork-sandbox:local "$src/docker/sandbox"
    dc pull --quiet postgres caddy
  elif [ "${1:-}" = keep ] && images_present; then
    # Reconfiguring needs no registry and no bundle. The installed `gustwork` has no bundle next
    # to it, and on a server without internet access a pull from ghcr.io can only fail.
    say "  Every image of the installed release is already on this server; nothing to pull."
  elif [ -n "$BUNDLE" ] && [ -z "$(env_get GUSTWORK_REGISTRY)" ]; then
    step "Loading the images from $BUNDLE"
    images_load
  elif [ -n "$(env_get GUSTWORK_REGISTRY)" ]; then
    registry=$(env_get GUSTWORK_REGISTRY)
    step "Pulling Gustwork from $registry"
    dc pull --quiet ||
      die "Could not pull the images from $registry. Check that \`gustwork images push --registry $registry\` has run for this release and that this server is logged in to the registry (\`docker login\`).${UNCHANGED:+ $UNCHANGED}"
  else
    version=$(env_get GUSTWORK_VERSION)
    step "Pulling Gustwork${version:+ $version}"
    dc pull --quiet ||
      die "Could not pull the images. Check this server's internet access${version:+ and that release $version exists (https://github.com/$REPO/releases)}. On a server without internet access, run the \`gustwork\` of the unpacked offline bundle instead: it loads the images from the bundle (docs/air-gapped.md).${UNCHANGED:+ $UNCHANGED}"
  fi
}

start() {
  step "Starting Gustwork"
  caddy_was_running=$(dc ps -q --status running caddy 2>/dev/null || true)
  # Migrations run in the release's `migrate` service before web and worker start.
  dc up -d --wait --wait-timeout 300 --remove-orphans || start_failed
  # Caddy only reads its config on start; one that was already running picks up a changed domain or email here.
  if [ -n "$caddy_was_running" ]; then
    dc exec -T caddy caddy reload --config /etc/caddy/Caddyfile >/dev/null 2>&1 || dc restart caddy >/dev/null
  fi
}

# Says what did not come up, with the end of its own log, and how to go back.
start_failed() {
  dc ps -a >&2 || true
  for s in $(dc ps -a --format '{{.Service}}/{{.State}}/{{.Health}}/{{.ExitCode}}' 2>/dev/null | grep -v -e '/running/healthy/' -e '/running//' -e '/exited//0$' -e '/created/' | cut -d/ -f1); do
    printf '\nThe last log lines of %s:\n' "$s" >&2
    dc logs --no-log-prefix --tail 20 "$s" >&2 || true
  done
  previous=$(version_of "$OLD_IMAGES")
  [ "$previous" != "$(version_of "$(release_images)")" ] || previous=""
  die "Gustwork did not start. What failed is above; everything is in \`$GUSTWORK_CMD compose logs\`. \"Port is already allocated\" or \"address already in use\" means that another web server on this machine has port 80 or 443.${previous:+ To go back to the release you had: \`$GUSTWORK_CMD upgrade $previous\`.}"
}

# The worker drains on stop (GUSTWORK_WORKER_DRAIN_SECONDS, stop_grace_period in docker-compose.yml).
drain_minutes() {
  drain=$(env_get GUSTWORK_WORKER_DRAIN_SECONDS)
  case "$drain" in '' | *[!0-9]*) drain=600 ;; esac
  echo $((drain / 60))
}

# Waits until the address answers, which for a domain includes getting the certificate. It is asked of this
# server directly too: behind NAT, or with a name that only other machines resolve to it, a server can't
# open its own address while everybody else can (gustwork#420). ANSWERS: yes, here (only that way) or no.
wait_for_url() {
  ANSWERS=yes
  command -v curl >/dev/null 2>&1 || return 0
  step "Waiting for $URL"
  # This machine may not trust an internal certificate authority yet; here only the answer counts.
  insecure=""
  [ -z "$(env_get GUSTWORK_TLS)" ] || insecure="-k"
  i=0
  while [ $i -lt "${GUSTWORK_URL_ATTEMPTS:-60}" ]; do
    if [ "$DOMAIN" != localhost ] && curl -fsS $insecure --noproxy '*' --max-time 10 --resolve "$DOMAIN:443:127.0.0.1" -o /dev/null "$URL/api/health" 2>/dev/null; then ANSWERS=here; fi
    if curl -fsS $insecure --connect-timeout 5 --max-time 10 -o /dev/null "$URL/api/health" 2>/dev/null; then
      ANSWERS=yes
      return 0
    fi
    if [ "$ANSWERS" = here ]; then
      warn "Gustwork answers, but this server can't open $URL by its own name. That is normal behind NAT, or when $DOMAIN leads here only from other machines. Open it on your own computer; if that fails, check DNS for $DOMAIN, and that ports 80 and 443 reach this server."
      return 0
    fi
    i=$((i + 1))
    sleep "${GUSTWORK_URL_INTERVAL:-5}"
  done
  ANSWERS=no
  cat >&2 <<EOF

Error: Gustwork is running, but $URL does not answer yet.

  1. DNS: $DOMAIN must point at this server's public IP address.
  2. Firewall: ports 80 and 443 must be open to the internet (the certificate
     is issued over them).
  3. Certificate errors show in: $GUSTWORK_CMD compose logs caddy

Fix the cause, then run \`$GUSTWORK_CMD compose restart caddy\`: it asks for the certificate again at once.
EOF
}

# ── offline bundle (docs/air-gapped.md) ─────────────────────────────────────

# The unpacked offline bundle to work from: --bundle, or the directory this script is in when
# it is one (scripts/offline-bundle.sh puts images.txt and VERSION next to it).
find_bundle() {
  if [ -n "$BUNDLE" ]; then
    [ -f "$BUNDLE/images.txt" ] || die "$BUNDLE is not an unpacked Gustwork offline bundle (no images.txt in it)."
    BUNDLE=$(cd "$BUNDLE" && pwd -P)
    return 0
  fi
  here=$(script_dir)
  if [ -n "$here" ] && [ -f "$here/images.txt" ] && [ -f "$here/VERSION" ]; then BUNDLE="$here"; fi
}

images_load() {
  [ -f "$BUNDLE/images.tar" ] || die "images.tar is missing from $BUNDLE."
  $DOCKER load -i "$BUNDLE/images.tar" || die "Could not load $BUNDLE/images.tar. Check the bundle: (cd $BUNDLE && sha256sum -c SHA256SUMS)"
}

cmd_images() {
  find_bundle
  [ -n "$BUNDLE" ] || die "This needs an offline bundle. Run the \`gustwork\` inside an unpacked bundle, or pass --bundle <dir> (docs/air-gapped.md)."
  case "$IMAGES_COMMAND" in
  list)
    cat "$BUNDLE/images.txt"
    return
    ;;
  load | push) ;;
  *) die "Usage: gustwork images list | load | push --registry <host/path>" ;;
  esac
  find_docker || die "Docker is not answering. Start it, or run this with sudo."
  if [ "$IMAGES_COMMAND" = load ]; then
    images_load
    return
  fi
  REGISTRY="${REGISTRY%/}"
  [ -n "$REGISTRY" ] || die "push needs --registry <host/path>, for example --registry registry.internal/gustwork."
  step "Loading the images from $BUNDLE"
  images_load
  step "Pushing to $REGISTRY"
  while IFS= read -r image; do
    [ -n "$image" ] || continue
    # "ghcr.io/maxbenschop/gustwork-web:1.4.2" becomes "<registry>/gustwork-web:1.4.2".
    target="$REGISTRY/${image##*/}"
    say "  $image -> $target"
    $DOCKER tag "$image" "$target"
    $DOCKER push --quiet "$target" >/dev/null ||
      die "Could not push $target. Log in first (\`docker login ${REGISTRY%%/*}\`) and check that you may push to $REGISTRY."
  done <"$BUNDLE/images.txt"
  version=$(cat "$BUNDLE/VERSION")
  cat <<DONE

Every image of Gustwork $version is in $REGISTRY.

One server:   ./gustwork install --registry $REGISTRY
Compose:      in .env, next to docker-compose.yml:
                GUSTWORK_REGISTRY=$REGISTRY
                GUSTWORK_VERSION=$version
                GUSTWORK_POSTGRES_IMAGE=$REGISTRY/postgres:17
Kubernetes:   see "Kubernetes" in docs/air-gapped.md (README.md in the bundle) for the Helm values.
DONE
}

cmd_install() {
  resolve_dir
  find_bundle
  # A bundle is one release: a first install from it runs that release.
  if [ -n "$BUNDLE" ] && [ -z "$VERSION" ] && [ "$BUILD" != 1 ] && [ ! -f "$ENV_FILE" ]; then VERSION=$(cat "$BUNDLE/VERSION"); fi
  say "Installing Gustwork in $DIR"
  need_docker
  mkdir -p "$DIR" 2>/dev/null && [ -w "$DIR" ] || die "Can't write to $DIR. Run this with sudo, or set GUSTWORK_DIR to a directory you own."
  finish_interrupted_move
  SOURCE=""
  if [ "$BUILD" = 1 ]; then
    here=$(script_dir)
    if [ -n "$here" ]; then SOURCE=$(cd "$here/.." && pwd -P); fi
    [ -n "$SOURCE" ] && [ -f "$SOURCE/apps/web/Dockerfile" ] || die "--build needs a checkout: run deploy/install.sh from the Gustwork repository."
  fi
  ADDRESS_CHANGED=0 ADDRESS_SAVED=0 OWNER_CHANGED=0
  # Running install again reconfigures; it never moves to another release by itself. Without
  # --version or --build the files of the installed release stay, so nothing is downloaded from
  # "latest" and no migration runs without the backup `gustwork upgrade` takes first.
  KEEP=""
  if have_release_files; then
    if [ "$BUILD" != 1 ] && [ -z "$VERSION" ] && ! local_build; then
      KEEP=keep
    else
      # Naming a release here is an upgrade (or a rollback), and so is a checkout with newer code: same backup first.
      MOVING=1
      backup_database
    fi
  fi
  check_host
  ask_settings
  # The installed release stays and its images keep their names, so they are fetched (when any is
  # missing) before a setting is written: a server that can't get them is left as it was, not
  # with an .env and a Caddyfile for a setup that never started.
  EARLY_IMAGES=0
  if [ -n "$KEEP" ] && [ -z "$REGISTRY" ] && [ -f "$ENV_FILE" ]; then
    EARLY_IMAGES=1
    UNCHANGED="Nothing was changed."
    get_images keep
    UNCHANGED=""
  fi
  [ -n "$KEEP" ] || hold_release
  write_env
  case "$BACKUP_SCHEDULE" in off) env_set GUSTWORK_BACKUP_SCHEDULE off ;; on) env_unset GUSTWORK_BACKUP_SCHEDULE ;; esac
  name_release
  install_files $KEEP
  # A first install has no release to go back to: it goes on from what it has downloaded.
  [ "$MOVING" = 1 ] || keep_release
  link_command
  write_caddyfile
  [ "$EARLY_IMAGES" = 1 ] || get_images $KEEP
  if [ "$MOVING" = 1 ]; then
    migrate_first
    keep_release
  fi
  start
  save_address
  # Before the address is waited for: whatever is wrong with that, this server has its backups.
  step "Backups"
  schedule_backups
  if [ -z "$(newest_backup)" ]; then
    if dump_database; then say "  First backup: $BACKUP_FILE"; else warn "The first database backup failed or is incomplete. Check Postgres with \`$GUSTWORK_CMD compose logs postgres\`, then run \`$GUSTWORK_CMD backup\`."; fi
  fi
  wait_for_url
  if [ "$ANSWERS" = no ]; then
    say ""
  else
    [ "$MOVING" = 0 ] || remove_old_images
    printf '\nGustwork is running at %s\n\n' "$URL"
  fi
  # Gustwork set itself up with the owner from GUSTWORK_OWNER_EMAIL on first start; this is their way in.
  if link=$(in_worker auth link "$EMAIL" 2>"$DIR/.auth-link.err"); then
    say "$link"
  else
    warn "Could not make a sign-in link for $EMAIL:"
    sed 's/^/  /' "$DIR/.auth-link.err" >&2
    say "Sign in at $URL/sign-in. For a one-time link without email set up: $GUSTWORK_CMD auth link <email>"
  fi
  rm -f "${DIR:?}/.auth-link.err"
  if [ "$OWNER_CHANGED" = 1 ]; then
    say ""
    say "The email in .env changed from $previous_email to $EMAIL. That changes where certificate"
    say "notices go, not who owns Gustwork: GUSTWORK_OWNER_EMAIL only names the owner before first-run"
    say "setup. After that, the owner hands over ownership in the app under Admin → People."
  fi
  if [ "$ADDRESS_SAVED" = 1 ]; then
    say ""
    say "The address changed. Links, emails and single sign-on use $URL from now on."
    say "Also change it in your GitHub App (webhook and callback URL) and at your identity provider."
    say "Passkeys belong to the old address: people sign in another way and add a new one."
  elif [ "$ADDRESS_CHANGED" = 1 ]; then
    say ""
    say "The address changed. Also save it in the app under Admin → Security, so sign-in and"
    say "notification links use $URL, and update the webhook URL of your GitHub App."
  fi
  step "Checking the install (\`$GUSTWORK_CMD doctor\` runs this again)"
  cmd_doctor || true
  cat <<EOF

Next: sign in, then Admin → Setup walks you through connecting GitHub and adding a model.

Keep two things somewhere else than on this server, to get back from losing it:
  1. $ENV_FILE, in a password manager for example. It holds GUSTWORK_SECRET_KEY: without it
     the saved model API keys and the GitHub App's key can't be read, and no backup contains it.
  2. The database backups: $GUSTWORK_CMD backup --to <directory | s3://bucket/prefix | rclone-remote:path>
How to restore on a new server: docs/install/day-2.md, "Losing the server".
EOF
  [ "$ANSWERS" != no ] || exit 1
}

# ── doctor ──────────────────────────────────────────────────────────────────

cmd_doctor() {
  resolve_dir
  need_install
  find_docker || die "Docker is not answering, so nothing of Gustwork is running. Start it with \`sudo systemctl start docker\`."
  if [ -z "$(dc ps -q --status running worker 2>/dev/null)" ]; then
    warn "The worker is not running. Its last log lines:"
    dc logs --tail 20 worker >&2 2>/dev/null || true
    say ""
  fi
  backups_ok=0
  check_backups || backups_ok=1
  in_worker doctor && return $backups_ok
}

# The newest database backup in backups/: ours (gustwork-*.sql.gz) or one a script of your own put there.
newest_backup() {
  ls -1t "$DIR"/backups/*.sql.gz 2>/dev/null | head -n 1
}

file_mtime() {
  date -r "$1" +%s 2>/dev/null || stat -c %Y "$1" 2>/dev/null || stat -f %m "$1"
}

# One line in the doctor's format: ok up to 36 hours old, a warning above, a failure when there is none.
check_backups() {
  newest=$(newest_backup)
  if [ -z "$newest" ]; then
    say "FAIL  Backups   No database backup in $DIR/backups."
    say "                Fix: run \`$GUSTWORK_CMD backup\`, and \`$GUSTWORK_CMD install\` to schedule it nightly."
    say ""
    return 1
  fi
  hours=$((($(date +%s) - $(file_mtime "$newest")) / 3600))
  if [ "$hours" -lt 48 ]; then age="$hours hours"; else age="$((hours / 24)) days"; fi
  schedule=$(backup_schedule)
  if [ "$hours" -gt 36 ]; then
    say "WARN  Backups   The newest database backup is $age old: $newest"
    case "$schedule" in
    systemd) say "                Fix: check the nightly run with \`systemctl status $BACKUP_UNIT.service\`, then run \`$GUSTWORK_CMD backup\`." ;;
    cron) say "                Fix: check the nightly run in $DIR/backups/backup.log, then run \`$GUSTWORK_CMD backup\`." ;;
    off) say "                Nightly backups are off (GUSTWORK_BACKUP_SCHEDULE=off). Fix: run \`$GUSTWORK_CMD backup\`, or \`$GUSTWORK_CMD install --backup-schedule\`." ;;
    *) say "                Nothing runs it nightly. Fix: run \`$GUSTWORK_CMD install\` to schedule it, then \`$GUSTWORK_CMD backup\`." ;;
    esac
  else
    say "ok    Backups   The newest database backup is $age old: $newest"
    if [ "$schedule" = none ]; then
      say "                Nothing runs it nightly: \`$GUSTWORK_CMD install\` schedules it."
    fi
  fi
  check_offsite
  say ""
}

# Where the nightly backup is scheduled now: systemd, cron, off (by choice) or none.
backup_schedule() {
  if [ "$(env_get GUSTWORK_BACKUP_SCHEDULE)" = off ]; then
    echo off
  elif [ -f "${SYSTEMD_DIR:?}/$BACKUP_UNIT.timer" ]; then
    echo systemd
  elif command -v crontab >/dev/null 2>&1 && crontab -l 2>/dev/null | grep -qF "$CRON_TAG"; then
    echo cron
  else
    echo none
  fi
}

# With GUSTWORK_BACKUP_TO set: a warning when no copy reached it in the last 36 hours. The newest local
# backup can be fresh while every copy fails, so this is checked on its own.
check_offsite() {
  target=$(env_get GUSTWORK_BACKUP_TO)
  [ -n "$target" ] || return 0
  marker="$DIR/backups/$OFFSITE_MARKER"
  if [ -f "$marker" ]; then
    hours=$((($(date +%s) - $(file_mtime "$marker")) / 3600))
    [ "$hours" -gt 36 ] || return 0
    if [ "$hours" -lt 48 ]; then age="$hours hours"; else age="$((hours / 24)) days"; fi
    say "WARN  Off-site  The last copy to $target was $age ago."
  else
    say "WARN  Off-site  No backup has been copied to $target yet."
  fi
  say "                Fix: run \`$GUSTWORK_CMD backup\` to see why the copy fails (the aws CLI or rclone missing from the nightly run's PATH, or their config)."
}

# ── upgrade ─────────────────────────────────────────────────────────────────

# Before an upgrade (or `install --version`): a running database is dumped first, or nothing changes.
backup_database() {
  [ -n "$(dc ps -q --status running postgres 2>/dev/null)" ] || return 0
  step "Backing up the database to $DIR/backups/"
  dump_database ||
    die "The database backup failed or is incomplete, so nothing was changed. Check Postgres with \`$GUSTWORK_CMD compose logs postgres\` and the free disk space, then run this again."
}

cmd_upgrade() {
  resolve_dir
  need_install
  find_docker || die "Docker is not answering. Start it with \`sudo systemctl start docker\`."
  finish_interrupted_move
  find_bundle
  # Run from a newer bundle, upgrade means: to that bundle's release.
  if [ -n "$BUNDLE" ] && [ -z "$VERSION" ]; then VERSION=$(cat "$BUNDLE/VERSION"); fi
  GUSTWORK_CMD="$DIR/gustwork"
  URL=$(env_get GUSTWORK_URL)
  DOMAIN=$(env_get GUSTWORK_DOMAIN)
  if local_build && [ -z "$VERSION" ]; then
    say "Upgrading Gustwork in $DIR from the checkout in $(env_get GUSTWORK_SOURCE)"
  else
    say "Upgrading Gustwork in $DIR to ${VERSION:-the newest release}"
  fi
  # Before anything changes: the dump is what a rollback restores (docs/install.md).
  MOVING=1
  backup_database
  hold_release
  name_release
  install_files
  get_images
  migrate_first
  keep_release
  if [ -n "$(dc ps -q --status running worker 2>/dev/null)" ]; then
    say "  Running agents get up to $(drain_minutes) minutes to finish before the worker restarts; the rest continue afterwards where they left off."
  fi
  start
  # Installs from before nightly backups existed get them here; for the others this rewrites the same schedule.
  step "Backups"
  schedule_backups
  wait_for_url
  if [ "$ANSWERS" != no ]; then
    say ""
    say "Gustwork is upgraded and running at $URL."
    remove_old_images
  fi
  step "Checking the install"
  # The upgrade itself worked; what doctor finds is for the reader, not this command's result.
  cmd_doctor || true
  [ "$ANSWERS" != no ] || exit 1
}

# ── backup ──────────────────────────────────────────────────────────────────

BACKUP_UNIT=gustwork-backup
BACKUP_KEEP_DAYS=14
# Touched after each copy off the server that worked; doctor reports its age.
OFFSITE_MARKER=.offsite-ok

# A complete, compressed dump in backups/ (named in BACKUP_FILE), readable by its owner only.
# Returns 1, leaving no file behind, when pg_dump fails or the dump is cut off.
dump_database() {
  mkdir -p "$DIR/backups"
  chmod 700 "$DIR/backups" 2>/dev/null || true
  BACKUP_FILE="$DIR/backups/gustwork-$(date +%Y%m%d-%H%M%S).sql.gz"
  # Written under another name and renamed once complete: a dump that fails never replaces or
  # passes for a backup, not even one taken in the same second.
  file="$BACKUP_FILE.partial"
  # The pipeline's status is gzip's, so pg_dump's own goes to a file. A dump can also be cut off halfway
  # without an error (out of memory, a dropped exec).
  rm -f "$file.status"
  (umask 077 && { dc exec -T postgres pg_dump -U gustwork gustwork || echo $? >"$file.status"; } | gzip >"$file") || echo gzip >"$file.status"
  if [ -f "$file.status" ] || ! complete_dump "$file"; then
    rm -f "$file" "$file.status"
    return 1
  fi
  mv -f "$file" "$BACKUP_FILE"
  prune_backups "$DIR/backups"
}

# True for a dump in full, by the line it ends with.
complete_dump() { gzip -dc "$1" 2>/dev/null | tail -n 5 | grep -q 'PostgreSQL database dump complete'; }

# Two weeks of backups are kept, and never fewer than the ten newest.
prune_backups() {
  # What an interrupted dump (a reboot, an OOM kill) left behind: no run takes a day.
  find "$1" -maxdepth 1 -name 'gustwork-*.sql.gz.partial*' -mtime +0 -exec rm -f {} + 2>/dev/null || true
  ls -1t "$1"/gustwork-*.sql.gz 2>/dev/null | tail -n +11 | while read -r old; do
    if [ -n "$(find "$old" -mtime +$BACKUP_KEEP_DAYS 2>/dev/null)" ]; then rm -f "$old"; fi
  done
}

# Stops before the dump when an off-site target can't work: unknown form, or its tool is missing.
check_target() {
  case "$1" in
  /*) ;;
  s3://?*) command -v aws >/dev/null 2>&1 || die "Copying to $1 needs the aws CLI (https://aws.amazon.com/cli/), configured for root with \`sudo aws configure\`. Or use an rclone remote." ;;
  [A-Za-z0-9_]*:*) command -v rclone >/dev/null 2>&1 || die "Copying to $1 needs rclone: install it (\`sudo apt install rclone\`) and create the remote with \`sudo rclone config\`." ;;
  *) die "--to needs a directory (/mnt/backups/gustwork), an S3 URL (s3://bucket/prefix), an rclone remote (remote:path), or \"off\"." ;;
  esac
}

copy_offsite() { # file target
  case "$2" in
  /*)
    mkdir -p "$2" && (umask 077 && cp "$1" "$2/") || return 1
    prune_backups "$2"
    ;;
  s3://*)
    endpoint=$(env_get GUSTWORK_BACKUP_S3_ENDPOINT)
    aws s3 cp --only-show-errors ${endpoint:+--endpoint-url "$endpoint"} "$1" "${2%/}/${1##*/}"
    ;;
  *) rclone copy "$1" "$2" ;;
  esac
}

cmd_backup() {
  resolve_dir
  need_install
  find_docker || die "Docker is not answering. Start it with \`sudo systemctl start docker\`."
  GUSTWORK_CMD="$DIR/gustwork"
  [ -n "$(dc ps -q --status running postgres 2>/dev/null)" ] ||
    die "The database is not running, so there is nothing to back up. Start Gustwork with \`$GUSTWORK_CMD compose up -d\`, then run this again."
  case "$BACKUP_TO" in
  "") target=$(env_get GUSTWORK_BACKUP_TO) ;;
  off | none) target="" ;;
  *) target="$BACKUP_TO" ;;
  esac
  # A target named now is refused before the dump. A saved one that stopped working (its tool gone,
  # or missing from the nightly run's PATH) still gets tonight's local backup, then the run fails.
  [ -z "$BACKUP_TO" ] || [ -z "$target" ] || check_target "$target"
  dump_database ||
    die "The database backup failed or is incomplete; nothing was kept. Check Postgres with \`$GUSTWORK_CMD compose logs postgres\` and the free disk space."
  say "Backed up the database to $BACKUP_FILE"
  if [ -n "$target" ]; then
    (check_target "$target") || die "The backup is in $BACKUP_FILE, but it was not copied to $target."
    copy_offsite "$BACKUP_FILE" "$target" ||
      die "The backup is in $BACKUP_FILE, but copying it to $target failed (see above).${BACKUP_TO:+ $target was not saved in .env.}"
    touch "$DIR/backups/$OFFSITE_MARKER"
    say "Copied it to $target"
    [ -z "$BACKUP_TO" ] || say "It can't be used without $ENV_FILE, which is not in it: keep a copy of that file off this server too."
  fi
  # Saved once it has worked, so a mistyped target doesn't break every nightly run.
  case "$BACKUP_TO" in
  "") ;;
  off | none) env_unset GUSTWORK_BACKUP_TO && say "Backups are no longer copied off this server." ;;
  *) env_set GUSTWORK_BACKUP_TO "$BACKUP_TO" && say "Every backup from now on is copied to $BACKUP_TO (GUSTWORK_BACKUP_TO in .env)." ;;
  esac
}

# ── restore ─────────────────────────────────────────────────────────────────

# SQL as the database's owner; psql stops at the first error, and says nothing about what isn't there to drop.
sql() { dc exec -T -e PGOPTIONS=--client-min-messages=warning postgres psql -U gustwork -q -v ON_ERROR_STOP=1 "$@"; }

# Puts a backup in place of the database. It is loaded next to the one in use, while Gustwork runs: a backup
# that can't be loaded changes nothing.
cmd_restore() {
  resolve_dir
  need_install
  find_docker || die "Docker is not answering. Start it with \`sudo systemctl start docker\`."
  GUSTWORK_CMD="$DIR/gustwork"
  newest=$(newest_backup)
  [ -n "$RESTORE_FILE" ] || die "Name the backup to restore: \`$GUSTWORK_CMD restore <file>\`.${newest:+ The newest one here is $newest.}"
  [ -r "$RESTORE_FILE" ] || die "Can't read $RESTORE_FILE."
  complete_dump "$RESTORE_FILE" || die "$RESTORE_FILE is not a complete backup made by \`gustwork backup\` (a .sql.gz file)."
  confirm "Replace everything in the database of $DIR with $RESTORE_FILE? The database as it is now is backed up first." ||
    die "Nothing was changed. Pass --yes to restore without being asked."
  if [ -z "$(dc ps -q --status running postgres 2>/dev/null)" ]; then dc up -d --wait postgres || start_failed; fi

  step "Loading $RESTORE_FILE (a large one takes several minutes)"
  STOPPED=0
  undo_with undo_restore
  # The backup grants rights to gustwork_app, a role of the whole server, so it is in no backup. The migrations
  # make it: it is only missing when none ran here yet.
  # What agents did after the backup isn't in it, so a run it calls running can't go on (docs/backup-and-restore.md).
  sql -d postgres -c 'drop database if exists gustwork_restore with (force)' -c 'create database gustwork_restore' \
    -c "do \$\$ begin create role gustwork_app nologin nobypassrls; exception when duplicate_object then null; end \$\$" </dev/null &&
    { gzip -dc "$RESTORE_FILE" | sql -1 -d gustwork_restore >/dev/null; } &&
    sql -d gustwork_restore -c "update runs set status = 'failed', error = 'Interrupted: Gustwork was restored from a backup while this run was in progress. Start it again.', finished_at = now() where status = 'running'" </dev/null ||
    die "$RESTORE_FILE could not be loaded (see above). Nothing was changed, and Gustwork keeps running with the database it had."

  step "Stopping the web app and worker"
  if [ -n "$(dc ps -q --status running worker 2>/dev/null)" ]; then say "  Running agents get up to $(drain_minutes) minutes to finish. Cancel them in Gustwork to go on at once."; fi
  STOPPED=1
  dc stop web worker
  backup_database
  # Both renames are one transaction: whatever happens, there is a database called gustwork.
  sql -d postgres -c 'drop database if exists gustwork_before with (force)' \
    -c "select pg_terminate_backend(pid) from pg_stat_activity where datname in ('gustwork', 'gustwork_restore')" \
    -c 'alter database gustwork rename to gustwork_before; alter database gustwork_restore rename to gustwork' </dev/null >/dev/null ||
    die "The restored database could not be put in place (see above). Nothing was changed, and Gustwork goes on with the database it had."
  no_undo
  sql -d postgres -c 'drop database if exists gustwork_before with (force)' </dev/null || true
  start
  say ""
  say "Restored $RESTORE_FILE. The database from before is in $BACKUP_FILE."
  # The backup holds the address of the install it was made on.
  in_worker url </dev/null || true
  step "Checking the install"
  cmd_doctor || true
}

undo_restore() {
  sql -d postgres -c 'drop database if exists gustwork_restore with (force)' </dev/null >/dev/null 2>&1 || true
  [ "$STOPPED" = 0 ] || dc start web worker >/dev/null 2>&1 || true
}

# ── schedule ────────────────────────────────────────────────────────────────

# Where the nightly run is scheduled: a systemd timer when root on a systemd server, otherwise the
# crontab of whoever installs. GUSTWORK_SCHEDULER (systemd, cron or none) overrides the guess.
scheduler() {
  case "${GUSTWORK_SCHEDULER:-}" in systemd | cron | none) echo "$GUSTWORK_SCHEDULER" && return ;; esac
  if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ] && [ "$(id -u)" = 0 ]; then
    echo systemd
  elif command -v crontab >/dev/null 2>&1; then
    echo cron
  else
    echo none
  fi
}

SYSTEMD_DIR="${GUSTWORK_SYSTEMD_DIR:-/etc/systemd/system}"
CRON_TAG="# $BACKUP_UNIT"

# Installs the nightly `gustwork backup`, or removes it when .env has GUSTWORK_BACKUP_SCHEDULE=off.
schedule_backups() {
  if [ "$(env_get GUSTWORK_BACKUP_SCHEDULE)" = off ]; then
    unschedule_backups
    say "  Nightly backups are off (GUSTWORK_BACKUP_SCHEDULE=off in .env; \`$GUSTWORK_CMD install --backup-schedule\` turns them on)."
    return 0
  fi
  case "$(scheduler)" in
  systemd)
    tee "${SYSTEMD_DIR:?}/$BACKUP_UNIT.service" >/dev/null <<EOF
# Written by \`gustwork install\`. Runs \`gustwork backup\`; $BACKUP_UNIT.timer starts it nightly.
[Unit]
Description=Gustwork database backup
Wants=docker.service
After=docker.service

[Service]
Type=oneshot
Environment=GUSTWORK_DIR=$DIR
# systemd sets no HOME without User=; the aws CLI and rclone read their config from it.
Environment=HOME=${HOME:-/root}
ExecStart=$DIR/gustwork backup
EOF
    tee "${SYSTEMD_DIR:?}/$BACKUP_UNIT.timer" >/dev/null <<EOF
# Written by \`gustwork install\`. \`gustwork install --no-backup-schedule\` removes it.
[Unit]
Description=Nightly Gustwork database backup

[Timer]
OnCalendar=*-*-* 03:15:00
RandomizedDelaySec=15min
Persistent=true

[Install]
WantedBy=timers.target
EOF
    if ! { systemctl daemon-reload && systemctl enable --now "$BACKUP_UNIT.timer" >/dev/null 2>&1; }; then
      warn "Could not start $BACKUP_UNIT.timer, so backups don't run nightly yet. Check it with \`sudo systemctl status $BACKUP_UNIT.timer\`."
      return 0
    fi
    say "  Nightly at 03:15 by the systemd timer $BACKUP_UNIT.timer (\`systemctl list-timers $BACKUP_UNIT.timer\`)."
    ;;
  cron)
    line="15 3 * * * PATH='$(cron_path)' GUSTWORK_DIR='$DIR' '$DIR/gustwork' backup >>'$DIR/backups/backup.log' 2>&1 $CRON_TAG"
    # Read in full before writing: the rest of the crontab stays as it was.
    others=$(crontab -l 2>/dev/null | grep -vF "$CRON_TAG" || true)
    if ! printf '%s%s\n' "${others:+$others
}" "$line" | crontab -; then
      warn "Could not add the nightly backup to the crontab. Add this line with \`crontab -e\`:"
      say "  $line" >&2
      return 0
    fi
    say "  Nightly at 03:15 from cron (\`crontab -l\`), logging to $DIR/backups/backup.log."
    ;;
  none)
    warn "Neither systemd nor cron is available, so nothing runs the backup nightly. Run \`$GUSTWORK_CMD backup\` from your own scheduler."
    return 0
    ;;
  esac
  say "  Two weeks of backups are kept in $DIR/backups."
  target=$(env_get GUSTWORK_BACKUP_TO)
  if [ -n "$target" ]; then
    say "  Each is also copied to $target."
  else
    say "  They stay on this server until you add a copy elsewhere: \`$GUSTWORK_CMD backup --to <target>\`."
  fi
}

# Cron runs jobs with PATH=/usr/bin:/bin, which misses the aws CLI and rclone in /usr/local/bin or
# ~/.local/bin. The nightly run gets the PATH of whoever installs, which found them by hand.
cron_path() {
  case "$PATH" in
  *"'"* | *%*) echo /usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin ;;
  *) echo "$PATH" ;;
  esac
}

unschedule_backups() {
  if [ -f "${SYSTEMD_DIR:?}/$BACKUP_UNIT.timer" ]; then
    systemctl disable --now "$BACKUP_UNIT.timer" >/dev/null 2>&1 || true
    rm -f "${SYSTEMD_DIR:?}/${BACKUP_UNIT:?}.timer" "${SYSTEMD_DIR:?}/${BACKUP_UNIT:?}.service"
    systemctl daemon-reload >/dev/null 2>&1 || true
  fi
  if command -v crontab >/dev/null 2>&1 && crontab -l 2>/dev/null | grep -qF "$CRON_TAG"; then
    others=$(crontab -l 2>/dev/null | grep -vF "$CRON_TAG" || true)
    printf '%s\n' "$others" | crontab -
  fi
}

# ── main ────────────────────────────────────────────────────────────────────

main() {
  COMMAND="${1:-install}"
  [ $# -gt 0 ] && shift
  DIR="" DOMAIN="${GUSTWORK_DOMAIN:-}" EMAIL="${GUSTWORK_OWNER_EMAIL:-}" VERSION=""
  BUILD=0 FORCE=0 ASSUME_YES=0 GUSTWORK_CMD=gustwork
  BUNDLE="" REGISTRY="" TLS="" TLS_CERT="" TLS_KEY="" IMAGES_COMMAND="" UNCHANGED=""
  BACKUP_TO="" BACKUP_SCHEDULE="" BACKUP_FILE="" RESTORE_FILE="" OLD_IMAGES="" MOVING=0 ANSWERS=yes SOURCE=""

  case "$COMMAND" in
  install | doctor | upgrade | backup | restore | help | -h | --help) ;;
  images)
    IMAGES_COMMAND="${1:-}"
    [ $# -gt 0 ] && shift
    ;;
  compose)
    resolve_dir
    need_install
    find_docker || die "Docker is not answering."
    dc "$@"
    return
    ;;
  -*) die "Unknown option $COMMAND. See \`gustwork help\`." ;;
  *)
    # Anything else is a server command in the worker: `gustwork auth link <email>`, `gustwork migrate status`.
    resolve_dir
    need_install
    find_docker || die "Docker is not answering."
    in_worker "$COMMAND" "$@"
    return
    ;;
  esac

  while [ $# -gt 0 ]; do
    case "$1" in
    --domain) DOMAIN="${2:?--domain needs a value}" && shift ;;
    --email) EMAIL="${2:?--email needs a value}" && shift ;;
    --version) VERSION="${2:?--version needs a value}" && shift ;;
    --dir) DIR="${2:?--dir needs a value}" && shift ;;
    --build) BUILD=1 ;;
    --bundle) BUNDLE="${2:?--bundle needs a directory}" && shift ;;
    --registry) REGISTRY="${2:?--registry needs a value}" && shift ;;
    --tls) TLS="${2:?--tls needs a value}" && shift ;;
    --tls-cert) TLS_CERT="${2:?--tls-cert needs a file}" && TLS=files && shift ;;
    --tls-key) TLS_KEY="${2:?--tls-key needs a file}" && TLS=files && shift ;;
    --force) FORCE=1 ;;
    --to) BACKUP_TO="${2:?--to needs a target}" && shift ;;
    --no-backup-schedule) BACKUP_SCHEDULE=off ;;
    --backup-schedule) BACKUP_SCHEDULE=on ;;
    --yes | -y) ASSUME_YES=1 ;;
    -h | --help) COMMAND=help ;;
    -*) die "Unknown option $1. See \`gustwork help\`." ;;
    *)
      case "$COMMAND" in
      upgrade) VERSION="$1" ;;
      restore) RESTORE_FILE="$1" ;;
      *) die "Unexpected argument \"$1\". See \`gustwork help\`." ;;
      esac
      ;;
    esac
    shift
  done
  VERSION="${VERSION#v}"
  if [ "$VERSION" = latest ]; then VERSION=""; fi
  if [ "$BUILD" = 1 ] && [ -n "$VERSION" ]; then die "--build runs this checkout; it can't be combined with --version."; fi

  # Under `curl | sh` the script is on stdin; questions are asked on the terminal instead (read_answer).
  INTERACTIVE=0 ASK_TTY=0
  if [ -t 0 ]; then
    INTERACTIVE=1
  elif [ "$ASSUME_YES" != 1 ] && (: </dev/tty) 2>/dev/null; then
    INTERACTIVE=1 ASK_TTY=1
  fi

  case "$COMMAND" in
  install) cmd_install ;;
  doctor) cmd_doctor ;;
  upgrade) cmd_upgrade ;;
  backup) cmd_backup ;;
  restore) cmd_restore ;;
  images) cmd_images ;;
  *) usage ;;
  esac
}

# Everything runs from here, so a download cut off halfway does nothing. One compound command
# that ends in `exit`: under `curl | sh` the shell reads nothing more from stdin after it.
{
  main "$@"
  exit $?
}
