#!/usr/bin/env bash
# 安装 Nini CLI 到独立 venv，并软链到 PATH。
#
#   ./scripts/install-cli.sh                 # 用当前仓库
#   ./scripts/install-cli.sh --from-git      # 自动 clone 到 ~/.nini/src/Nini
#   PREFIX=/usr/local ./scripts/install-cli.sh
#
# 依赖：uv（https://astral.sh/uv）+ Python 3.12（uv 会自动准备）
set -euo pipefail

REPO_URL="${NINI_REPO_URL:-https://github.com/xusai2014/Nini.git}"
SRC_DIR="${NINI_SRC:-$HOME/.nini/src/Nini}"
VENV_DIR="${NINI_CLI_VENV:-$HOME/.nini/cli}"
PREFIX="${PREFIX:-$HOME/.local/bin}"
FROM_GIT=0

for arg in "$@"; do
  case "$arg" in
    --from-git) FROM_GIT=1 ;;
    -h|--help) sed -n '2,9p' "$0"; exit 0 ;;
    *) echo "unknown argument: $arg" >&2; exit 2 ;;
  esac
done

command -v uv >/dev/null 2>&1 || {
  echo "uv not found. Install it first:  curl -LsSf https://astral.sh/uv/install.sh | sh" >&2
  exit 1
}

if [ "$FROM_GIT" = "1" ] || [ ! -f "./pyproject.toml" ]; then
  if [ -d "$SRC_DIR/.git" ]; then
    echo "→ updating $SRC_DIR"
    git -C "$SRC_DIR" pull --ff-only
  else
    echo "→ cloning $REPO_URL → $SRC_DIR"
    mkdir -p "$(dirname "$SRC_DIR")"
    git clone --depth 1 "$REPO_URL" "$SRC_DIR"
  fi
  cd "$SRC_DIR"
fi

echo "→ building wheels"
BUILD_DIR="$(mktemp -d)"
uv build --all-packages --out-dir "$BUILD_DIR" >/dev/null

echo "→ installing into $VENV_DIR"
# 只装一个 `nini` 发行版：它依赖 nini-cli + nini-service，
# 用户看到的是一个 app，`nini serve` 内部用同一个 venv 拉起守护进程；
# relay 只有自建中继时才需要，不预装。
rm -rf "$VENV_DIR"
uv venv --quiet --python 3.12 "$VENV_DIR"
uv pip install --quiet --python "$VENV_DIR/bin/python" --find-links "$BUILD_DIR" \
  nini
rm -rf "$BUILD_DIR"

mkdir -p "$PREFIX"
ln -sf "$VENV_DIR/bin/nini" "$PREFIX/nini"

echo
"$PREFIX/nini" --version || true
echo "installed: $PREFIX/nini"
case ":$PATH:" in
  *":$PREFIX:"*) ;;
  *) echo "note: $PREFIX is not on PATH. Add it:  export PATH=\"$PREFIX:\$PATH\"" ;;
esac
