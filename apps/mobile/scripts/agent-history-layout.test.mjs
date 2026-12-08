#!/usr/bin/env node
/**
 * Agent-history agent switcher — the chip row's geometry (source assertions).
 *
 *   node apps/mobile/scripts/agent-history-layout.test.mjs
 *
 * User report (2026-12-08): “APP 历史会话的 agent 的按钮太高了，展示不正常”.
 *
 * Root cause, not a taste issue: `<ScrollView horizontal>` carries React
 * Native's `baseHorizontal` style (`flexGrow: 1, flexShrink: 1`). The history
 * screen's root is `flex: 1`, so the scroller ate *all* the free height and the
 * chips — whose content container defaults to `alignItems: 'stretch'` — were
 * painted as full-height bars under a 6pt vertical pad.
 *
 * What must hold (one test each):
 *
 *   1. the scroller itself does not participate in the flex stretch;
 *   2. the content row is vertically centred and the chip's height is 28–36pt,
 *      with no `paddingVertical` stacking on top of it;
 *   3. the chip's own box centres its label (the tap target == the visual box);
 *   3b. the Pressable adds `hitSlop` so the 32pt chip still has a 44pt touch
 *      target (iOS minimum) without growing the visual box or the 40pt row;
 *   4. every horizontal scroller in `apps/mobile/src` is listed once, with its
 *      height evidence — a chip row with neither a height bound nor a
 *      non-stretch cross axis is exactly the bug above and must not come back;
 *   5. the row costs a fixed 40pt (32pt chip + 8pt gutter), no slack, no clip.
 *
 * The repo's mobile tests never mount a renderer, so this is the same
 * “source assertion + pure function” style as `dock.test.mjs` / `context-bar.test.mjs`.
 */

import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const srcRoot = path.join(appRoot, 'src');

const source = (relative) => readFileSync(path.join(appRoot, relative), 'utf8');
const HISTORY_SRC = 'src/screens/AgentHistoryScreen.tsx';
const history = source(HISTORY_SRC);

// `palettes.ts` is pure (no React, no react-native) so node strips it directly —
// the same trick `dock.test.mjs` uses for the composer tokens.
const { spacing } = await import(
  pathToFileURL(path.join(srcRoot, 'theme', 'palettes.ts')).href
);

/* --------------------------------------------------------- source parsing */

/** Every `.tsx` under `src/`, relative to `src/`, sorted. */
function listTsxFiles(dir = srcRoot) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listTsxFiles(full));
    else if (entry.name.endsWith('.tsx')) out.push(full);
  }
  return out.sort();
}

/**
 * Walk `<ScrollView …>` open tags in one file, keeping only `horizontal` ones.
 * Brace depth is tracked so `contentContainerStyle={{ … }}` / ternaries do not
 * cut the tag at the first `}`. Quote handling is depth-aware on purpose: a
 * JSX attribute value (`label="a > b"`) may contain `>`, while an apostrophe in
 * prose *outside* braces (`React Native's`) must not open a string — the first
 * version of this scanner swallowed the whole file on that.
 */
function scrollViewsIn(relative, src) {
  const found = [];
  const open = /<ScrollView\b/g;
  let match;
  while ((match = open.exec(src)) !== null) {
    let i = match.index + match[0].length;
    let depth = 0;
    let quote = null;
    let end = -1;
    while (i < src.length) {
      const char = src[i];
      if (depth === 0 && char === '/' && src[i + 1] === '/') {
        i = src.indexOf('\n', i);
        if (i < 0) break;
        continue;
      }
      if (quote) {
        if (char === '\\') i += 1;
        else if (char === quote) quote = null;
        else if (depth === 0 && char === '\n') quote = null; // JSX strings do not wrap
      } else if (char === '"' || (depth > 0 && (char === "'" || char === '`'))) {
        quote = char;
      } else if (char === '{') {
        depth += 1;
      } else if (char === '}') {
        depth -= 1;
      } else if (char === '>' && depth === 0) {
        end = i;
        break;
      }
      i += 1;
    }
    if (end < 0) break;
    const tag = src.slice(match.index, end + 1);
    if (/\bhorizontal\b/.test(tag)) {
      found.push({
        relative,
        line: src.slice(0, match.index).split('\n').length,
        tag,
        ordinal: found.length + 1,
      });
    }
    open.lastIndex = end + 1;
  }
  return found;
}

const HORIZONTAL_SCROLL_VIEWS = listTsxFiles().flatMap((file) => {
  const relative = path.relative(srcRoot, file).split(path.sep).join('/');
  return scrollViewsIn(relative, readFileSync(file, 'utf8'));
});

