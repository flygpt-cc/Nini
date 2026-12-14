#!/usr/bin/env bash
# publish-pypi.sh — build PyPI-ready wheels for the Nini packages and (optionally) upload them.
#
#   ./scripts/publish-pypi.sh --dry-run            # build + twine check + install into a throwaway venv
#   ./scripts/publish-pypi.sh --upload             # build + twine check + uv publish (needs a token)
#   ./scripts/publish-pypi.sh --version 0.1.1      # bump every pyproject first, then build
#   ./scripts/publish-pypi.sh --build-only --out-dir dist/pypi/0.1.0   # CI: packaging only
#
# Flags
#   --dry-run | --upload | --build-only   what to do after building (default: --dry-run)
#   --version X.Y.Z    run scripts/bump-version.py first (no-op if already there)
#   --out-dir DIR      where to write dists + latest.json/SHA256SUMS/install.sh
#   --smoke            force the throwaway-venv install test (on for --dry-run)
#   --skip-smoke       skip it (always skipped for --build-only unless forced)
#   --publish-url URL  upload target (test.pypi.org while rehearsing)
#   --keep-staging     keep the temp staging tree for inspection
#
# Why a staging directory
# -----------------------
# Workspace members depend on each other by *name* (`nini-core`) and resolve
# that name through `[tool.uv.sources]`. A wheel built straight from the
# workspace therefore declares a bare `Requires-Dist: nini-core`, which PyPI
# cannot satisfy (the name is unclaimed / the dependency would float). This
# script copies each package into a temp staging tree, pins every internal
# dependency to `==<version>` and deletes `[tool.uv.sources]`, then builds
# there. The workspace files themselves are never touched.
#
# Upload order is the dependency order:
#   nini-protocol -> nini-core -> nini-client -> nini-adapter
#   -> nini-service -> nini-relay -> nini-acp-bridge -> nini-cli
#   -> nini-computer-use -> nini
# A failure stops the run and prints exactly which distributions already went up
# (never a silent half-publish).
#
# Exit codes: 0 ok, 1 build/check/publish failure, 2 usage error.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

# Publish order == dependency order. `nini` last: it depends on cli + service
# (plus computer-use on macOS).
PACKAGES=(
  nini-protocol
  nini-core
  nini-client
  nini-adapter
  nini-service
  nini-relay
  nini-acp-bridge
  nini-cli
  nini-computer-use
  nini
)

MODE="dry-run"        # dry-run | upload | build-only
VERSION=""
OUT_DIR=""
KEEP_STAGING=0
SMOKE=""              # auto: on for dry-run, off for build-only
PUBLISH_URL=""
MARKER=".nini-pypi-dist"

usage() { sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//' | sed '$d'; }
die() { printf 'publish-pypi: %s\n' "$*" >&2; exit 1; }
usage_die() { printf 'publish-pypi: %s (see --help)\n' "$*" >&2; exit 2; }
step() { printf '\n== %s ==\n' "$*"; }
note() { printf '  %s\n' "$*"; }

pkg_dir() {
  case "$1" in
    nini-protocol) echo "packages/nini-protocol" ;;
    nini-core) echo "packages/nini-core" ;;
    nini-client) echo "packages/nini-client" ;;
    nini-adapter) echo "packages/nini-adapter" ;;
    nini-service) echo "apps/nini-service" ;;
    nini-relay) echo "apps/nini-relay" ;;
    nini-acp-bridge) echo "packages/nini-acp-bridge" ;;
    nini-cli) echo "apps/nini-cli" ;;
    nini-computer-use) echo "apps/nini-computer-use" ;;
    nini) echo "apps/nini" ;;
    *) die "unknown package '$1'" ;;
  esac
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) MODE="dry-run"; shift ;;
    --upload) MODE="upload"; shift ;;
    --build-only) MODE="build-only"; shift ;;
    --version=*) VERSION="${1#*=}"; shift ;;
    --version) VERSION="${2:-}"; shift 2 ;;
    --out-dir=*) OUT_DIR="${1#*=}"; shift ;;
    --out-dir) OUT_DIR="${2:-}"; shift 2 ;;
    --publish-url=*) PUBLISH_URL="${1#*=}"; shift ;;
    --publish-url) PUBLISH_URL="${2:-}"; shift 2 ;;
    --smoke) SMOKE=1; shift ;;
    --skip-smoke) SMOKE=0; shift ;;
    --keep-staging) KEEP_STAGING=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) usage_die "unknown argument: $1" ;;
  esac
