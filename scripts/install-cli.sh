#!/usr/bin/env bash
# install-cli.sh — install Nini CLI into an isolated venv and link `nini` onto PATH.
#
#   ./scripts/install-cli.sh                                      # build from this repo
#   ./scripts/install-cli.sh --from-git                           # clone, then build
#   ./scripts/install-cli.sh --from-url https://nini.flygpt.cc     # latest release
#   ./scripts/install-cli.sh --from-url https://nini.flygpt.cc --version 0.1.0
#   ./scripts/install-cli.sh --from-url URL --prefix ~/bin --venv ~/.nini/cli
#
#   curl -fsSL https://nini.flygpt.cc/install.sh | bash -s -- --from-url https://nini.flygpt.cc
#
# This installer owns `$PREFIX/nini` (a symlink into `$VENV_DIR`): upgrade by
# re-running this script. It refuses to overwrite a `nini` it does not own.
# Do not mix channels: on a machine installed by this script, `uv tool install
# nini` fails with `Executable already exists: nini` (uv will not replace a
# binary it does not manage). To switch to the uv channel:
#
#   uv tool install --force nini      # or: rm "$PREFIX/nini" && uv tool install nini
#
# To switch back: uv tool uninstall nini, then re-run this script.
#
# pipx behaves differently: `pipx install nini` exits 0 but warns
# `File exists at $PREFIX/nini and points to ... pipx leaves it in place` and
# keeps this installer's symlink, so `nini` on PATH does not change. To
# actually switch to pipx:
#
#   pipx install --force nini         # replaces $PREFIX/nini with pipx's link
#
# To switch back: pipx uninstall nini (it removes only its own link), then
# re-run this script.
#
# --from-url downloads `<base>/latest.json` (or `<base>/dl/<version>/latest.json`),
# fetches `bundles.universal.url`, verifies its sha256 and installs the wheels
# with `uv`. A checksum mismatch is fatal: the installer never falls back to an
# unverified download.
#
# env: NINI_CLI_VENV (~/.nini/cli)  PREFIX (~/.local/bin)  NINI_PYTHON (3.12)
#      NINI_BASE_URL (default base for --from-url)  NINI_INDEX_URL (pip mirror)
#      NINI_REPO_URL  NINI_SRC
#
# exit: 0 ok, 1 install/verify failure, 2 usage error
set -euo pipefail

REPO_URL="${NINI_REPO_URL:-https://github.com/flygpt-cc/Nini.git}"
SRC_DIR="${NINI_SRC:-$HOME/.nini/src/Nini}"
VENV_DIR="${NINI_CLI_VENV:-$HOME/.nini/cli}"
PREFIX="${PREFIX:-$HOME/.local/bin}"
PYTHON_REQ="${NINI_PYTHON:-3.12}"
INDEX_URL="${NINI_INDEX_URL:-}"   # empty = PyPI; set to a mirror on slow links

MODE=""            # "", "git", "url"
BASE_URL="${NINI_BASE_URL:-}"
REQUESTED_VERSION=""

usage() {
  awk 'NR == 1 { next } /^set -euo/ { exit } { sub(/^# ?/, ""); print }' "${BASH_SOURCE[0]}"
}

say() { printf '%s\n' "$*"; }
step() { printf '\n== %s ==\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
die() {
  printf 'install-cli: %s\n' "$*" >&2
  exit 1
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --from-git) MODE="git"; shift ;;
    --from-url=*) MODE="url"; BASE_URL="${1#*=}"; shift ;;
    --from-url)
      MODE="url"
      if [[ -n "${2:-}" ]]; then BASE_URL="$2"; shift 2; else shift; fi
      ;;
    --version=*) REQUESTED_VERSION="${1#*=}"; shift ;;
    --version) REQUESTED_VERSION="${2:-}"; shift 2 ;;
    --prefix=*) PREFIX="${1#*=}"; shift ;;
    --prefix) PREFIX="${2:-}"; shift 2 ;;
    --venv=*) VENV_DIR="${1#*=}"; shift ;;
    --venv) VENV_DIR="${2:-}"; shift 2 ;;
    --index-url=*) INDEX_URL="${1#*=}"; shift ;;
    --index-url) INDEX_URL="${2:-}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) printf 'install-cli: unknown argument: %s (see --help)\n' "$1" >&2; exit 2 ;;
  esac
