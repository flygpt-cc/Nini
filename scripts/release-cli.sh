#!/usr/bin/env bash
# release-cli.sh — build an uploadable CLI release directory (nothing is uploaded).
#
#   ./scripts/release-cli.sh                          # -> dist/release/<version>/
#   ./scripts/release-cli.sh --version 0.1.1          # label must match pyproject
#   ./scripts/release-cli.sh --out /tmp/nini-rel       # custom output directory
#   ./scripts/release-cli.sh --base-url https://nini.flygpt.cc
#   ./scripts/release-cli.sh --force                  # reuse a non-release dir
#   ./scripts/release-cli.sh --verify                 # only check what is LIVE at <base>
#   ./scripts/release-cli.sh --verify --version 0.1.1 # assert the live channel is 0.1.1
#
# The version has exactly one source of truth: `apps/nini-cli/pyproject.toml`.
# `--version` only relabels the output directory and the manifest; if it does
# not match the version baked into the wheels the script refuses to run
# (override with --allow-version-mismatch, which is almost never what you want).
#
# Output layout (this directory is a mirror of `<base>/dl/<version>/` on the
# static origin, see docs/RELEASE.md):
#
#   dist/release/0.1.0/
#   ├── latest.json                     # schema-1 manifest (see docs/RELEASE.md)
#   ├── SHA256SUMS                      # sha256sum-compatible, verify with `shasum -a 256 -c`
#   ├── install.sh                      # byte-identical copy of scripts/install-cli.sh
#   └── dl/
#       ├── nini-0.1.0-bundle.tar.gz    # offline bundle, all nini wheels, flat
#       ├── nini-0.1.0-py3-none-any.whl
#       └── ... (nini-cli / nini-service / nini-core / nini-client / nini-acp-bridge /
#                nini-protocol / nini-adapter / nini-relay, wheels + sdists)
#
# --verify closes the loop that let 0.3.1 sit on the live channel while the repo
# was at 0.4.1: it fetches `<base>/latest.json`, asserts the published version,
# re-downloads the bundle it advertises and compares the sha256. It also asserts
# that a path under `/dl/` which does not exist returns 404 -- the SPA fallback
# used to answer 200 + index.html, so every link checker and `curl -f` stayed
# quiet while every `--from-url` install failed on a checksum mismatch.
#
# Exit codes: 0 ok, 1 build/packaging failure or verification failure, 2 usage error.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

# Packages that ship to users. `nini` is the one-click app (it pulls in
# nini-cli + nini-service, and nini-computer-use on macOS); the rest are its
# workspace dependencies, plus nini-relay for self-hosted relays and
# nini-acp-bridge for `[[runtime.agents]]` ACP entries *without* a source
# checkout. echo-agent is NOT part of the CLI release.
PACKAGES=(
  nini nini-cli nini-service nini-core nini-client nini-protocol nini-adapter
  nini-relay nini-acp-bridge nini-computer-use
)

BASE_URL="https://nini.flygpt.cc"
VERSION=""
OUT=""
ALLOW_MISMATCH=0
FORCE=0
VERIFY=0

usage() {
  sed -n '2,37p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

die() {
  printf 'release-cli: %s\n' "$*" >&2
  exit 1
}

warn() { printf 'warning: %s\n' "$*" >&2; }

step() { printf '\n== %s ==\n' "$*"; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --version=*) VERSION="${1#*=}"; shift ;;
    --version) VERSION="${2:-}"; shift 2 ;;
    --out=*) OUT="${1#*=}"; shift ;;
    --out) OUT="${2:-}"; shift 2 ;;
    --base-url=*) BASE_URL="${1#*=}"; shift ;;
    --base-url) BASE_URL="${2:-}"; shift 2 ;;
    --allow-version-mismatch) ALLOW_MISMATCH=1; shift ;;
    --force) FORCE=1; shift ;;
    --verify) VERIFY=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) printf 'release-cli: unknown argument: %s (see --help)\n' "$1" >&2; exit 2 ;;
  esac
done

case "$BASE_URL" in
  http://*|https://*) ;;
  *) die "--base-url must start with http:// or https:// (got '$BASE_URL')" ;;
esac
BASE_URL="${BASE_URL%/}"

command -v python3 >/dev/null 2>&1 || die "python3 is required (3.9+)"
command -v uv >/dev/null 2>&1 || die "uv not found. Install it first:  curl -LsSf https://astral.sh/uv/install.sh | sh"