done

[[ -n "$SMOKE" ]] || { [[ "$MODE" == "dry-run" ]] && SMOKE=1 || SMOKE=0; }
[[ -n "$VERSION" && ! "$VERSION" =~ ^v?[0-9]+\.[0-9]+\.[0-9]+ ]] && usage_die "--version must look like X.Y.Z"

command -v uv >/dev/null 2>&1 || die "uv not found (curl -LsSf https://astral.sh/uv/install.sh | sh)"
command -v python3 >/dev/null 2>&1 || die "python3 not found"

# The build steps parse pyproject.toml with `tomllib` (3.11+). macOS ships 3.9
# as `python3`, and a silent ImportError there copies *nothing* into the staging
# tree — which produced metadata-only wheels on PyPI (0.1.0 and 0.4.1). Pick an
# interpreter that can actually read the file, and fail loudly if none can.
PY="${NINI_PUBLISH_PYTHON:-}"
if [[ -z "$PY" ]]; then
  for candidate in python3.13 python3.12 python3.11 python3; do
    if command -v "$candidate" >/dev/null 2>&1 && "$candidate" -c 'import tomllib' >/dev/null 2>&1; then
      PY="$candidate"
      break
    fi
  done
fi
[[ -n "$PY" ]] || die "no Python with tomllib (3.11+); set NINI_PUBLISH_PYTHON=/path/to/python3.12"
"$PY" -c 'import tomllib' >/dev/null 2>&1 || die "$PY cannot import tomllib"
note "python for build metadata: $PY ($("$PY" -V 2>&1))"


# --- optional version bump -------------------------------------------------
if [[ -n "$VERSION" ]]; then
  step "bump version to ${VERSION#v}"
  "$PY" scripts/bump-version.py "${VERSION#v}"
fi

PYPROJECT="apps/nini-cli/pyproject.toml"
[[ -f "$PYPROJECT" ]] || die "missing $PYPROJECT (single source of truth for the version)"
VERSION="$("$PY" - "$PYPROJECT" <<'PY'
import re, sys
text = open(sys.argv[1], encoding="utf-8").read()
m = re.search(r'(?m)^version\s*=\s*"([^"]+)"', text)
sys.exit("no [project].version") if not m else print(m.group(1))
PY
)"
REQUIRES_PYTHON="$("$PY" - "$PYPROJECT" <<'PY'
import re, sys
text = open(sys.argv[1], encoding="utf-8").read()
m = re.search(r'(?m)^requires-python\s*=\s*"([^"]+)"', text)
print(m.group(1) if m else ">=3.12")
PY
)"

