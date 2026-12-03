#!/usr/bin/env bash
# release-cli.sh — build an uploadable CLI release directory (nothing is uploaded).
#
#   ./scripts/release-cli.sh                          # -> dist/release/<version>/
#   ./scripts/release-cli.sh --version 0.1.1          # label must match pyproject
#   ./scripts/release-cli.sh --out /tmp/nini-rel       # custom output directory
#   ./scripts/release-cli.sh --base-url https://nini.flygpt.cc
#   ./scripts/release-cli.sh --force                  # reuse a non-release dir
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
#       └── ... (nini-cli / nini-service / nini-core / nini-client /
#                nini-protocol / nini-adapter / nini-relay, wheels + sdists)
#
# Exit codes: 0 ok, 1 build/packaging failure, 2 usage error.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

# Packages that ship to users. `nini` is the one-click app (it pulls in
# nini-cli + nini-service); the rest are its workspace dependencies, plus
# nini-relay for self-hosted relays. echo-agent / nini-computer-use are NOT
# part of the CLI release.
PACKAGES=(nini nini-cli nini-service nini-core nini-client nini-protocol nini-adapter nini-relay)

BASE_URL="https://nini.flygpt.cc"
VERSION=""
OUT=""
ALLOW_MISMATCH=0
FORCE=0

usage() {
  sed -n '2,29p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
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
elif [[ "$VERSION" != "$PY_VERSION" && "$ALLOW_MISMATCH" = "0" ]]; then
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