done

[[ -n "$PREFIX" ]] || die "--prefix/PREFIX must not be empty"
[[ -n "$VENV_DIR" ]] || die "--venv/NINI_CLI_VENV must not be empty"

if [[ "$MODE" = "url" ]]; then
  [[ -n "$BASE_URL" ]] || die "--from-url needs a base URL, e.g. https://nini.flygpt.cc"
  case "$BASE_URL" in
    http://*|https://*) ;;
    *) die "--from-url must start with http:// or https:// (got '$BASE_URL')" ;;
  esac
  BASE_URL="${BASE_URL%/}"
elif [[ -n "$REQUESTED_VERSION" ]]; then
  die "--version only applies to --from-url (local/git builds use the checked-out version)"
fi

command -v uv >/dev/null 2>&1 || die "uv not found. Install it first:  curl -LsSf https://astral.sh/uv/install.sh | sh"
command -v python3 >/dev/null 2>&1 || die "python3 is required (3.9+)"

# True when `$PREFIX/nini` is this installer's own link into `$VENV_DIR`.
prefix_link_is_ours() {
  [[ -L "$PREFIX/nini" ]] || return 1
  local target
  target="$(readlink "$PREFIX/nini" 2>/dev/null)" || return 1
  [[ -n "$target" ]] || return 1
  if [[ "$target" = "$VENV_DIR/bin/nini" ]]; then
    return 0
  fi
  python3 - "$target" "$VENV_DIR/bin/nini" <<'PY'
import os
import sys

sys.exit(0 if os.path.realpath(sys.argv[1]) == os.path.realpath(sys.argv[2]) else 1)
PY
}

# Never replace a `nini` another channel owns: `ln -sf` silently overwrites a
# regular file or a symlink (uv tool / pipx / hand-drop), and the other channel
# then fails back with "Executable already exists: nini" (uv) or warns and
# leaves the link in place (pipx, exit 0). Fail early, before building, and
# leave whatever is there untouched.
ensure_prefix_linkable() {
  if [[ ! -e "$PREFIX/nini" && ! -L "$PREFIX/nini" ]]; then
    return 0
  fi
  if prefix_link_is_ours; then
    return 0
  fi
  local what="regular file"
  if [[ -L "$PREFIX/nini" ]]; then
    what="symlink -> $(readlink "$PREFIX/nini" 2>/dev/null)"
  fi
  die "$PREFIX/nini already exists and is not managed by this installer ($what)
       refusing to overwrite another install. Pick one channel and stay on it:
         this installer:      rm $PREFIX/nini   then re-run install-cli.sh
         uv tool channel:     uv tool uninstall nini; uv tool install nini
         pipx channel:        pipx uninstall nini; pipx install --force nini
         install elsewhere:   re-run with --prefix <other-dir>"
}

ensure_prefix_linkable

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    die "need sha256sum (Linux) or shasum (macOS) to verify downloads"
  fi
}

# Case-insensitive digest comparison that works on bash 3.2 (no ${x,,}).
same_sha() {
  local a b
  a="$(printf '%s' "$1" | tr 'A-F' 'a-f')"
  b="$(printf '%s' "$2" | tr 'A-F' 'a-f')"
  [[ -n "$a" && "$a" = "$b" ]]
}

pyproject_version() {
  python3 - "$1" <<'PY'
import re
import sys

text = open(sys.argv[1], encoding="utf-8").read()
match = re.search(r'(?m)^version\s*=\s*"([^"]+)"', text)
if not match:
    sys.exit(f"no [project].version in {sys.argv[1]}")
print(match.group(1))
PY
}

# --- native dependency preflight ------------------------------------------
# A few third-party deps ship only as platform-specific wheels because they wrap
# Rust/C code (`cryptography` builds a Rust extension). On a platform the project
# publishes no wheel for, `uv pip install` falls back to a source build, which
# makes uv fetch a Rust toolchain through `puccinialin`; where that cache is not
# writable the user gets
#   PermissionError: [Errno 13] ... rustup-init/rustup-init.lock
# and never learns the real cause. So probe for a wheel *before* installing and
# fail with the actual reason — a CLI install must never require a Rust
# toolchain.
#
# Only compiled deps belong in this list. A pure-Python dep that happens to
# publish just an sdist is fine and must not be probed.
NATIVE_DEPS="cryptography"

