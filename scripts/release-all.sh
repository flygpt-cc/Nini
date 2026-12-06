#!/usr/bin/env bash
# release-all.sh — cut a full Nini release with one command.
#
#   ./scripts/release-all.sh 0.5.0
#   ./scripts/release-all.sh 0.5.0 --dry-run
#   ./scripts/release-all.sh 0.5.0 --skip-tests --skip-push --yes
#
# Flags
#   --dry-run       print every command and run only read-only preflight checks
#                   (git status, remote tag, PyPI version, ssh); write nothing
#   --skip-tests    do not run `python3 -m pytest -q`
#   --skip-push     commit + tag locally, but do not `git push`
#   --skip-publish  do not build or upload to PyPI
#   --skip-install  do not install the CLI or restart the local daemon
#   --yes, -y       skip the interactive "release for real?" confirmation
#
# Environment
#   NINI_DEPLOY_HOST   ssh target for the static site (default root@120.27.195.16)
#   NINI_DEPLOY_ROOT   document root on that host (default /opt/nini/web)
#   NINI_SERVICE_PORT  local daemon port (default 4096)
#   NINI_STATIC_BASE   public static origin (default https://nini.flygpt.cc)
#   NINI_TEST_CMD      test command (default: python3 -m pytest -q)
#
# What it does (all steps fail fast, `[n/7]` is printed before each one):
#   1. bump-version X.Y.Z + `uv sync` (refresh .venv package metadata)
#   2. tests
#   3. `chore(release): X.Y.Z` commit + annotated tag + push origin main/tag
#   4. release-cli build + rsync to the static site + release-cli --verify
#   5. publish-pypi --build-only, create genuinely new PyPI projects from the
#      same staged dists, then publish-pypi --upload
#   6. install-cli + graceful daemon restart on NINI_SERVICE_PORT
#   7. /api/info version check + clean-venv `pip install nini==X.Y.Z`
#
# What it deliberately does NOT do: write CHANGELOG.md, yank old releases, or
# sign anything. Exit codes: 0 ok, 1 failure/precondition, 2 usage.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# The release steps must run on the repo venv (3.12). The system `python3` on
# macOS is 3.9, which cannot import the workspace (no tomllib / no fastapi).
VENV_PY="$ROOT/.venv/bin/python"
if [[ -x "$VENV_PY" ]]; then
  PY="$VENV_PY"
else
  PY="$(command -v python3 || true)"
fi
cd "$ROOT"

VERSION=""
DRY_RUN=0
SKIP_TESTS=0
SKIP_PUSH=0
SKIP_PUBLISH=0
SKIP_INSTALL=0
ASSUME_YES=0
DEPLOY_HOST="${NINI_DEPLOY_HOST:-root@120.27.195.16}"
DEPLOY_ROOT="${NINI_DEPLOY_ROOT:-/opt/nini/web}"
SERVICE_PORT="${NINI_SERVICE_PORT:-4096}"
STATIC_BASE="${NINI_STATIC_BASE:-https://nini.flygpt.cc}"
TEST_CMD="${NINI_TEST_CMD:-$PY -m pytest -q}"
REPO_SLUG="${NINI_REPO_SLUG:-xusai2014/Nini}"

TOTAL_STEPS=7
STEP_NO=0
STEP_NAME=""
COMPLETED=()

# Same order as publish-pypi.sh: dependency order, `nini` last.
PYPI_PACKAGES=(
  nini-protocol nini-core nini-client nini-adapter nini-service
  nini-relay nini-acp-bridge nini-cli nini-computer-use nini
)

usage() {
  sed -n '2,/^set -euo pipefail/p' "${BASH_SOURCE[0]}" | sed '$d' | sed 's/^# \{0,1\}//'
}
die() {
  printf '\nrelease-all: %s\n' "$*" >&2
  if [[ "${STEP_NO:-0}" -gt 0 ]]; then
    printf 'failed in step [%s/%s] %s\n' "$STEP_NO" "$TOTAL_STEPS" "$STEP_NAME" >&2
    print_completed >&2
    print_rollback >&2
  else
    printf 'preflight failed; nothing was changed.\n' >&2
  fi
  trap - ERR 2>/dev/null || true
  exit 1
}
usage_die() { printf 'release-all: %s (see --help)\n' "$*" >&2; exit 2; }
warn() { printf '  warn: %s\n' "$*" >&2; }
ok() { printf '  ok: %s\n' "$*"; }
cmd() { printf '  $ %s\n' "$*"; }