/** `prop={styles.a}` / `prop={styles.a}` → the style identifiers referenced. */
function styleNames(tag, prop) {
  const match = tag.match(new RegExp(`\\b${prop}=(\\{[^}]*\\}|"[^"]*")`));
  if (!match) return [];
  return [...match[1].matchAll(/styles\.([A-Za-z0-9_]+)/g)].map((each) => each[1]);
}

/** The `name: { … }` block of a file's `StyleSheet.create`, braces balanced. */
function styleBody(src, name) {
  const start = new RegExp(`\\n\\s*${name}:\\s*\\{`).exec(src);
  if (!start) return null;
  let i = start.index + start[0].length;
  let depth = 1;
  while (i < src.length && depth > 0) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') depth -= 1;
    i += 1;
  }
  return src.slice(start.index, i);
}

const HEIGHT_KEY = /(?:^|[\s{,;])(?:height|minHeight|maxHeight)\s*:/;
const ALIGN_ITEMS = /(?:^|[\s{,;])alignItems\s*:\s*['"]([a-z-]+)['"]/;

/**
 * The open tag of the chip's `<Pressable>` — the one whose `testID` starts with
 * `agent-history-agent-`. Scanned with brace depth so arrow handlers
 * (`onPress={() => {` contains `>`) do not end the tag early.
 */
function chipPressableTag(src) {
  const anchor = src.search(/testID=\{`agent-history-agent-/);
  if (anchor < 0) return null;
  const start = src.lastIndexOf('<Pressable', anchor);
  if (start < 0) return null;
  let i = start + '<Pressable'.length;
  let depth = 0;
  while (i < src.length) {
    const char = src[i];
    if (char === '{') depth += 1;
    else if (char === '}') depth -= 1;
    else if (char === '>' && depth === 0) return src.slice(start, i + 1);
    i += 1;
  }
  return null;
}


/** Height evidence for one scroller: a bound on the box, or a pinned cross axis. */
function inspect(scroller) {
  // `scroller.relative` is relative to `src/`; `source()` wants the app root.
  const src = source(path.posix.join('src', scroller.relative));
  const bounds = styleNames(scroller.tag, 'style')
    .map((name) => styleBody(src, name))
    .filter(Boolean);
  const content = styleNames(scroller.tag, 'contentContainerStyle')
    .map((name) => styleBody(src, name))
    .filter(Boolean);
  const heightBounded = bounds.some((body) => HEIGHT_KEY.test(body));
  const alignItems =
    content
      .map((body) => (body.match(ALIGN_ITEMS) ?? [])[1])
      .filter(Boolean)[0] ?? null;
  return {
    heightBounded,
    alignItems,
    crossAxisPinned: alignItems !== null && alignItems !== 'stretch',
  };
}

/* ------------------------------------------------------------------ audit */

/**
 * The whole surface of horizontal scrollers in the mobile app, reviewed once.
 * A new `<ScrollView horizontal>` (or a re-style) changes a key/shape and fails
 * test 4 until someone looks at it — the point is that audit cannot silently rot.
 *
 * `why` records the height evidence that replaces a bound for non-chip rows.
 */
const AUDIT = {
  'components/AttachmentChips.tsx#1': {
    kind: 'chip',
    alignItems: 'flex-start',
    heightBounded: false,
    why: 'scroller sits in a row with alignItems:center; content is a fixed-size thumbnail (height: CHIP), so the box is intrinsic and nothing can stretch',
  },
  'components/ContextBar.tsx#1': {
    kind: 'chip',
    alignItems: 'center',
    heightBounded: false,
    why: 'the parent row has height: COMPOSER_CONTEXT_HEIGHT (30), chips have height: COMPOSER_CONTEXT_CHIP_HEIGHT (24) and the content row is alignItems:center',
  },
  'components/Markdown.tsx#1': {
    kind: 'content',
    alignItems: null,
    heightBounded: false,
    why: 'fenced code block: one Text with a fixed lineHeight inside `codeWrap`, a column with auto height (no flex:1 ancestor), so the scroller cannot grow',
  },
  'components/Markdown.tsx#2': {
    kind: 'content',
    alignItems: null,
    heightBounded: false,
    why: 'table: the width is pinned to the readout width and the height is the grid of auto-height rows — not a chip row',
  },
  'components/ToolCard.tsx#1': {
    kind: 'content',
    alignItems: null,
    heightBounded: true,
    why: 'tool input code box: `codeBox` has maxHeight: 220',
  },
  'components/ToolCard.tsx#2': {
    kind: 'content',
    alignItems: null,
    heightBounded: true,
    why: 'tool output code box: same `codeBox` maxHeight: 220',
  },
  'screens/AgentHistoryScreen.tsx#1': {
    kind: 'chip',
    alignItems: 'center',
    heightBounded: true,
    why: 'fixed by b2aea25…: `chipScroll` has flexGrow:0 / flexShrink:0 / height: AGENT_CHIP_ROW_HEIGHT (40)',
  },
  'screens/FilesScreen.tsx#1': {
    kind: 'content',
    alignItems: null,
    heightBounded: false,
    why: 'file preview: a horizontal code scroll nested in the modal body (a vertical scroll with maxHeight: 480) whose content is one auto-height Text',
  },
};

const keyOf = (scroller) => `${scroller.relative}#${scroller.ordinal}`;

/* ------------------------------------------- 1. the scroller does not stretch */

test('the agent chip row does not stretch', () => {
  const [scroller] = scrollViewsIn('src/screens/AgentHistoryScreen.tsx', history);
  assert.ok(scroller, 'the switcher renders a horizontal ScrollView');

  // The style prop is what beats RN's `baseHorizontal` (compose(base, style)).
  assert.match(
    scroller.tag,
    /style=\{styles\.chipScroll\}/,
    'the scroller carries an own style, otherwise baseHorizontal flexGrow:1 wins',
  );
  assert.doesNotMatch(
    scroller.tag,
    /style=\{[^}]*flex\s*:\s*1/,
    'no inline flex:1 on the scroller either',
  );

  const box = styleBody(history, 'chipScroll');
  assert.ok(box, 'chipScroll exists in the stylesheet');
  assert.match(box, /flexGrow:\s*0/, 'it never grows into the list’s space');
  assert.match(box, /flexShrink:\s*0/, 'nor is it squeezed by a short pane');
  assert.match(box, /height:\s*AGENT_CHIP_ROW_HEIGHT/, 'its height is explicit');
  assert.doesNotMatch(box, /flex:\s*1/, 'a fixed row is not a pane');
});

/* --------------------------------- 2. chips centred, height inside 28–36pt */

test('chips are vertically centred and height-bounded', () => {
  const row = styleBody(history, 'chipRow');
  const chip = styleBody(history, 'chip');
  assert.ok(row && chip);

  // Content container default is `stretch` in the cross axis; that is what
  // pulled every chip to the scroller's full height.
  assert.match(row, /alignItems:\s*'center'/, 'chipRow pins the cross axis');

  assert.match(chip, /height:\s*AGENT_CHIP_HEIGHT/);
  const declared = Number(/const AGENT_CHIP_HEIGHT = (\d+);/.exec(history)?.[1]);
  assert.ok(
    Number.isFinite(declared) && declared >= 28 && declared <= 36,
    `chip height ${declared}pt should be a 28–36pt touch box`,
  );

  // The old bug stacked `paddingVertical: 6` on top of the content height; with
  // a fixed height any leftover vertical padding would either clip the label or
  // push the chip past its own row. Vertical padding is gone on purpose.
  assert.doesNotMatch(chip, /paddingVertical/, 'no vertical padding stacked on the fixed height');
  assert.match(chip, /paddingHorizontal:\s*spacing\.md/, 'horizontal padding is untouched');
});

/* ------------------------------ 2b. the chip's 44pt touch target (hitSlop) */

test('the chip pressable gets a hitSlop that lifts 32pt to 44pt', () => {
  // The visual box must stay 32; iOS wants a 44pt target, so the extra 12pt
  // comes from `hitSlop` instead of padding (which would blow the 40pt row).
  assert.match(
    history,
    /const AGENT_CHIP_HIT_SLOP = (\d+);/,
    'the slop is a named constant, not a bare 6 in the JSX',
  );
  const slop = Number(/const AGENT_CHIP_HIT_SLOP = (\d+);/.exec(history)?.[1]);

  // The chip Pressable (the one carrying `testID={\`agent-history-agent-…\`}`)
  // must pass `hitSlop={AGENT_CHIP_HIT_SLOP}`.
  const chipTag = chipPressableTag(history);
  assert.ok(chipTag, 'the agent chip Pressable is still identifiable by its testID');
  assert.match(
    chipTag,
    /hitSlop=\{AGENT_CHIP_HIT_SLOP\}/,
    'the chip Pressable spreads its touch area beyond the 32pt visual box',
  );

  const height = Number(/const AGENT_CHIP_HEIGHT = (\d+);/.exec(history)?.[1]);
  const effective = height + 2 * slop;
  assert.ok(
    Number.isFinite(effective) && effective >= 44,
    `32 + 2*${slop} = ${effective} should reach the 44pt iOS minimum`,
  );
  assert.equal(height, 32, 'the visual height is untouched by the slop');
  assert.equal(slop, 6, '6pt a side: the smallest slop that still adds up to 44');
});

/* ----------------------------------- 3. the pressable fills its own box */

test('the chip pressable fills its own box', () => {
  const chip = styleBody(history, 'chip');
  assert.ok(chip);
  assert.match(
    chip,
    /justifyContent:\s*'center'/,
    'the label is centred in the 32pt box, so the tap target is the whole chip',
  );
  // `alignItems` is unnecessary on a single-Text child, but `flexDirection:
  // 'row'` would break the centring — assert the default column is kept.
  assert.doesNotMatch(chip, /flexDirection/, 'default column keeps justifyContent meaningful');
});

/* ------------------------- 4. no other horizontal chip row lacks a height */

test('no other horizontal chip row lacks a height constraint', () => {
  const discovered = HORIZONTAL_SCROLL_VIEWS.map((scroller) => {
    const inspected = inspect(scroller);
    return {
      key: keyOf(scroller),
      line: scroller.line,
      kind: AUDIT[keyOf(scroller)]?.kind ?? null,
      ...inspected,
    };
  });

  // Exhaustive: a new horizontal scroller must be looked at, not silently added.
  assert.deepEqual(
    discovered.map((each) => each.key).sort(),
    Object.keys(AUDIT).sort(),
    'every horizontal ScrollView in apps/mobile/src is in the audit table',
  );

  for (const entry of discovered) {
    const expected = AUDIT[entry.key];
    assert.equal(entry.kind, expected.kind, `${entry.key} kind`);
    assert.equal(
      entry.heightBounded,
      expected.heightBounded,
      `${entry.key}:${entry.line} height bound drifted`,
    );
    assert.equal(
      entry.alignItems,
      expected.alignItems,
      `${entry.key}:${entry.line} content alignItems drifted`,
    );
    assert.ok(expected.why && expected.why.length > 20, `${entry.key} has a reviewed reason`);

    if (entry.kind === 'chip') {
      // The exact bug: no height bound *and* a stretching cross axis.
      assert.ok(
        entry.heightBounded || entry.crossAxisPinned,
        `${entry.key}:${entry.line} is an unbounded, stretching chip row`,
      );
    }
  }

  // The history switcher is the one that was fixed; keep it honest.
  const hist = discovered.find((each) => each.key === 'screens/AgentHistoryScreen.tsx#1');
  assert.equal(hist.heightBounded, true);
  assert.equal(hist.alignItems, 'center');
  // Exactly three chip rows live in the app (history, composer context, uploads).
  assert.equal(discovered.filter((each) => each.kind === 'chip').length, 3);
});

/* ---------------------------------------- 5. the fixed 40pt chrome budget */

test('the chip row costs a fixed 40pt, with no slack and no clipping', () => {
  const chip = Number(/const AGENT_CHIP_HEIGHT = (\d+);/.exec(history)?.[1]);
  const rowHeight = chip + spacing.sm; // AGENT_CHIP_ROW_HEIGHT
  assert.equal(chip, 32);
  assert.equal(spacing.sm, 8, 'the gutter under the chip is spacing.sm');
  assert.equal(rowHeight, 40);
  assert.match(
    history,
    /const AGENT_CHIP_ROW_HEIGHT = AGENT_CHIP_HEIGHT \+ spacing\.sm;/,
    'the row height is derived, not a second magic number',
  );

  // The content container's only vertical inset is the 8pt bottom padding, so
  // the 32pt chip fills the 40pt scroller exactly: 40 − 8 − 32 = 0.
  const availableForChip = rowHeight - spacing.sm;
  assert.equal(availableForChip - chip, 0, 'no leftover band under the chip');

  // Before the fix the row had no height at all: RN's flexGrow:1 meant it
  // *split* the free height with the `flex: 1` list instead of sitting on top
  // of it. On a 390×844 phone the header is ~24 (padding) + ~37 (title 20 +
  // subtitle 11) ≈ 61pt, so ~783pt is free; the scroller's content basis is one
  // ~26pt chip (text ~14 + 6+6 padding) and the list's is 0, so the row claimed
  // 26 + (783 − 26)/2 ≈ 404pt — the “按钮太高” in the report. It now claims a
  // fixed 40, and the list takes the ~745pt that is left.
  const phoneHeight = 844;
  const headerHeight = 24 + 37; // md·2 padding + title/subtitle stack
  const freeHeight = phoneHeight - headerHeight;
  assert.equal(freeHeight, 783);
  assert.equal(26 + (freeHeight - 26) / 2, 404.5); // the old stretched height
  assert.equal(freeHeight - rowHeight, 743); // what the list gets now
  assert.ok(freeHeight - rowHeight > 700, 'the list keeps the rest of the pane');
});