# Print the requirement specifier each native dep resolves to, read from the
# wheels' own METADATA. That keeps the probe in lockstep with the package's
# pyproject.toml (and with whatever version a release bundle was built from)
# instead of duplicating the version range here.
# $1 = directory holding the wheels that are about to be installed
native_dep_specs() {
  python3 - "$1" $NATIVE_DEPS <<'PY'
import glob
import os
import re
import sys
import zipfile

wheel_dir = sys.argv[1]
wanted = [dep.lower().replace("_", "-") for dep in sys.argv[2:]]
seen = {}
for path in sorted(glob.glob(os.path.join(wheel_dir, "*.whl"))):
    try:
        with zipfile.ZipFile(path) as zf:
            metas = [n for n in zf.namelist() if n.endswith(".dist-info/METADATA")]
            if not metas:
                continue
            text = zf.read(metas[0]).decode("utf-8", "replace")
    except Exception:  # noqa: BLE001 - a broken wheel is the install's problem, not ours
        continue
    for line in text.splitlines():
        if not line.lower().startswith("requires-dist:"):
            continue
        req = line.split(":", 1)[1].strip()
        if ";" in req:
            req, marker = req.split(";", 1)
            if "extra" in marker:  # optional deps are not installed by default
                continue
            req = req.strip()
        match = re.match(r"([A-Za-z0-9_.\-]+)\s*(.*)$", req)
        if not match:
            continue
        name = match.group(1).lower().replace("_", "-")
        if name in wanted and name not in seen:
            seen[name] = name + (" " + match.group(2).strip() if match.group(2).strip() else "")
for dep in wanted:
    if dep in seen:
        print(seen[dep])
PY
}

native_preflight_fail() { # $1 = requirement, $2 = uv output
  local out="$2" hint
  printf '%s\n' "$out" | sed 's/^/    /' >&2
  if [[ "$(uname -s)" = "Darwin" && "$(uname -m)" = "x86_64" ]]; then
    hint="Intel macOS (x86_64) is supported only up to 48.x; see docs/FAQ.md"
  else
    hint="no published wheel for this platform; docs/FAQ.md lists the supported versions"
  fi
  die "this platform has no prebuilt wheel for $1
       $hint
       (a source build is not attempted on purpose: it would need a Rust
       toolchain, which installing the CLI must not require)"
}

# Abort with a human message instead of letting uv try to compile.
# $1 = directory holding the wheels that are about to be installed
native_preflight() {
  local srcdir="$1" venv specs spec out
  specs="$(native_dep_specs "$srcdir")" || return 0
  [[ -n "$specs" ]] || return 0

  step "preflight: prebuilt wheels for native deps"
  venv="$srcdir/.preflight-venv.$$"
  rm -rf "$venv"
  # A throwaway venv keeps the probe off $VENV_DIR (a failed probe must leave
  # the existing install untouched) and gives uv a concrete interpreter whose
  # platform tags are the ones the real install will use.
  if ! uv venv --python "$PYTHON_REQ" "$venv" >/dev/null 2>&1; then
    warn "could not create a probe venv (python $PYTHON_REQ); skipping the wheel preflight"
    rm -rf "$venv"
    return 0
  fi

  while IFS= read -r spec; do
    [[ -n "$spec" ]] || continue
    local args=(pip install --dry-run --only-binary :all: --no-deps --find-links "$srcdir")
    args+=(--python "$venv/bin/python")
    if [[ -n "$INDEX_URL" ]]; then
      args+=(--index-url "$INDEX_URL")
    fi
    say "  probing: $spec"
    if ! out="$(uv "${args[@]}" "$spec" 2>&1)"; then
      rm -rf "$venv"
      case "$out" in
        *"no usable wheels"*|*"building from source is disabled"*)
          native_preflight_fail "$spec" "$out" ;;
        *)
          # Not a wheel problem (index unreachable, TLS, auth...): say nothing
          # about platforms and let the real install report its own error —
          # a network blip must never be blamed on the CPU architecture.
          warn "wheel preflight for '$spec' did not complete; continuing"
          printf '%s\n' "$out" | sed 's/^/    /' >&2
          return 0
          ;;
      esac
    fi
  done <<<"$specs"

  rm -rf "$venv"
  say "  ok: $(printf '%s' "$specs" | tr '\n' ' ')"
}