# ---------------------------------------------------------------------------
# failure / rollback reporting
# ---------------------------------------------------------------------------
print_completed() {
  if [[ ${#COMPLETED[@]} -eq 0 ]]; then
    printf '  completed: (none)\n'
    return
  fi
  printf '  completed:\n'
  local item
  for item in "${COMPLETED[@]}"; do printf '    - %s\n' "$item"; done
}

print_rollback() {
  cat <<EOF
rollback hints:
  - before the commit:      git restore .            # discard the version bump
  - after commit, no push:  git reset --hard HEAD~1; git tag -d v$VERSION
  - after push:             do not rewrite main; fix forward with the next patch
  - static site half-uploaded: re-run ./scripts/release-cli.sh --version <previous>
                              and re-rsync its latest.json + install.sh
  - PyPI: a version cannot be overwritten; bump the version or yank on pypi.org
  - daemon: reinstall the previous CLI and restart it on port $SERVICE_PORT
EOF
}

on_error() {
  local code="$1"
  printf '\nrelease-all: FAILED in step [%s/%s] %s (exit %s)\n' \
    "$STEP_NO" "$TOTAL_STEPS" "$STEP_NAME" "$code" >&2
  print_completed >&2
  print_rollback >&2
  exit "$code"
}

listener_pids() {
  lsof -ti "tcp:$SERVICE_PORT" -sTCP:LISTEN 2>/dev/null || true
}

pypi_token() {
  if [[ -n "${UV_PUBLISH_TOKEN:-}" ]]; then
    printf '%s' "$UV_PUBLISH_TOKEN"
    return
  fi
  "$PY" - <<'PY' 2>/dev/null || true
import configparser, pathlib
p = configparser.ConfigParser()
p.read(pathlib.Path.home() / ".pypirc")
print((p.get("pypi", "password", fallback="") or "").strip(), end="")
PY
}

version_gt() { # 0 when $1 > $2 (both X.Y.Z)
  "$PY" - "$1" "$2" <<'PY'
import sys
try:
    a = tuple(int(x) for x in sys.argv[1].split("."))
    b = tuple(int(x) for x in sys.argv[2].split("."))
except ValueError:
    raise SystemExit(2)
raise SystemExit(0 if a > b else 1)
PY
}

# ---------------------------------------------------------------------------
# arguments
# ---------------------------------------------------------------------------
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    --skip-tests) SKIP_TESTS=1 ;;
    --skip-push) SKIP_PUSH=1 ;;
    --skip-publish) SKIP_PUBLISH=1 ;;
    --skip-install) SKIP_INSTALL=1 ;;
    --yes|-y) ASSUME_YES=1 ;;
    -h|--help) usage; exit 0 ;;
    --*) usage_die "unknown argument: $arg" ;;
    *)
      if [[ -n "$VERSION" ]]; then usage_die "unexpected argument: $arg"; fi
      VERSION="$arg"
      ;;
  esac
done

[[ -n "$VERSION" ]] || { usage >&2; usage_die "missing version, e.g. ./scripts/release-all.sh 0.5.0"; }
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || usage_die "version must look like X.Y.Z (got '$VERSION')"
TAG="v$VERSION"

printf 'release-all: nini %s (%s)\n' "$VERSION" "$([[ "$DRY_RUN" == 1 ]] && echo dry-run || echo live)"
printf '  host : %s\n' "$DEPLOY_HOST"
printf '  root : %s\n' "$DEPLOY_ROOT"
printf '  port : %s\n' "$SERVICE_PORT"
printf '  base : %s\n' "$STATIC_BASE"