OUT_DIR="${OUT_DIR:-dist/pypi/$VERSION}"
case "$OUT_DIR" in /*) ;; *) OUT_DIR="$ROOT/$OUT_DIR" ;; esac
if [[ -d "$OUT_DIR" && -n "$(ls -A "$OUT_DIR" 2>/dev/null)" && ! -f "$OUT_DIR/$MARKER" ]]; then
  die "$OUT_DIR is not empty and was not created by this script; pick another --out-dir or remove it"
fi

step "publish-pypi $VERSION (mode: $MODE)"
note "root      : $ROOT"
note "version   : $VERSION (from $PYPROJECT)"
note "requires  : $REQUIRES_PYTHON"
note "out dir   : $OUT_DIR"
note "packages  : ${PACKAGES[*]}"

# --- staging ---------------------------------------------------------------
STAGE="$(mktemp -d "${TMPDIR:-/tmp}/nini-pypi.XXXXXX")"
cleanup() {
  if [[ "$KEEP_STAGING" == "1" ]]; then
    printf 'staging kept: %s\n' "$STAGE" >&2
  else
    rm -rf "$STAGE"
  fi
}
trap cleanup EXIT

rm -rf "$OUT_DIR"
mkdir -p "$OUT_DIR"
: >"$OUT_DIR/$MARKER"

NAMES_JSON="$(printf '%s\n' "${PACKAGES[@]}" | python3 -c 'import json,sys; print(json.dumps(sys.stdin.read().split()))')"

step "stage packages (copy + pin internal deps + drop [tool.uv.sources])"
for pkg in "${PACKAGES[@]}"; do
  src="$(pkg_dir "$pkg")"
  dst="$STAGE/$pkg"
  [[ -f "$src/pyproject.toml" ]] || die "missing $src/pyproject.toml"
  mkdir -p "$dst"
  cp "$src/pyproject.toml" "$dst/pyproject.toml"
  # Only ship what the wheel target declares (keeps sdists free of tests/caches).
  while IFS= read -r rel; do
    [[ -n "$rel" ]] || continue
    [[ -e "$src/$rel" ]] || die "$src/pyproject.toml lists '$rel' but it does not exist"
    mkdir -p "$dst/$(dirname "$rel")"
    cp -R "$src/$rel" "$dst/$rel"
  done < <("$PY" - "$src/pyproject.toml" <<'PY'
import sys
try:
    import tomllib
except ModuleNotFoundError:  # pragma: no cover
    import tomli as tomllib  # type: ignore
data = tomllib.load(open(sys.argv[1], "rb"))
wheel = data.get("tool", {}).get("hatch", {}).get("build", {}).get("targets", {}).get("wheel", {})
for rel in wheel.get("packages", []) or []:
    print(rel)
# force-include sources must exist in the staged project root too (they are
# copied verbatim so the wheel build can re-map them, e.g. native/main.swift).
for rel in (wheel.get("force-include") or {}).keys():
    print(rel)
PY
)
  # readme + license must exist inside the staged project root
  for meta in README.md README.pypi.md LICENSE LICENSE.md; do
    [[ -f "$src/$meta" ]] && cp "$src/$meta" "$dst/$meta"
  done
  [[ -f "$ROOT/LICENSE" ]] && cp "$ROOT/LICENSE" "$dst/LICENSE"

  "$PY" - "$dst/pyproject.toml" "$VERSION" "$NAMES_JSON" <<'PY'
import json
import re
import sys

path, version, names_json = sys.argv[1], sys.argv[2], sys.argv[3]
names = json.loads(names_json)
original = open(path, encoding="utf-8").read()

# 1. drop [tool.uv.sources] (workspace resolution must not survive into the sdist)
kept, skipping = [], False
for line in original.splitlines(keepends=True):
    stripped = line.strip()
    if stripped.startswith("[") and stripped.endswith("]"):
        skipping = stripped == "[tool.uv.sources]"
    if not skipping:
        kept.append(line)
text = "".join(kept)

# 2. pin internal deps inside [project...] tables: "nini-core" -> "nini-core==0.1.0"
#    Only dependency *array* entries are rewritten, never `name = "nini-core"`.
def pin(line: str) -> str:
    for name in names:
        # Env-marker form: "nini-computer-use; sys_platform == 'darwin'". The
        # marker sits before the closing quote, so the plain rule below never
        # sees it; pin just in front of the `;`.
        line = re.sub(
            r'(["\'])' + re.escape(name) + r'(\s*;)',
            lambda m, n=name: f"{m.group(1)}{n}=={version}{m.group(2)}",
            line,
        )
        # Plain dependency element: "nini-core" -> "nini-core==0.1.0".
        line = re.sub(
            r'(["\'])' + re.escape(name) + r'\1',
            lambda m, n=name: f"{m.group(1)}{n}=={version}{m.group(1)}",
            line,
        )
    return line


out_lines: list[str] = []
in_project = False
in_array = False
for line in text.splitlines(keepends=True):
    stripped = line.strip()
    if stripped.startswith("[") and stripped.endswith("]"):
        in_project = stripped == "[project]" or stripped.startswith("[project.")
        in_array = False
        out_lines.append(line)
        continue
    if not in_project:
        out_lines.append(line)
        continue
    if in_array:
        out_lines.append(pin(line))
        if re.match(r"^\]", stripped):
            in_array = False
        continue
    opened = re.match(r"^[A-Za-z0-9_.\-]+\s*=\s*\[(.*)$", stripped)
    if opened:
        out_lines.append(pin(line))
        in_array = not re.search(r"\]\s*$", opened.group(1))
        continue
    out_lines.append(line)
text = "".join(out_lines)

if "tool.uv.sources" in text:
    sys.exit(f"{path}: [tool.uv.sources] survived the rewrite")
for name in names:
    bare_element = re.search(r'(?m)^\s*"' + re.escape(name) + r'",?\s*$', text)
    bare_inline = re.search(r'\[[^\]\n]*(["\'])' + re.escape(name) + r'\1', text)
    if bare_element or bare_inline:
        sys.exit(f"{path}: bare internal dependency {name!r} survived the rewrite")
open(path, "w", encoding="utf-8").write(text)
PY
  note "+ $pkg  ($src)"
done

step "build (uv build, sdist + wheel per package)"
BUILT=()
for pkg in "${PACKAGES[@]}"; do
  src="$(pkg_dir "$pkg")"
  uv build "$STAGE/$pkg" --out-dir "$OUT_DIR" >/dev/null
  count=0
  for file in "$OUT_DIR/${pkg//-/_}"-*.whl "$OUT_DIR/${pkg//-/_}"-*.tar.gz; do
    [[ -f "$file" ]] && { BUILT+=("$file"); count=$((count + 1)); }
  done
  [[ "$count" -eq 2 ]] || die "$pkg produced $count distributions (expected wheel + sdist)"
  # An empty wheel is still a *valid* wheel, so twine check cannot catch it —
  # that is exactly how metadata-only builds reached PyPI. Assert the module
  # directories the pyproject declares actually made it in (a meta package such
  # as `nini` declares none and is allowed to be metadata-only).
  "$PY" - "$OUT_DIR/${pkg//-/_}"-*.whl "$src/pyproject.toml" "$pkg" <<'PY'
import glob, sys, tomllib, zipfile
wheel, pyproject, pkg = sys.argv[1], sys.argv[2], sys.argv[3]
declared = (
    tomllib.load(open(pyproject, "rb"))
    .get("tool", {}).get("hatch", {}).get("build", {}).get("targets", {})
    .get("wheel", {}).get("packages", []) or []
)
path = glob.glob(wheel)[0]
names = zipfile.ZipFile(path).namelist()
if not declared:
    print(f"  {path.rsplit('/', 1)[-1]}: meta package (no modules declared)")
    raise SystemExit(0)
missing = [d for d in declared if f"{d}/__init__.py" not in names]
if missing:
    sys.exit(f"{path} is metadata-only: missing {', '.join(m + '/__init__.py' for m in missing)}")
print(f"  verified {path.rsplit('/', 1)[-1]}: {len(declared)} module(s), {len(names)} entries")
PY
  note "$pkg -> $(basename "$OUT_DIR/${pkg//-/_}"-*.whl) , $(basename "$OUT_DIR/${pkg//-/_}"-*.tar.gz)"
done
note "total: ${#BUILT[@]} distributions"

step "metadata conflict-marker check (dist artifacts)"
# T1070: README.md is copied verbatim into METADATA's Description and PKG-INFO,
# so a committed merge conflict becomes the package's public description. Check
# the built distributions, not just the source tree, before twine check/upload.
"$PY" packages/nini-acp-bridge/scripts/check_dist_metadata.py "$OUT_DIR"

step "twine check"
uv run --no-project --with twine twine check "${BUILT[@]}"

# --- dry-run smoke test ----------------------------------------------------
if [[ "$SMOKE" == "1" ]]; then
  step "smoke test: install the built dists into a throwaway venv"
  VENV="$STAGE/venv"
  uv venv --no-project --python 3.12 "$VENV" >/dev/null
  note "venv: $VENV"
  # All nini-* resolve from $OUT_DIR (--find-links); third-party deps come from
  # the configured index (the repo's uv.toml points at a reachable mirror).
  # --no-cache: the wheels in $OUT_DIR can be rebuilt in place (same version,
  # new bytes); without it uv may satisfy the requirement from its archive cache
  # and we'd validate a stale wheel.
  VIRTUAL_ENV="$VENV" uv pip install --quiet --no-cache --find-links "$OUT_DIR" "nini==$VERSION"
  # nini-relay and nini-computer-use are standalone (nothing depends on them on
  # every platform) — install them explicitly so every published distribution is
  # proven installable from the built dists.
  VIRTUAL_ENV="$VENV" uv pip install --quiet --no-cache --find-links "$OUT_DIR" "nini-relay==$VERSION" "nini-computer-use==$VERSION"
  note "installed: $(VIRTUAL_ENV="$VENV" uv pip list --format=freeze 2>/dev/null | grep -c '^nini') nini distributions"
  VIRTUAL_ENV="$VENV" uv pip list --format=freeze | grep '^nini' | sed 's/^/    /'

  note "\$ nini --version"
  "$VENV/bin/nini" --version | sed 's/^/    /'
  note "\$ nini --help (first lines)"
  "$VENV/bin/nini" --help 2>&1 | head -12 | sed 's/^/    /'
  note "\$ python -c 'import nini_core, nini_protocol, nini_client, nini_adapter, nini_service, nini_relay, nini_computer_use, nini_acp_bridge'"
  "$VENV/bin/python" - <<'PY' | sed 's/^/    /'
import nini_acp_bridge, nini_adapter, nini_client, nini_computer_use, nini_core, nini_protocol, nini_relay, nini_service

print("imports ok:", ", ".join(
    f"{m.__name__}={getattr(m, '__version__', 'n/a')}"
    for m in (nini_protocol, nini_core, nini_client, nini_adapter, nini_service, nini_relay, nini_computer_use, nini_acp_bridge)
))
PY
  for script in nini-service nini-relay nini-computer-use nini-acp-bridge; do
    [[ -x "$VENV/bin/$script" ]] && note "console script present: $script"
  done
fi

# --- release manifest (GitHub mirror / static-site layout) -----------------
step "release manifest (flat layout: dist files + install.sh + SHA256SUMS + latest.json)"
sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}';
  else shasum -a 256 "$1" | awk '{print $1}'; fi
}
BUNDLE="nini-$VERSION-bundle.tar.gz"
( cd "$OUT_DIR" && tar -czf "$BUNDLE" ./*.whl )
cp "$ROOT/scripts/install-cli.sh" "$OUT_DIR/install.sh"
chmod +x "$OUT_DIR/install.sh"
note "$BUNDLE ($(wc -c <"$OUT_DIR/$BUNDLE" | tr -d ' ') bytes), install.sh"

"$PY" - "$OUT_DIR" "$VERSION" "$REQUIRES_PYTHON" "$(sha256_of "$OUT_DIR/$BUNDLE")" <<'PY'
import datetime
import hashlib
import json
import sys
from pathlib import Path

out_dir, version, requires_python, bundle_sha = sys.argv[1:5]
out = Path(out_dir)

def sha(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()

packages = []
for path in sorted(out.iterdir()):
    if path.suffix == ".whl":
        kind = "wheel"
    elif path.name.endswith(".tar.gz") and "-bundle" not in path.name:
        kind = "sdist"
    else:
        continue
    name, _, rest = path.name.partition("-")
    packages.append(
        {
            "name": name.replace("_", "-"),
            "version": rest.split("-")[0],
            "kind": kind,
            "file": path.name,
            "sha256": sha(path),
            "bytes": path.stat().st_size,
        }
    )
packages.sort(key=lambda item: (item["name"], 0 if item["kind"] == "wheel" else 1))

manifest = {
    "schema": 1,
    "name": "nini",
    "version": version,
    "requires_python": requires_python,
    "released_at": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    "bundles": {
        "universal": {
            "url": f"nini-{version}-bundle.tar.gz",
            "sha256": bundle_sha,
            "bytes": (out / f"nini-{version}-bundle.tar.gz").stat().st_size,
        }
    },
    "packages": packages,
}
(out / "latest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
print(f"  latest.json: {len(packages)} package entries")
PY

( cd "$OUT_DIR" && for f in ./*.whl ./*.tar.gz install.sh latest.json; do
    printf '%s  %s\n' "$(sha256_of "$f")" "${f#./}"
  done > SHA256SUMS )
if command -v sha256sum >/dev/null 2>&1; then
  ( cd "$OUT_DIR" && sha256sum -c SHA256SUMS >/dev/null )
else
  ( cd "$OUT_DIR" && shasum -a 256 -c SHA256SUMS >/dev/null )
fi
note "SHA256SUMS: $(wc -l <"$OUT_DIR/SHA256SUMS" | tr -d ' ') files, self-check ok"

step "artifacts"
( cd "$OUT_DIR" && ls -1 *.whl *.tar.gz install.sh SHA256SUMS latest.json 2>/dev/null | sed 's/^/  /' )

# --- upload ---------------------------------------------------------------
if [[ "$MODE" == "upload" ]]; then
  step "upload to PyPI"
  TOKEN="${UV_PUBLISH_TOKEN:-}"
  if [[ -z "$TOKEN" ]] && [[ -f "$HOME/.pypirc" ]]; then
    # uv does not read ~/.pypirc on its own; lift the password out of it and
    # pass it as --token. `uv publish` otherwise guesses "trusted publishing"
    # and fails with "Trusted publishing failed" outside GitHub Actions.
    TOKEN="$("$PY" - <<'PY'
import configparser, pathlib
parser = configparser.ConfigParser()
parser.read(pathlib.Path.home() / ".pypirc")
print((parser.get("pypi", "password", fallback="") or "").strip())
PY
)"
    [[ -n "$TOKEN" ]] && note "no UV_PUBLISH_TOKEN; using the token from ~/.pypirc"
  fi
  if [[ -z "$TOKEN" ]]; then
    die "no credentials: set UV_PUBLISH_TOKEN (pypi-...) or write ~/.pypirc"
  fi

  CHECK_URL="${NINI_PUBLISH_CHECK_URL:-}"
  if [[ -z "$CHECK_URL" ]]; then
    if [[ "$PUBLISH_URL" == *test.pypi.org* ]]; then
      CHECK_URL="https://test.pypi.org/simple/"
    else
      CHECK_URL="https://pypi.org/simple/"
    fi
  fi

  UPLOADED=()
  for pkg in "${PACKAGES[@]}"; do
    norm="${pkg//-/_}"
    FILES=()
    for candidate in "$OUT_DIR/$norm"-*.whl "$OUT_DIR/$norm"-*.tar.gz; do
      [[ -f "$candidate" ]] && FILES+=("$candidate")
    done
    [[ "${#FILES[@]}" -gt 0 ]] || die "no distributions for $pkg in $OUT_DIR"
    args=(publish)
    # A token means "password auth"; never let uv try an OIDC exchange first.
    args+=(--token "$TOKEN" --trusted-publishing never)
    # Retrying after a partial upload must be idempotent: `--check-url` skips
    # files that already exist with the same hash instead of failing the run.
    args+=(--check-url "$CHECK_URL")
    [[ -n "$PUBLISH_URL" ]] && args+=(--publish-url "$PUBLISH_URL")
    note "$pkg: ${#FILES[@]} file(s)"
    if ! uv "${args[@]}" "${FILES[@]}"; then
      printf '\npublish-pypi: upload failed for %s\n' "$pkg" >&2
      printf 'already uploaded (do NOT retry these without a version bump): %s\n' \
        "${UPLOADED[*]:-<none>}" >&2
      printf 'remaining: %s\n' "$pkg" >&2
      exit 1
    fi
    UPLOADED+=("$pkg")
  done
  step "uploaded"
  printf '  %s\n' "${UPLOADED[@]}"
  cat <<'EOF'

PyPI cannot overwrite an existing version: if you need to fix a release, bump
the version (scripts/bump-version.py X.Y.Z) and publish again, or `yank` the
broken ones (https://pypi.org/manage/project/nini/releases/).

verify from a clean machine:
  pipx install nini && nini --version
  uv tool install nini && nini --version
EOF
  exit 0
fi

if [[ "$MODE" == "build-only" ]]; then
  step "build-only: no upload"
  note "dist ready in: $OUT_DIR"
else
  step "dry run complete (nothing uploaded)"
  cat <<EOF
next steps
  1. inspect the wheels:  unzip -p "$OUT_DIR"/nini_cli-*.whl '*/METADATA' | grep Requires-Dist
  2. upload for real:     UV_PUBLISH_TOKEN=pypi-... ./scripts/publish-pypi.sh --upload
  3. verify the install:  pipx install nini && nini --version
EOF
fi