# --- shared install path ---------------------------------------------------
# $1 = directory containing wheels, $2 = version to pin ("" = whatever is newest)
#
# Install order note: a venv is NOT relocatable (bin/python's shebang and
# pyvenv.cfg bake in the absolute path), so we cannot build at "$VENV_DIR.new"
# and `mv` it into place. Instead the old venv is moved aside first, the new one
# is created directly at $VENV_DIR, and any failure (pip, self-check) restores
# the old directory — the machine always ends up with a working `nini`.
install_from_wheels() {
  local srcdir="$1" pin="$2"
  local backup="$VENV_DIR.old.$$"
  local spec="nini"
  if [[ -n "$pin" ]]; then
    spec="nini==$pin"
  fi

  restore_venv() {
    rm -rf "$VENV_DIR"
    if [[ -d "$backup" ]]; then
      mv "$backup" "$VENV_DIR"
      say "  rolled back to the previous install at $VENV_DIR"
    fi
  }

  rm -rf "$backup"

  # Run before the live venv is moved aside: a machine with no wheel for this
  # platform fails here with a readable reason and keeps its working install.
  native_preflight "$srcdir"

  mkdir -p "$(dirname "$VENV_DIR")"
  if [[ -d "$VENV_DIR" ]]; then
    mv "$VENV_DIR" "$backup"
  fi

  step "install into $VENV_DIR"
  # No --quiet: resolving typer/rich/textual over a slow link can take minutes,
  # and a silent screen looks like a hang. uv prints what it is doing instead.
  if ! uv venv --python "$PYTHON_REQ" "$VENV_DIR"; then
    restore_venv
    die "uv venv failed (python $PYTHON_REQ)"
  fi
  # Never compile a native dep: with --only-binary for these, a missing platform
  # wheel is a plain resolution error instead of "uv downloads a Rust toolchain".
  local pip_args=(pip install --python "$VENV_DIR/bin/python" --find-links "$srcdir")
  pip_args+=(--only-binary "$(printf '%s' "$NATIVE_DEPS" | tr ' ' ',')")
  if [[ -n "$INDEX_URL" ]]; then
    say "  index: $INDEX_URL"
    pip_args+=(--index-url "$INDEX_URL")
  else
    say "  index: PyPI (slow in some regions — set NINI_INDEX_URL to a mirror)"
  fi
  if ! uv "${pip_args[@]}" "$spec"; then
    restore_venv
    die "uv pip install failed for '$spec' (third-party deps need network access; set NINI_INDEX_URL to a mirror or pass a wheelhouse)"
  fi

  # Self-check before declaring success: a broken upgrade must not leave the
  # machine without a working `nini`.
  local got
  if ! got="$("$VENV_DIR/bin/nini" --version 2>&1)"; then
    restore_venv
    die "post-install self-check failed: '$VENV_DIR/bin/nini --version' -> $got"
  fi

  rm -rf "$backup"
  say "  nini --version -> $got"
}

link_prefix() {
  ensure_prefix_linkable
  mkdir -p "$PREFIX"
  ln -sf "$VENV_DIR/bin/nini" "$PREFIX/nini"
  say "linked: $PREFIX/nini -> $VENV_DIR/bin/nini"
  say "note: $PREFIX/nini is owned by this installer. Upgrade by re-running install-cli.sh."
  say "note: to switch channels run 'uv tool install --force nini' or 'pipx install --force nini' — without --force, uv tool install fails with 'Executable already exists: nini' and pipx install exits 0 but leaves this symlink in place."
}

write_metadata() { # $1=version $2=source json fragment path
  printf '%s\n' "$1" >"$VENV_DIR/version"
  cp "$2" "$VENV_DIR/source.json"
  say "metadata: $VENV_DIR/version + $VENV_DIR/source.json"
}