# ---------------------------------------------------------------------------
# preflight (read-only; --dry-run runs these too)
# ---------------------------------------------------------------------------
printf '\n== preflight ==\n'

printf '[preflight 1/7] git worktree + branch\n'
git rev-parse --git-dir >/dev/null 2>&1 || die "not a git repository"
dirty="$(git status --porcelain)"
if [[ -n "$dirty" ]]; then
  printf '%s\n' "$dirty" | sed 's/^/  /' >&2
  die "git worktree is not clean; commit or stash the changes above before releasing"
fi
ok "worktree is clean"
branch="$(git rev-parse --abbrev-ref HEAD)"
if [[ "$branch" == "main" ]]; then
  ok "branch is main"
elif [[ "$DRY_RUN" == 1 ]]; then
  warn "current branch is '$branch'; a real run requires main (dry-run continues)"
else
  die "releases must run on main (current branch: $branch)"
fi

printf '[preflight 2/7] target version > current version\n'
set +e
check_out="$("$PY" scripts/bump-version.py --check 2>&1)"
check_rc=$?
set -e
if [[ "$check_rc" -ne 0 ]]; then
  printf '%s\n' "$check_out" | sed 's/^/  /' >&2
  die "scripts/bump-version.py --check failed; fix version drift first"
fi
CURRENT_VERSION="$(printf '%s\n' "$check_out" | sed -n 's/.*version \([0-9][0-9.]*\).*/\1/p' | tail -n 1)"
[[ -n "$CURRENT_VERSION" ]] || die "could not read the current version from bump-version.py --check"
if version_gt "$VERSION" "$CURRENT_VERSION"; then
  ok "$VERSION > $CURRENT_VERSION"
else
  die "target $VERSION must be greater than the current $CURRENT_VERSION"
fi

printf '[preflight 3/7] remote tag %s does not exist\n' "$TAG"
set +e
remote_tag="$(git ls-remote --tags origin "refs/tags/$TAG" 2>&1)"
remote_rc=$?
set -e
if [[ "$remote_rc" -ne 0 ]]; then
  printf '%s\n' "$remote_tag" | sed 's/^/  /' >&2
  die "cannot query origin for tag $TAG"
fi
if [[ -n "$remote_tag" ]]; then
  die "remote tag $TAG already exists; refusing to move an existing release tag"
fi
ok "tag $TAG is unused"

printf '[preflight 4/7] CHANGELOG.md has a %s entry at the top\n' "$VERSION"
top_heading="$(head -n 80 CHANGELOG.md 2>/dev/null | grep -m1 -E '^## \[[0-9]' || true)"
if [[ "$top_heading" == "## [$VERSION]"* ]]; then
  ok "top entry is $top_heading"
elif [[ "$DRY_RUN" == 1 ]]; then
  warn "top CHANGELOG heading is '${top_heading:-<none>}', not '## [$VERSION]'"
  warn "a real run stops here until you write the entry (release-all never generates it)"
else
  die "CHANGELOG.md top heading is '${top_heading:-<none>}', expected '## [$VERSION]'; write the entry first"
fi

printf '[preflight 5/7] PyPI does not already have nini==%s\n' "$VERSION"
if [[ "$SKIP_PUBLISH" == 1 ]]; then
  ok "skipped (--skip-publish)"
else
  set +e
  code="$(curl -sS -o /dev/null -m 20 -w '%{http_code}' "https://pypi.org/pypi/nini/$VERSION/json" 2>/dev/null)"
  curl_rc=$?
  set -e
  if [[ "$curl_rc" -ne 0 || "$code" == "000" ]]; then
    die "cannot query PyPI for nini==$VERSION (network failure)"
  elif [[ "$code" == "200" ]]; then
    die "nini==$VERSION already exists on PyPI; bump the version (a version cannot be replaced)"
  elif [[ "$code" != "404" ]]; then
    die "unexpected PyPI response $code for nini==$VERSION"
  fi
  ok "nini==$VERSION is not on PyPI yet"
fi