# ---------------------------------------------------------------------------
# --verify: assert what is actually LIVE, instead of trusting that "the build
# succeeded" means "users can install it".
#
# History: the release dir was built and checksummed correctly for 0.4.0 and
# 0.4.1, but the rsync in the summary template was never run, so the live
# channel kept advertising 0.3.1 while /dl/ served the SPA fallback for every
# artifact (HTTP 200 + 2611B of HTML). Nothing failed loudly -- `curl -f` was
# happy -- until a user hit a sha256 mismatch on install.
# ---------------------------------------------------------------------------
http_code() { # url -> status code, "000" when the host is unreachable
  curl -sS -o /dev/null -m 20 -w '%{http_code}' "$1" 2>/dev/null || printf '000'
}

http_ct() { # url -> content-type
  curl -sS -o /dev/null -m 20 -w '%{content_type}' "$1" 2>/dev/null || printf '(none)'
}

verify_live() {
  local want="$1" failures=0 live_json live_ver live_sha live_url

  step "verify live channel ($BASE_URL)"

  live_json="$(curl -fsSL -m 20 "$BASE_URL/latest.json" 2>/dev/null || true)"
  if [[ -z "$live_json" ]]; then
    printf '  FAIL  %s/latest.json is not reachable or not JSON\n' "$BASE_URL" >&2
    return 1
  fi

  local parsed
  if ! parsed="$(printf '%s' "$live_json" | python3 -c '
import json, sys
from urllib.parse import urljoin

base = sys.argv[1]
d = json.load(sys.stdin)
if d.get("schema") != 1:
    raise SystemExit("not schema 1")
b = d["bundles"]["universal"]
url, sha = b["url"], b["sha256"]
version = str(d["version"])
if url.startswith(("http://", "https://")):
    candidates = [url]
else:
    base_root = base.rstrip("/") + "/"
    candidates = []
    if version:
        candidates.append(urljoin(base_root, f"dl/{version}/{url}"))
    candidates.append(urljoin(base_root, url))
    seen = set()
    candidates = [c for c in candidates if not (c in seen or seen.add(c))]
print(version, sha, url)
print("\n".join(candidates))
' "$BASE_URL" 2>/dev/null)"; then
    printf '  FAIL  live latest.json is not a schema-1 manifest\n' >&2
    return 1
  fi
  read -r live_ver live_sha live_url <<< "$(printf '%s\n' "$parsed" | sed -n '1p')"
  printf '  live version : %s\n' "$live_ver"
  printf '  live bundle  : %s\n' "$live_url"

  # 1) version the channel advertises
  if [[ -n "$want" ]]; then
    if [[ "$live_ver" == "$want" ]]; then
      printf '  ok    live version == %s\n' "$want"
    else
      printf '  FAIL  live version is %s, expected %s -> upload the release dir first\n' \
        "$live_ver" "$want" >&2
      failures=$((failures + 1))
    fi
  fi

  # 2) the artifact the manifest advertises must really be there, byte-identical.
  #    The manifest url is relative to the release base, so resolve it the same
  #    way install-cli.sh does: <base>/dl/<version>/<url> first, then flat
  #    <base>/<url>. The first URL that actually downloads is the one whose
  #    sha256 must match (same trust model as the installer).
  local candidate_lines candidate found=0 got bytes
  candidate_lines="$(printf '%s\n' "$parsed" | sed '1d')"
  local tmp
  tmp="$(mktemp -d)"
  while IFS= read -r candidate; do
    [[ -z "$candidate" ]] && continue
    if curl -fsSL -m 120 -o "$tmp/bundle" "$candidate" 2>/dev/null; then
      found=1
      got="$(sha256_of "$tmp/bundle")"
      bytes="$(file_bytes "$tmp/bundle")"
      if [[ "$got" == "$live_sha" ]]; then
        printf '  ok    %s matches its sha256 (%s B)\n' "$candidate" "$bytes"
      else
        printf '  FAIL  %s sha256 is %s, manifest says %s\n' \
          "$candidate" "${got:0:16}…" "${live_sha:0:16}…" >&2
        printf '        (a %s B body usually means the SPA fallback answered instead)\n' "$bytes" >&2
        failures=$((failures + 1))
      fi
      break
    fi
  done <<<"$candidate_lines"
  if [[ "$found" == "0" ]]; then
    printf '  FAIL  %s cannot be downloaded\n' "$live_url" >&2
    failures=$((failures + 1))
  fi
  rm -rf "$tmp"

  # 3) a missing artifact must be a 404, not a 200 + HTML. This is the guard
  #    whose absence kept every monitor green while installs failed.
  local missing="$BASE_URL/dl/nini-verify-$$-does-not-exist.tar.gz"
  local code
  code="$(http_code "$missing")"
  if [[ "$code" == "404" ]]; then
    printf '  ok    missing path under /dl/ returns 404\n'
  else
    printf '  FAIL  missing path under /dl/ returns %s (want 404) -- the SPA fallback\n' "$code" >&2
    printf '        is swallowing it; add `location /dl/ { try_files $uri =404; }`\n' >&2
    printf '        to the production vhost (see deploy/nginx/nini-flygpt.conf)\n' >&2
    failures=$((failures + 1))
  fi

  # 4) the channel pointers must be served as themselves, not as the app shell
  local ptr
  for ptr in install.sh SHA256SUMS; do
    code="$(http_code "$BASE_URL/$ptr")"
    local ct
    ct="$(http_ct "$BASE_URL/$ptr")"
    if [[ "$code" == "200" && "$ct" != text/html* ]]; then
      printf '  ok    /%s is %s\n' "$ptr" "$ct"
    else
      printf '  FAIL  /%s -> %s %s (want 200 + non-HTML)\n' "$ptr" "$code" "$ct" >&2
      failures=$((failures + 1))
    fi
  done

  if ((failures > 0)); then
    printf '\n  %d check(s) failed\n' "$failures" >&2
    return 1
  fi
  printf '  all live checks passed\n'
}