meta_json() { # $1 = source.json path; KEY=value lines on stdin
  local out="$1" payload
  payload="$(cat)"
  python3 - "$out" "$payload" <<'PY'
import json
import sys

out, payload = sys.argv[1], sys.argv[2]
data = {"schema": 1}
for line in payload.splitlines():
    if not line.strip():
        continue
    key, _, value = line.partition("=")
    data[key.strip()] = value.strip()
with open(out, "w", encoding="utf-8") as handle:
    json.dump(data, handle, indent=2, ensure_ascii=False)
    handle.write("\n")
PY
}

# --- mode: local source / git ---------------------------------------------
if [[ "$MODE" != "url" ]]; then
  if [[ "$MODE" = "git" ]] || [[ ! -f "./pyproject.toml" ]]; then
    if [[ -d "$SRC_DIR/.git" ]]; then
      step "update $SRC_DIR"
      git -C "$SRC_DIR" pull --ff-only
    else
      step "clone $REPO_URL -> $SRC_DIR"
      mkdir -p "$(dirname "$SRC_DIR")"
      git clone --depth 1 "$REPO_URL" "$SRC_DIR"
    fi
    cd "$SRC_DIR"
  fi

  [[ -f "./pyproject.toml" ]] || die "no pyproject.toml here; run inside the Nini repo or use --from-url"
  LOCAL_VERSION="$(pyproject_version ./apps/nini-cli/pyproject.toml)"

  step "build wheels"
  BUILD_DIR="$(mktemp -d "${TMPDIR:-/tmp}/nini-install.XXXXXX")"
  trap 'rm -rf "$BUILD_DIR"' EXIT
  uv build --all-packages --out-dir "$BUILD_DIR" >/dev/null || die "uv build failed"

  install_from_wheels "$BUILD_DIR" "$LOCAL_VERSION"

  META="$BUILD_DIR/.source.json"
  if [[ "$MODE" = "git" ]]; then
    printf '%s\n' "source=git" "repo=$REPO_URL" "path=$SRC_DIR" "version=$LOCAL_VERSION" \
      "installed_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)" "venv=$VENV_DIR" | meta_json "$META"
  else
    printf '%s\n' "source=local" "path=$(pwd)" "version=$LOCAL_VERSION" \
      "installed_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)" "venv=$VENV_DIR" | meta_json "$META"
  fi
  write_metadata "$LOCAL_VERSION" "$META"
  link_prefix

  say ""
  "$PREFIX/nini" --version 2>/dev/null || "$VENV_DIR/bin/nini" --version
  say "installed: $PREFIX/nini"
  case ":$PATH:" in
    *":$PREFIX:"*) ;;
    *) say "note: $PREFIX is not on PATH. Add it:  export PATH=\"$PREFIX:\$PATH\"" ;;
  esac
  exit 0
fi

# --- mode: --from-url ------------------------------------------------------
command -v curl >/dev/null 2>&1 || die "curl is required for --from-url"

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/nini-install.XXXXXX")"
trap 'rm -rf "$TMP_DIR"' EXIT

fetch() { curl -fsSL --retry 3 --retry-delay 1 --connect-timeout 10 --max-time 300 "$@"; }

step "resolve manifest"
MANIFEST_CANDIDATES=()
if [[ -n "$REQUESTED_VERSION" ]]; then
  MANIFEST_CANDIDATES+=("$BASE_URL/dl/$REQUESTED_VERSION/latest.json")
  MANIFEST_CANDIDATES+=("$BASE_URL/$REQUESTED_VERSION/latest.json")
fi
MANIFEST_CANDIDATES+=("$BASE_URL/latest.json")

MANIFEST_URL=""
for candidate in "${MANIFEST_CANDIDATES[@]}"; do
  if fetch "$candidate" -o "$TMP_DIR/latest.json" 2>/dev/null; then
    MANIFEST_URL="$candidate"
    break
  fi
  say "  miss: $candidate"
done
[[ -n "$MANIFEST_URL" ]] || die "could not fetch a release manifest from $BASE_URL (tried: ${MANIFEST_CANDIDATES[*]})"
say "  manifest: $MANIFEST_URL"