printf '[preflight 6/7] ssh %s is reachable\n' "$DEPLOY_HOST"
if ssh -o BatchMode=yes -o ConnectTimeout=8 -o StrictHostKeyChecking=accept-new "$DEPLOY_HOST" true >/dev/null 2>&1; then
  ok "ssh reachable"
else
  die "ssh unreachable: $DEPLOY_HOST (ssh 不可达); check NINI_DEPLOY_HOST, keys, or network"
fi

printf '[preflight 7/7] PyPI token is available\n'
if [[ "$SKIP_PUBLISH" == 1 ]]; then
  ok "skipped (--skip-publish)"
elif [[ -n "${UV_PUBLISH_TOKEN:-}" ]]; then
  ok "UV_PUBLISH_TOKEN is set"
elif token="$(pypi_token)" && [[ -n "$token" ]]; then
  ok "found a pypi token in ~/.pypirc"
else
  die "no PyPI credentials: set UV_PUBLISH_TOKEN (pypi-...) or add a [pypi] password to ~/.pypirc"
fi

printf 'preflight: ok%s\n' "$([[ "$DRY_RUN" == 1 ]] && echo ' (dry-run)' || echo '')"

# ---------------------------------------------------------------------------
# optional confirmation
# ---------------------------------------------------------------------------
if [[ "$DRY_RUN" == 0 && "$ASSUME_YES" == 0 ]]; then
  if [[ -t 0 ]]; then
    printf '\nAbout to publish %s for real (commit, tag, push, rsync, PyPI, restart).\n' "$VERSION"
    read -r -p "Continue? [y/N] " reply
    [[ "$reply" == "y" || "$reply" == "Y" || "$reply" == "yes" ]] || die "cancelled"
  else
    die "non-interactive shell: pass --yes to confirm a real release"
  fi
fi

# ---------------------------------------------------------------------------
# step helpers (defined after preflight so the ERR trap only covers steps)
# ---------------------------------------------------------------------------
trap 'on_error $?' ERR

begin_step() { STEP_NO="$1"; STEP_NAME="$2"; printf '\n[%s/%s] %s\n' "$STEP_NO" "$TOTAL_STEPS" "$STEP_NAME"; }
finish_step() { COMPLETED+=("[$STEP_NO/$TOTAL_STEPS] $STEP_NAME"); }

run() { # run a command, printing it verbatim
  cmd "$*"
  if [[ "$DRY_RUN" == 1 ]]; then return 0; fi
  "$@"
}

run_shell() { # run a shell snippet (pipes, env prefixes), printing it verbatim
  cmd "$1"
  if [[ "$DRY_RUN" == 1 ]]; then return 0; fi
  bash -c "$1"
}

skip_step() {
  printf '  skip: %s\n' "$1"
  finish_step
}

# ---------------------------------------------------------------------------
# 1. bump + uv sync
# ---------------------------------------------------------------------------
begin_step 1 "bump version + uv sync"
run_shell "\"$PY\" scripts/bump-version.py $VERSION"
run_shell "uv sync"
finish_step

# ---------------------------------------------------------------------------
# 2. tests
# ---------------------------------------------------------------------------
begin_step 2 "tests"
if [[ "$SKIP_TESTS" == 1 ]]; then
  skip_step "--skip-tests"
else
  run_shell "$TEST_CMD"
  finish_step
fi

# ---------------------------------------------------------------------------
# 3. commit + tag + push
# ---------------------------------------------------------------------------
begin_step 3 "commit + tag + push"
run_shell "git add -A"
run_shell "git commit -m 'chore(release): $VERSION'"
run_shell "git tag -a $TAG -m '$TAG'"
if [[ "$SKIP_PUSH" == 1 ]]; then
  printf '  skip: push (--skip-push; commit and tag are local)\n'
else
  run_shell "git push origin main"
  run_shell "git push origin $TAG"
fi
finish_step

