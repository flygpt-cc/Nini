#!/bin/sh
# check-primary-checkout.sh — 主 checkout 防「漂在分支之外」自检（T868）
#
# 背景：仓库根 worktree（primary checkout）经常停在 detached HEAD。
# 在 detached HEAD 上误提交，提交会不属于任何分支：git branch --contains 查不到，
# 只能靠 reflog 找回，而 reflog 会过期（默认 unreachable 30 天 / 再 2 周后 gc 掉），
# 过期后就是彻底丢失。主 checkout 只允许处于两种状态之一：
#   1) 在某个分支上（最好是 main）；或
#   2) detached，但恰好落在基线提交上（默认 main），且没有独立提交、不落后。
#
# 用法：
#   scripts/check-primary-checkout.sh                 # 默认基线 main (T926)
#   BASELINE_REF=origin/main scripts/check-primary-checkout.sh
#   PRIMARY_CHECKOUT=/Users/jerry/nini scripts/check-primary-checkout.sh
#   已接入 `make audit`（`make check-primary-checkout` 可单独调用）
#
# 为什么默认基线是 main 而不是 origin/main（T926）：本仓经常出现「本地 main
# 领先 origin/main」（合入后未推送），这时以 origin/main 为基线 → 主 checkout
# 落后也不报，假绿灯；本地分支 main 才是「最新」的定义（保留 BASELINE_REF 覆盖）。
#
# 退出码：0 = 正常；1 = 发现问题（漂提交 / 落后基线）；2 = 环境或用法错误
#
# 设计说明（为什么不用 pre-commit hook）：
#   .git/hooks 由所有 worktree 共享（git rev-parse --git-path hooks 在 t761 里
#   也解析到 <primary>/.git/hooks），加 pre-commit 会拦到 t761 的合并与提交。
#   因此这里做成「显式调用的自检脚本」，不挂 hook。

set -u

BASELINE_REF="${BASELINE_REF:-main}"
EXIT_OK=0
EXIT_FAIL=1
EXIT_ENV=2

die() {
    printf 'check-primary-checkout: %s\n' "$1" >&2
    exit "$EXIT_ENV"
}

# --- 定位 primary checkout（git worktree list 的第一条永远是主 worktree） ---
if [ -n "${PRIMARY_CHECKOUT:-}" ]; then
    PRIMARY="$PRIMARY_CHECKOUT"
else
    PRIMARY=$(git worktree list --porcelain 2>/dev/null | sed -n '1s/^worktree //p')
fi
[ -n "${PRIMARY:-}" ] || die "无法定位主 checkout（不在 git 仓库里？）"
[ -d "$PRIMARY/.git" ] || [ -f "$PRIMARY/.git" ] || die "不是 git worktree: $PRIMARY"

git -C "$PRIMARY" rev-parse --git-dir >/dev/null 2>&1 || die "git 读不出 HEAD: $PRIMARY"

# --- 基线提交 ---
if ! BASE_SHA=$(git -C "$PRIMARY" rev-parse --verify --quiet "$BASELINE_REF"); then
    # 注意：bash 3.2 会把紧跟变量的全角字符吞噬进变量名，必须用 ${} 包住
    die "基线 ref 不存在: ${BASELINE_REF}(先 git fetch origin --prune?)"
fi

HEAD_SHA=$(git -C "$PRIMARY" rev-parse --verify HEAD 2>/dev/null) || die "HEAD 不可解析: $PRIMARY"
BRANCH=$(git -C "$PRIMARY" symbolic-ref --quiet --short HEAD 2>/dev/null || echo "")

printf 'primary checkout : %s\n' "$PRIMARY"
printf 'baseline         : %s (%s)\n' "$BASELINE_REF" "$(printf '%s' "$BASE_SHA" | cut -c1-9)"
printf 'HEAD             : %s\n' "$(printf '%s' "$HEAD_SHA" | cut -c1-9)"
if [ -n "$BRANCH" ]; then
    printf 'state            : on branch %s\n' "$BRANCH"
else
    printf 'state            : detached HEAD\n'
fi

rc=$EXIT_OK

# --- 检查 1：漂在外面的提交（可达 HEAD，但任何分支/远程都不含它） ---
DRIFT=$(git -C "$PRIMARY" rev-list --count HEAD --not --branches --remotes 2>/dev/null || echo "?")
printf 'unreachable from any branch/remote : %s\n' "$DRIFT"
if [ "$DRIFT" != "0" ]; then
    printf '\n[FAIL] 主 checkout 上有 %s 个提交不属于任何分支/远程 —— 这是「漂在外面」的误提交。\n' "$DRIFT" >&2
    git -C "$PRIMARY" log --oneline HEAD --not --branches --remotes | sed 's/^/       /' >&2
    printf '       reflog 找回：git -C %s reflog | grep <sha>\n' "$PRIMARY" >&2
    printf '       落地方式  ：git -C %s branch recover-<date> <sha>\n' "$PRIMARY" >&2
    rc=$EXIT_FAIL
fi

# --- 检查 2：落后基线（detached 停在老提交上 = 下游 diff/合并会出错） ---
BEHIND=$(git -C "$PRIMARY" rev-list --count "HEAD..$BASELINE_REF" 2>/dev/null || echo "?")
printf 'behind %-24s : %s\n' "$BASELINE_REF" "$BEHIND"
if [ "$BEHIND" != "0" ]; then
    if [ -n "$BRANCH" ]; then
        printf '\n[WARN] 在分支 %s 上，落后 %s %s 个提交（分支上正常，记得同步）。\n' \
            "$BRANCH" "$BASELINE_REF" "$BEHIND" >&2
    else
        printf '\n[FAIL] 主 checkout detached 且落后 %s %s 个提交。\n' "$BASELINE_REF" "$BEHIND" >&2
        printf '       修复：git -C %s fetch origin --prune && git -C %s checkout --detach %s\n' \
            "$PRIMARY" "$PRIMARY" "$BASELINE_REF" >&2
        rc=$EXIT_FAIL
    fi
fi

# --- 检查 3（提示性，不算失败）：工作区是否干净 ---
DIRTY=$(git -C "$PRIMARY" status --porcelain 2>/dev/null | wc -l | tr -d ' ')
printf 'dirty files                        : %s\n' "$DIRTY"
if [ "$DIRTY" != "0" ]; then
    printf '[INFO] 主 checkout 有未提交改动，注意别在 detached HEAD 上 commit。\n' >&2
fi

if [ "$rc" -eq "$EXIT_OK" ]; then
    printf '\nOK: 主 checkout 状态安全（不漂、不落后基线）。\n'
else
    printf '\nFAIL: 主 checkout 状态不安全，见上方提示。\n' >&2
fi
exit "$rc"