# Parse the manifest and turn relative paths into a list of candidate URLs.
# Canonical layout on the static site (docs/RELEASE.md): the release directory is
# mirrored verbatim at <base>/dl/<version>/, so `dl/nini-<v>-bundle.tar.gz`
# resolves to <base>/dl/<version>/dl/nini-<v>-bundle.tar.gz. The same manifest
# text is also published at <base>/latest.json; we therefore also accept the
# manifest-relative and the flat `<base>/dl/...` forms, and take the first URL
# that actually downloads. The sha256 gate below is what decides trust — the
# candidate list only decides where we look.
PARSED="$(
  python3 - "$TMP_DIR/latest.json" "$BASE_URL" "$MANIFEST_URL" <<'PY'
import json
import sys
from urllib.parse import urljoin

path, base, manifest_url = sys.argv[1], sys.argv[2], sys.argv[3]
manifest_dir = manifest_url.rsplit("/", 1)[0] + "/"

try:
    with open(path, encoding="utf-8") as handle:
        manifest = json.load(handle)
except Exception as exc:  # noqa: BLE001 - surface any parse problem to the shell
    sys.exit(f"invalid latest.json: {exc}")

if manifest.get("schema") != 1:
    sys.exit(f"unsupported manifest schema: {manifest.get('schema')!r}")

bundle = (manifest.get("bundles") or {}).get("universal") or {}
url = bundle.get("url")
sha = bundle.get("sha256")
size = bundle.get("bytes")
version = str(manifest.get("version", ""))
if not url or not sha:
    sys.exit("manifest is missing bundles.universal.url / .sha256")

if url.startswith(("http://", "https://")):
    candidates = [url]
else:
    base_root = base.rstrip("/") + "/"
    candidates = []
    if version:
        candidates.append(urljoin(base_root, f"dl/{version}/{url}"))
    candidates.append(urljoin(manifest_dir, url))
    candidates.append(urljoin(base_root, url))
    seen = set()
    candidates = [c for c in candidates if not (c in seen or seen.add(c))]
packages = manifest.get("packages") or []
pkg_lines = []
for item in packages:
    if item.get("kind", "wheel") != "wheel":
        continue
    name = item.get("file", "").rsplit("/", 1)[-1]
    if name:
        pkg_lines.append(f"{name} {item.get('sha256', '')}")

print(f"MANIFEST_VERSION={manifest.get('version', '')}")
print(f"MANIFEST_REQUIRES={manifest.get('requires_python', '')}")
print("BUNDLE_URLS_BEGIN")
print("\n".join(candidates))
print("BUNDLE_URLS_END")
print(f"BUNDLE_SHA={sha}")
print(f"BUNDLE_BYTES={size if size is not None else ''}")
print("WHEEL_SUMS_BEGIN")
print("\n".join(pkg_lines))
print("WHEEL_SUMS_END")
PY
)" || die "could not parse $MANIFEST_URL"

MANIFEST_VERSION="$(printf '%s\n' "$PARSED" | sed -n 's/^MANIFEST_VERSION=//p' | head -1)"
MANIFEST_REQUIRES="$(printf '%s\n' "$PARSED" | sed -n 's/^MANIFEST_REQUIRES=//p' | head -1)"
printf '%s\n' "$PARSED" | awk '/^BUNDLE_URLS_BEGIN$/{f=1;next} /^BUNDLE_URLS_END$/{f=0} f' \
  | sed '/^$/d' >"$TMP_DIR/urls.txt"
BUNDLE_URL=""
BUNDLE_SHA="$(printf '%s\n' "$PARSED" | sed -n 's/^BUNDLE_SHA=//p' | head -1)"
BUNDLE_BYTES="$(printf '%s\n' "$PARSED" | sed -n 's/^BUNDLE_BYTES=//p' | head -1)"
printf '%s\n' "$PARSED" | awk '/^WHEEL_SUMS_BEGIN$/{f=1;next} /^WHEEL_SUMS_END$/{f=0} f' >"$TMP_DIR/wheels.txt"

[[ -n "$MANIFEST_VERSION" ]] || die "manifest has no version"
if [[ -n "$REQUESTED_VERSION" && "$MANIFEST_VERSION" != "$REQUESTED_VERSION" ]]; then
  die "asked for $REQUESTED_VERSION but $MANIFEST_URL advertises $MANIFEST_VERSION"
fi

