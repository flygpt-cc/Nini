/**
 * T1053 — 有意横向滚动的白名单，是**数据 + 证据**，不是一个没有守卫的开关。
 *
 * T1045 把 responsive 探针改成「谁在横向滚就报谁」之后，为了不吃掉设计如此
 * 的横滚，写了一句
 *
 *   const INTENTIONAL = 'pre, code, .code-block, .terminal, .terminal-panel, .diff-view, textarea, .md-table';
 *
 * 这条字符串是一条**单向的门**：把任何 class 写进去，对应的溢出就再也不报。
 * T1045 自己在提交信息里留了话：「`textarea` / `.code-block` / `.diff-view` /
 * `.md-table` 四项目前只是照 class 归纳，没有断言支持 —— 谁把真 bug 容器加入
 * 白名单就能刷绿」。本文件把那四句「照 class 归纳」换成必须成立的东西：
 *
 *   1. 每一项都要有 `reason`（为什么这里的横滚是设计）；
 *   2. 每一项都要有 `proof` —— 指向一条**真实存在的断言**（`PROOFS` 里的 id）：
 *      · 运行期：`scripts/e2e-responsive.mjs` 在浏览器里对被藏起来的那个元素
 *        执行同 id 的证明函数，**证明不过就不许藏**（元素照旧被报出来）；
 *      · 结构期：`scripts/responsive-allowlist.test.mjs` 用 CSS/源码断言把
 *        「内容比容器宽」的机制钉住（`white-space: pre`、`overflow-x: auto`…）。
 *   3. `NEVER_ALLOWLISTED` 是反向的硬约束：布局/页面级容器（`.settings-page`、
 *      `.main`、`.shell` …）**任何理由都不许进白名单** —— 它们正是真 bug 的
 *      落点（T1045 的 576 vs 390 就是 `.settings-page` 在横向滚）。
 *
 * 加一项白名单 = 同时加一条能被执行的证明；只有 class 名字没有证明的条目，
 * 运行期证明不了自己，等于没加。
 *
 * T1065 — 白名单规则（对所有条目生效）：
 *   **只允许「运行期会被用到」的条目**（选项 A）。「预防性条目」不进白名单：
 *   一个永远不会成为滚动块的 selector 不是保险，是免费刷绿开关 —— 代码块真正
 *   横向滚的是 `<pre>`（`pre` 更近，日志里永远是 `pre ← preformatted-scroll`），
 *   所以 `.code-block` 的外层包装条目已删除。以后若出现非 `pre` 的滚动子元素，
 *   先有运行期正控与证明，再把它加回来。
 */

/**
 * 证据登记表：id → 一句话断言（运行期/结构期用的都是同一个 id）。
 *
 * 运行期实现见 `e2e-responsive.mjs` 里 `PROOF_FNS`（必须同 id 一一对应，
 * `responsive-allowlist.test.mjs` 会检查两边不缺项）。
 */
export const PROOFS = {
  // 展示型容器（内容比容器宽）
  //
  // T1064: `table-scroll-on-narrow` and `diff-preformatted` used to have only a
  // structural CSS assertion (the mock never renders a markdown table / opens a
  // diff panel). They are now also exercised **at runtime** by DOM-injected
  // positive controls in `e2e-responsive.mjs`: a small overflowing `.md table`
  // and `.git-diff-body` are appended, the probe must hide each via the named
  // proof while the element really scrolls (`scrollWidth > clientWidth`), then
  // the fixture is removed. Do not put a structural-only proof next to these
  // without saying so.
  'preformatted-scroll': '容器与内容是 white-space: pre（不折行），且能滚到行尾（内容完整可达）',
  'diff-preformatted':
    '.git-diff-body 里的 .diff-lines/.diff-line 是 white-space: pre（整行不折行）且能滚到行尾',
  'table-scroll-on-narrow':
    '窄屏的 .md table 是 display:block + overflow-x:auto 的行内滚动块（列宽可超出容器）',
  // 输入控件（长 token 不折行）
  'textarea-reachable':
    '<textarea> 本身在横滚，且 scrollLeft 能到行尾（长 token 不被裁掉、不是 ellipsis 伪装）',
};

/**
 * 白名单本体。顺序无所谓；`selector` 会原样进 `closest()`，所以**只写真实
 * 存在的机制**（`.md-table` / `.diff-view` 这两项 T1045 写了、但仓库里没有
 * 任何组件渲染这两个 class —— 见报告「死条目」一节；死条目是免费的刷绿开关，
 * 已替换成真正在横滚的 `.md table` / `.git-diff-body`）。
 */