sha256_of() { # file -> hex digest, sha256sum on Linux / shasum on macOS
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    die "need sha256sum (Linux) or shasum (macOS) to hash files"
  fi
}

file_bytes() { wc -c <"$1" | tr -d ' \t\n'; }

toplevel_version() { # pyproject path -> version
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

requires_python() {
  python3 - "$1" <<'PY'
import re
import sys

text = open(sys.argv[1], encoding="utf-8").read()
match = re.search(r'(?m)^requires-python\s*=\s*"([^"]+)"', text)
print(match.group(1) if match else ">=3.12")
PY
}

# --- resolve version ------------------------------------------------------
PYPROJECT="$ROOT/apps/nini-cli/pyproject.toml"
[[ -f "$PYPROJECT" ]] || die "missing $PYPROJECT (single source of truth for the version)"
PY_VERSION="$(toplevel_version "$PYPROJECT")"
REQUIRES_PYTHON="$(requires_python "$PYPROJECT")"

if [[ -z "$VERSION" ]]; then
  VERSION="$PY_VERSION"
fi

if [[ "$VERIFY" = "1" ]]; then
  # --verify only reads the live channel: no build, no `uv`, no toolchain.
  # It is deliberately NOT subject to the pyproject version check below --
  # "what is live at 0.3.1?" is a legitimate question even when the working
  # tree is at 0.4.1.
  command -v curl >/dev/null 2>&1 || die "curl is required for --verify"
  verify_live "$VERSION" || exit 1
  exit 0
fi

if [[ "$VERSION" != "$PY_VERSION" && "$ALLOW_MISMATCH" = "0" ]]; then
  die "version mismatch: --version $VERSION but apps/nini-cli/pyproject.toml says $PY_VERSION.
       bump apps/nini-cli/pyproject.toml (and scripts/release.sh) first, or pass
       --allow-version-mismatch if you really mean to relabel a build."
fi

[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+ ]] || die "version '$VERSION' does not look like X.Y.Z"