# ---------------------------------------------------------------------------
# 4. static site: build + rsync + verify
# ---------------------------------------------------------------------------
begin_step 4 "static site: release-cli + rsync + verify"
run_shell "./scripts/release-cli.sh --version $VERSION --base-url $STATIC_BASE"
run_shell "rsync -av --delete dist/release/$VERSION/ $DEPLOY_HOST:$DEPLOY_ROOT/dl/$VERSION/"
run_shell "rsync -av dist/release/$VERSION/latest.json $DEPLOY_HOST:$DEPLOY_ROOT/latest.json"
run_shell "rsync -av dist/release/$VERSION/install.sh $DEPLOY_HOST:$DEPLOY_ROOT/install.sh"
run_shell "./scripts/release-cli.sh --verify --version $VERSION --base-url $STATIC_BASE"
finish_step

# ---------------------------------------------------------------------------
# 5. PyPI
# ---------------------------------------------------------------------------
begin_step 5 "PyPI: stage, create new projects, upload"
PYPI_OUT="dist/pypi/$VERSION"
if [[ "$SKIP_PUBLISH" == 1 ]]; then
  skip_step "--skip-publish"
else
  run_shell "./scripts/publish-pypi.sh --build-only --out-dir $PYPI_OUT"

  if [[ "$DRY_RUN" == 1 ]]; then
    printf '  $ curl https://pypi.org/pypi/<pkg>/json  # classify the %s projects\n' "${#PYPI_PACKAGES[@]}"
    printf '  $ uv publish --token *** --trusted-publishing never --check-url https://pypi.org/simple/ \\\n'
    printf '        %s/<new-project>-*.whl %s/<new-project>-*.tar.gz  # new projects only\n' "$PYPI_OUT" "$PYPI_OUT"
    printf '  $ ./scripts/publish-pypi.sh --upload --out-dir %s\n' "$PYPI_OUT"
  else
    NEW_PROJECTS=()
    for pkg in "${PYPI_PACKAGES[@]}"; do
      set +e
      pkg_code="$(curl -sS -o /dev/null -m 20 -w '%{http_code}' "https://pypi.org/pypi/$pkg/json" 2>/dev/null)"
      pkg_rc=$?
      set -e
      if [[ "$pkg_rc" -ne 0 || "$pkg_code" == "000" ]]; then
        die "cannot query PyPI for project '$pkg' (network failure)"
      elif [[ "$pkg_code" == "404" ]]; then
        NEW_PROJECTS+=("$pkg")
        printf '  new project: %s\n' "$pkg"
      elif [[ "$pkg_code" == "200" ]]; then
        printf '  existing   : %s\n' "$pkg"
      else
        die "unexpected PyPI response $pkg_code for project '$pkg'"
      fi
    done

    if [[ ${#NEW_PROJECTS[@]} -gt 0 ]]; then
      token="$(pypi_token)"
      [[ -n "$token" ]] || die "no PyPI credentials for first upload of ${NEW_PROJECTS[*]}"
      for pkg in "${NEW_PROJECTS[@]}"; do
        norm="${pkg//-/_}"
        files=()
        for candidate in "$PYPI_OUT/$norm"-*.whl "$PYPI_OUT/$norm"-*.tar.gz; do
          [[ -f "$candidate" ]] && files+=("$candidate")
        done
        [[ ${#files[@]} -gt 0 ]] || die "no staged distributions for new project '$pkg' in $PYPI_OUT"
        # Upload the SAME bytes publish-pypi.staged, so the later --upload pass
        # sees an identical hash and --check-url skips it (0.4.7 taught us that
        # mixing release-cli wheels with staged wheels breaks on sha).
        cmd "uv publish --token *** --trusted-publishing never --check-url https://pypi.org/simple/ ${files[*]}"
        uv publish --token "$token" --trusted-publishing never \
          --check-url "https://pypi.org/simple/" "${files[@]}"
      done
    else
      printf '  no new PyPI projects\n'
    fi

    run_shell "./scripts/publish-pypi.sh --upload --out-dir $PYPI_OUT"
  fi

  finish_step
fi

# ---------------------------------------------------------------------------
# 6. install + graceful daemon restart
# ---------------------------------------------------------------------------
begin_step 6 "install CLI + restart daemon"
if [[ "$SKIP_INSTALL" == 1 ]]; then
  skip_step "--skip-install"
else
  run_shell "./scripts/install-cli.sh"

  if [[ "$DRY_RUN" == 1 ]]; then
    printf '  $ pids="$(lsof -ti tcp:%s -sTCP:LISTEN)"; [ -n "$pids" ] && kill $pids\n' "$SERVICE_PORT"
    printf '  $ # wait up to 30s for the listener to exit, then kill -9\n'
    printf '  $ PATH="$HOME/.local/bin:$PATH" NINI_HOME="$HOME/.nini" nini serve --detach --port %s --workspace %s\n' \
      "$SERVICE_PORT" "$ROOT"
  else
    pids="$(listener_pids)"
    if [[ -n "$pids" ]]; then
      printf '  graceful stop: kill %s\n' "$pids"
      # shellcheck disable=SC2086
      kill $pids 2>/dev/null || true
      alive=1
      for _ in $(seq 1 30); do
        alive=0
        for pid in $pids; do
          if kill -0 "$pid" 2>/dev/null; then alive=1; fi
        done
        [[ "$alive" == 0 ]] && break
        sleep 1
      done
      if [[ "$alive" == 1 ]]; then
        printf '  still running after 30s; kill -9 %s\n' "$pids"
        # shellcheck disable=SC2086
        kill -9 $pids 2>/dev/null || true
      fi
    else
      printf '  no listener on port %s\n' "$SERVICE_PORT"
    fi
    run_shell "PATH=\"$HOME/.local/bin:\$PATH\" NINI_HOME=\"$HOME/.nini\" nini serve --detach --port $SERVICE_PORT --workspace $ROOT"
  fi
  finish_step
fi

# ---------------------------------------------------------------------------
# 7. verify
# ---------------------------------------------------------------------------
begin_step 7 "verify daemon + clean-venv PyPI install"
LOCAL_VERSION="n/a"
if [[ "$SKIP_INSTALL" == 1 ]]; then
  printf '  skip: daemon /api/info check (--skip-install)\n'
elif [[ "$DRY_RUN" == 1 ]]; then
  printf '  $ curl -fsS http://127.0.0.1:%s/api/info   # poll up to 60s\n' "$SERVICE_PORT"
  printf '  $   … assert .version == %s\n' "$VERSION"
else
  # `/api/info` requires the bearer token; an unauthenticated poll gets 401 and
  # would look like "the daemon never came up".
  TOKEN_FILE=""
  for candidate in "$HOME/.nini/workspaces/default/token" "$HOME/.nini/token"; do
    if [[ -f "$candidate" ]]; then TOKEN_FILE="$candidate"; break; fi
  done
  if [[ -z "$TOKEN_FILE" ]]; then
    for candidate in "$HOME/.nini/workspaces/"*/token; do
      if [[ -f "$candidate" ]]; then TOKEN_FILE="$candidate"; break; fi
    done
  fi
  [[ -n "$TOKEN_FILE" ]] || die "no daemon token found under ~/.nini (needed for /api/info)"
  TOKEN="$(cat "$TOKEN_FILE")"
  info_ok=0
  for _ in $(seq 1 60); do
    info_json="$(curl -fsS -m 5 -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:$SERVICE_PORT/api/info" 2>/dev/null || true)"
    if [[ -n "$info_json" ]]; then
      seen="$(printf '%s' "$info_json" | "$PY" -c 'import json,sys; print(json.load(sys.stdin).get("version",""))' 2>/dev/null || true)"
      if [[ "$seen" == "$VERSION" ]]; then
        ok "/api/info version == $VERSION"
        info_ok=1
        break
      fi
    fi
    sleep 1
  done
  [[ "$info_ok" == 1 ]] || die "/api/info did not report version $VERSION within 60s"
fi

if [[ "$SKIP_PUBLISH" == 1 ]]; then
  printf '  skip: clean-venv PyPI install (--skip-publish)\n'
elif [[ "$DRY_RUN" == 1 ]]; then
  printf '  $ uv venv --python 3.12 <tmp>/venv\n'
  printf '  $ VIRTUAL_ENV=<tmp>/venv uv pip install "nini==%s"\n' "$VERSION"
  printf '  $ <tmp>/venv/bin/nini --version            # must contain %s\n' "$VERSION"
  printf '  $ <tmp>/venv/bin/nini-acp-bridge --help    # if that console script exists\n'
else
  VERIFY_TMP="$(mktemp -d "${TMPDIR:-/tmp}/nini-verify.XXXXXX")"
  # shellcheck disable=SC2064
  trap "rm -rf '$VERIFY_TMP'" EXIT
  run_shell "uv venv --python 3.12 $VERIFY_TMP/venv"
  # PyPI's JSON endpoint and the package index do not become consistent at the
  # same instant: right after an upload `pip install nini==X` can still answer
  # "no version" for a minute or two. Retry with --no-cache before failing.
  install_ok=0
  install_err="$VERIFY_TMP/install.err"
  for attempt in 1 2 3 4 5; do
    if VIRTUAL_ENV="$VERIFY_TMP/venv" uv pip install --no-cache \
        --index-url https://pypi.org/simple --quiet "nini==$VERSION" 2>"$install_err"; then
      install_ok=1
      break
    fi
    printf '  pypi index is not serving %s yet (attempt %s/5); retrying in 15s\n' "$VERSION" "$attempt"
    sleep 15
  done
  if [[ "$install_ok" != 1 ]]; then
    cat "$install_err" >&2
    die "clean venv could not install nini==$VERSION (index propagation?)"
  fi
  cmd "$VERIFY_TMP/venv/bin/nini --version"
  LOCAL_VERSION="$("$VERIFY_TMP/venv/bin/nini" --version 2>&1 | head -n 1)"
  printf '  %s\n' "$LOCAL_VERSION"
  [[ "$LOCAL_VERSION" == *"$VERSION"* ]] || die "clean venv reports '$LOCAL_VERSION', expected $VERSION"
  if [[ -x "$VERIFY_TMP/venv/bin/nini-acp-bridge" ]]; then
    cmd "$VERIFY_TMP/venv/bin/nini-acp-bridge --help"
    "$VERIFY_TMP/venv/bin/nini-acp-bridge" --help >/dev/null
    ok "nini-acp-bridge --help works"
  else
    printf '  nini-acp-bridge console script not present in this version; skipped\n'
  fi
  rm -rf "$VERIFY_TMP"
  trap - EXIT
fi
finish_step

# ---------------------------------------------------------------------------
# summary
# ---------------------------------------------------------------------------
trap - ERR
printf '\n== release %s complete ==\n' "$VERSION"
printf '  version        : %s\n' "$VERSION"
printf '  tag            : %s\n' "$TAG"
printf '  static channel : %s/latest.json\n' "$STATIC_BASE"
printf '  static dir     : %s/dl/%s/\n' "$STATIC_BASE" "$VERSION"
if [[ "$SKIP_PUBLISH" == 1 ]]; then
  printf '  PyPI           : skipped (--skip-publish)\n'
elif [[ "$DRY_RUN" == 1 ]]; then
  printf '  PyPI           : would upload %s\n' "${PYPI_PACKAGES[*]}"
else
  printf '  PyPI           : uploaded %s packages\n' "${#PYPI_PACKAGES[@]}"
fi
printf '  local version  : %s\n' "$LOCAL_VERSION"
if [[ "$DRY_RUN" == 1 ]]; then
  printf '\ndry-run: no files, commits, tags, uploads, or daemon changes were made.\n'
else
  printf '\nnext: the tag %s triggers GitHub Actions automatically\n' "$TAG"
  printf '  actions: https://github.com/%s/actions\n' "$REPO_SLUG"
  printf '  release: https://github.com/%s/releases/tag/%s\n' "$REPO_SLUG" "$TAG"
  printf '  CHANGELOG.md and yanking old versions remain manual (by design).\n'
fi