say "  version : $MANIFEST_VERSION"
say "  python  : $MANIFEST_REQUIRES (installing with $PYTHON_REQ)"
say "  bundle  : $(head -1 "$TMP_DIR/urls.txt")"
say "  sha256  : $BUNDLE_SHA"

step "download bundle"
rm -f "$TMP_DIR/bundle.tar.gz"
: >"$TMP_DIR/curl.err"
while IFS= read -r candidate; do
  [[ -n "$candidate" ]] || continue
  if curl -fsSL --retry 3 --retry-delay 1 --connect-timeout 10 --max-time 600 \
    -o "$TMP_DIR/bundle.tar.gz" "$candidate" 2>>"$TMP_DIR/curl.err"; then
    BUNDLE_URL="$candidate"
    break
  fi
  say "  miss: $candidate"
done <"$TMP_DIR/urls.txt"
if [[ -z "$BUNDLE_URL" || ! -s "$TMP_DIR/bundle.tar.gz" ]]; then
  tail -3 "$TMP_DIR/curl.err" | sed 's/^/    /' >&2
  die "could not download the bundle (tried $(wc -l <"$TMP_DIR/urls.txt" | tr -d ' ') URLs from the manifest)"
fi
say "  url: $BUNDLE_URL"
ACTUAL_BYTES="$(wc -c <"$TMP_DIR/bundle.tar.gz" | tr -d ' \t\n')"
say "  downloaded $ACTUAL_BYTES bytes"
if [[ -n "$BUNDLE_BYTES" && "$ACTUAL_BYTES" != "$BUNDLE_BYTES" ]]; then
  die "size mismatch: manifest says $BUNDLE_BYTES bytes, got $ACTUAL_BYTES (refusing to install)"
fi

step "verify sha256"
ACTUAL_SHA="$(sha256_of "$TMP_DIR/bundle.tar.gz")"
if ! same_sha "$ACTUAL_SHA" "$BUNDLE_SHA"; then
  die "sha256 mismatch for $BUNDLE_URL
       expected: $BUNDLE_SHA
       actual  : $ACTUAL_SHA
       refusing to install an unverified bundle."
fi
say "  ok: $ACTUAL_SHA"

step "unpack"
mkdir -p "$TMP_DIR/src"
tar -xzf "$TMP_DIR/bundle.tar.gz" -C "$TMP_DIR/src" || die "bundle is not a valid .tar.gz"
WHEELS=()
for wheel in "$TMP_DIR/src"/*.whl; do
  [[ -e "$wheel" ]] || continue
  WHEELS+=("$wheel")
done
[[ ${#WHEELS[@]} -gt 0 ]] || die "bundle contains no wheels"
for wheel in "${WHEELS[@]}"; do
  base="$(basename "$wheel")"
  expected="$(awk -v n="$base" '$1 == n { print $2 }' "$TMP_DIR/wheels.txt" | head -1)"
  if [[ -n "$expected" ]]; then
    have="$(sha256_of "$wheel")"
    if ! same_sha "$have" "$expected"; then
      die "wheel $base does not match latest.json (expected $expected, got $have)"
    fi
  else
    warn "wheel $base is not listed in latest.json (installing anyway)"
  fi
done
say "  ${#WHEELS[@]} wheels, all listed hashes verified"

install_from_wheels "$TMP_DIR/src" "$MANIFEST_VERSION"

META="$TMP_DIR/source.json"
printf '%s\n' \
  "source=url" \
  "base_url=$BASE_URL" \
  "manifest_url=$MANIFEST_URL" \
  "bundle_url=$BUNDLE_URL" \
  "bundle_sha256=$ACTUAL_SHA" \
  "version=$MANIFEST_VERSION" \
  "installed_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  "venv=$VENV_DIR" \
  | meta_json "$META"
write_metadata "$MANIFEST_VERSION" "$META"
link_prefix

say ""
"$PREFIX/nini" --version 2>/dev/null || "$VENV_DIR/bin/nini" --version
say "installed: $PREFIX/nini (from $BASE_URL, version $MANIFEST_VERSION)"
case ":$PATH:" in
  *":$PREFIX:"*) ;;
  *) say "note: $PREFIX is not on PATH. Add it:  export PATH=\"$PREFIX:\$PATH\"" ;;
esac