OUT="${OUT:-$ROOT/dist/release/$VERSION}"
case "$OUT" in
  /*) ;;
  *) OUT="$ROOT/$OUT" ;;
esac

step "nini CLI release $VERSION"
printf 'root          : %s\n' "$ROOT"
printf 'version       : %s (from apps/nini-cli/pyproject.toml)\n' "$VERSION"
printf 'requires      : %s\n' "$REQUIRES_PYTHON"
printf 'output        : %s\n' "$OUT"
printf 'base url      : %s\n' "$BASE_URL"
printf 'packages      : %s\n' "${PACKAGES[*]}"

# --- build ----------------------------------------------------------------
step "build wheels"
BUILD_DIR="$(mktemp -d "${TMPDIR:-/tmp}/nini-release.XXXXXX")"
OUT_TMP=""
cleanup() {
  rm -rf "$BUILD_DIR"
  [[ -n "$OUT_TMP" && -d "$OUT_TMP" ]] && rm -rf "$OUT_TMP"
  return 0
}
trap cleanup EXIT

uv build --all-packages --out-dir "$BUILD_DIR" >/dev/null || die "uv build failed"
printf 'built %s files into a temp dir\n' "$(ls -1 "$BUILD_DIR" | wc -l | tr -d ' ')"

# --- select the packages we publish ---------------------------------------
step "collect release packages"
if [[ -d "$OUT" && -n "$(ls -A "$OUT" 2>/dev/null)" && ! -f "$OUT/latest.json" && "$FORCE" = "0" ]]; then
  die "$OUT exists and does not look like a previous release; pass --force to overwrite"
fi
rm -rf "$OUT"
mkdir -p "$OUT/dl"

MISSING=""
DIST_FILES=() # relative to $OUT
for pkg in "${PACKAGES[@]}"; do
  norm="${pkg//-/_}"
  got=0
  for src in "$BUILD_DIR/$norm"-*.whl "$BUILD_DIR/$norm"-*.tar.gz; do
    [[ -f "$src" ]] || continue
    base="$(basename "$src")"
    # dist-version-... ; wheel names normalise '-' to '_' so the first '-' ends the name
    file_version="${base#*-}"
    file_version="${file_version%%-*}"
    file_version="${file_version%.tar.gz}"
    if [[ "$file_version" != "$VERSION" && "$ALLOW_MISMATCH" = "0" ]]; then
      die "$base carries version $file_version, expected $VERSION"
    fi
    cp "$src" "$OUT/dl/$base"
    DIST_FILES+=("dl/$base")
    got=1
  done
  if [[ "$got" = "0" ]]; then
    MISSING="$MISSING $pkg"
  else
    printf '  + %-14s %s\n' "$pkg" "$(ls -1 "$OUT/dl/$norm"-* | xargs -n1 basename | tr '\n' ' ')"
  fi
done
[[ -z "$MISSING" ]] || die "no wheel/sdist produced for:$MISSING"
[[ -f "$OUT/dl/nini-$VERSION-py3-none-any.whl" ]] || die "the user-facing 'nini' wheel is missing from the build"

# --- offline bundle -------------------------------------------------------
step "offline bundle"
BUNDLE_NAME="nini-$VERSION-bundle.tar.gz"
BUNDLE_REL="dl/$BUNDLE_NAME"
# Flat archive (no top-level directory) so `tar -xzf` in a temp dir yields the
# wheels directly, which is what install-cli.sh expects.
(cd "$OUT/dl" && tar -czf "$OUT/$BUNDLE_REL" ./*.whl)
BUNDLE_SHA="$(sha256_of "$OUT/$BUNDLE_REL")"
BUNDLE_BYTES="$(file_bytes "$OUT/$BUNDLE_REL")"
printf '  %s  %s bytes\n' "$BUNDLE_REL" "$BUNDLE_BYTES"

# --- install.sh copy ------------------------------------------------------
step "installer"
cp "$ROOT/scripts/install-cli.sh" "$OUT/install.sh"
chmod +x "$OUT/install.sh"
printf '  install.sh (copy of scripts/install-cli.sh)\n'

# --- manifest -------------------------------------------------------------
step "latest.json"

# TSV: name \t version \t kind \t file(rel to release dir) \t sha256 \t bytes
PKG_TSV="$BUILD_DIR/.packages.tsv"
: >"$PKG_TSV"
for rel in "${DIST_FILES[@]}"; do
  base="$(basename "$rel")"
  case "$base" in
    *.whl) kind="wheel" ;;
    *.tar.gz) kind="sdist" ;;
    *) kind="file" ;;
  esac
  pkg_norm="${base%%-*}"        # nini_cli
  declared="${pkg_norm//_/-}"   # nini-cli
  fver="${base#*-}"
  fver="${fver%%-*}"
  fver="${fver%.tar.gz}"
  printf '%s\t%s\t%s\t%s\t%s\t%s\n' \
    "$declared" "$fver" "$kind" "$rel" "$(sha256_of "$OUT/$rel")" "$(file_bytes "$OUT/$rel")" \
    >>"$PKG_TSV"
done

RELEASED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
python3 - "$OUT/latest.json" "$VERSION" "$REQUIRES_PYTHON" "$RELEASED_AT" \
  "$BUNDLE_REL" "$BUNDLE_SHA" "$BUNDLE_BYTES" "$PKG_TSV" <<'PY'
import json
import sys

(
    out_path,
    version,
    requires_python,
    released_at,
    bundle_rel,
    bundle_sha,
    bundle_bytes,
    tsv_path,
) = sys.argv[1:9]

packages = []
with open(tsv_path, encoding="utf-8") as handle:
    for line in handle:
        line = line.rstrip("\n")
        if not line:
            continue
        name, pkg_version, kind, rel, sha, size = line.split("\t")
        packages.append(
            {
                "name": name,
                "version": pkg_version,
                "kind": kind,
                "file": rel,
                "sha256": sha,
                "bytes": int(size),
            }
        )

packages.sort(key=lambda item: (item["name"], 0 if item["kind"] == "wheel" else 1))

manifest = {
    "schema": 1,
    "name": "nini",
    "version": version,
    "requires_python": requires_python,
    "released_at": released_at,
    # Both `bundles.universal.url` and `packages[].file` are RELATIVE TO THE
    # RELEASE BASE URL (`--from-url`), never relative to the manifest file.
    # install-cli.sh resolves them against the base URL, which keeps the same
    # manifest copy valid at `<base>/latest.json` and `<base>/dl/<ver>/latest.json`.
    "bundles": {
        "universal": {
            "url": bundle_rel,
            "sha256": bundle_sha,
            "bytes": int(bundle_bytes),
        }
    },
    "packages": packages,
}

with open(out_path, "w", encoding="utf-8") as handle:
    json.dump(manifest, handle, indent=2, ensure_ascii=False)
    handle.write("\n")
print(f"  wrote {out_path} ({len(packages)} package entries)")
PY

# --- checksums ------------------------------------------------------------
step "SHA256SUMS"
SUMS_TMP="$BUILD_DIR/.SHA256SUMS"
: >"$SUMS_TMP"
for rel in "${DIST_FILES[@]}" "$BUNDLE_REL" "install.sh" "latest.json"; do
  printf '%s  %s\n' "$(sha256_of "$OUT/$rel")" "$rel" >>"$SUMS_TMP"
done
mv "$SUMS_TMP" "$OUT/SHA256SUMS"

if command -v sha256sum >/dev/null 2>&1; then
  (cd "$OUT" && sha256sum -c SHA256SUMS >/dev/null) || die "SHA256SUMS self-check failed"
else
  (cd "$OUT" && shasum -a 256 -c SHA256SUMS >/dev/null) || die "SHA256SUMS self-check failed"
fi
printf '  %s files verified\n' "$(wc -l <"$OUT/SHA256SUMS" | tr -d ' ')"

# --- summary --------------------------------------------------------------
step "release dir"
( cd "$OUT" && find . -type f | LC_ALL=C sort | sed 's/^\.\//  /' )

step "upload (template only — nothing was uploaded)"
cat <<EOF
# 1. versioned payload
rsync -av --delete "$OUT/" "deploy@nini-host:/opt/nini/web/dl/$VERSION/"

# 2. channel pointers (root of the static site)
rsync -av "$OUT/latest.json" "deploy@nini-host:/opt/nini/web/latest.json"
rsync -av "$OUT/install.sh"  "deploy@nini-host:/opt/nini/web/install.sh"

# 3. verify what you just published
curl -fsSL $BASE_URL/latest.json | head -20
curl -fsSL $BASE_URL/dl/$VERSION/SHA256SUMS | head -3
curl -fsSL $BASE_URL/install.sh | sha256sum   # compare with SHA256SUMS

# 4. users then install with
#    curl -fsSL $BASE_URL/install.sh | bash -s -- --from-url $BASE_URL
EOF

step "done"
printf 'version: %s\n' "$VERSION"
printf 'dir    : %s\n' "$OUT"
printf 'install: %s/scripts/install-cli.sh --from-url %s --version %s\n' "$ROOT" "$BASE_URL" "$VERSION"

# The build is not the release: a dir that was built but never uploaded leaves
# the live channel advertising an older version, and the only person who finds
# out is the user who cannot install. Nag loudly, then offer the one command
# that answers the question.
printf '\nnext: upload %s to %s (see docs/RELEASE.md), then:\n' "$OUT" "$BASE_URL"
printf '        %s --verify\n' "${BASH_SOURCE[0]}"
step "live channel (informational, not a failure)"
verify_live "" || printf '\n  ^ expected until the upload happens\n' >&2