export const ALLOWED_HORIZONTAL_SCROLLERS = [
  {
    selector: 'pre',
    reason:
      '围栏/纯文本代码块不折行：长行只能靠横滚看全（`.md pre { overflow-x: auto }`，内容保持 white-space: pre）。',
    proof: 'preformatted-scroll',
  },
  {
    selector: 'textarea',
    reason:
      '输入框里的长 token（URL / 路径 / 一行代码）不该被折行改写；一旦它横滚，行尾必须滚得到（不能被 ellipsis/clip 假装）。',
    proof: 'textarea-reachable',
  },
  {
    selector: '.md table',
    reason:
      'GFM 宽表格在手机宽度按列横滚：`@media (max-width: 767px) .md table { display:block; overflow-x:auto }`（≥768 不滚）。',
    proof: 'table-scroll-on-narrow',
  },
  {
    selector: '.git-diff-body',
    reason:
      'diff 每行是 white-space: pre 的整行（`.diff-lines`），长行超出窗口时由这个容器横滚，行底色才不会被裁。',
    proof: 'diff-preformatted',
  },
];

/**
 * 反向清单：这些是**页面/布局级**容器，它们横向滚就是 bug 本身，任何
 * `reason` 都不许把它们洗白。T1045 抓到的真 bug（`.settings-page` 576 vs 390）
 * 就是这里的第一条。
 */
export const NEVER_ALLOWLISTED = [
  'html',
  'body',
  '.shell',
  '.main',
  '.chat-col',
  '.sessions',
  '.right-panel',
  '.settings-page',
  '.settings-content',
  '.settings-body',
  '.settings-layout',
  '.modal',
  '.md',
];

/** `closest()` 用的选择器串：**只**从上面那份数据生成（脚本里不许再手写一份）。 */
export function allowlistSelector(extra = []) {
  return [...ALLOWED_HORIZONTAL_SCROLLERS, ...extra].map((entry) => entry.selector).join(', ');
}

/**
 * 纯逻辑校验：形状 / 证明是否存在 / 重复 / 反向清单。
 * 测试与 e2e 启动时各跑一次；文件系统层面的「selector 真的在仓库里」由
 * `responsive-allowlist.test.mjs` 负责（那里能读源码）。
 */
export function validateAllowlist(entries = ALLOWED_HORIZONTAL_SCROLLERS) {
  const problems = [];
  if (!Array.isArray(entries) || entries.length === 0) {
    problems.push('白名单不能是空的（探针就没有形状可言了）');
    return problems;
  }
  const seen = new Set();
  for (const entry of entries) {
    const selector = String(entry?.selector ?? '').trim();
    const reason = String(entry?.reason ?? '').trim();
    const proof = String(entry?.proof ?? '').trim();
    if (!selector) {
      problems.push(`条目${proof ? `（${proof}）` : ''}缺 selector`);
      continue;
    }
    if (seen.has(selector)) problems.push(`selector 重复：${selector}`);
    seen.add(selector);
    // 理由必须说到点子上：太短的理由等于没写。
    if (reason.length < 16) {
      problems.push(
        `${selector} 的 reason 太短（${reason.length} 字）：必须写清「为什么这里的横滚是设计」`,
      );
    }
    if (!proof) {
      problems.push(`${selector} 没有 proof：白名单条目必须指一条存在的断言`);
    } else if (!Object.hasOwn(PROOFS, proof)) {
      problems.push(
        `${selector} 的 proof「${proof}」在 PROOFS 里找不到：证明不存在的条目不许进白名单`,
      );
    }
    const denied = NEVER_ALLOWLISTED.find(
      // 只比**主体**（选择器的最后一段）：`.md table` 的主体是 `table`（表格自
      // 己就是那个滚动块，这是设计），而 `.settings-page` 的主体就是页面本身。
      (blocked) =>
        selector
          .split(/[\s>+~]+/)
          .filter(Boolean)
          .pop() === blocked,
    );
    if (denied) {
      problems.push(
        `${selector} 命中反向清单（${denied}）：页面/布局级容器横滚就是 bug 本身，不许洗白`,
      );
    }
  }
  const unused = Object.keys(PROOFS).filter(
    (id) => !entries.some((entry) => String(entry?.proof ?? '').trim() === id),
  );
  if (unused.length > 0) {
    problems.push(
      `PROOFS 里有用不到的证明：${unused.join(', ')}（没挂到条目上的证明迟早被顺手借用）`,
    );
  }
  return problems;
}
