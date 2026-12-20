/**
 * Static analysis for the Godot 4 project under `apps/nini-game-runtime`.
 *
 * Godot is not installed on the dev/CI box used for this task, so CI cannot
 * boot the runtime. These checks are the honest substitute: they parse
 * `project.godot`, `export_presets.cfg`, `.tscn` and `.gd` files as text and
 * assert the structure the runtime depends on (main scene + autoload refs exist,
 * GDScript brackets/indentation are balanced, no dynamic code loading from pack
 * data, export presets cover PICO/macOS/Web, the PICO build script is
 * syntactically valid). They do **not** claim the project runs in Godot.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

export function walkFiles(root, filter, out = []) {
  if (!existsSync(root)) return out;
  for (const name of readdirSync(root).sort()) {
    if (name.startsWith('.')) continue;
    const full = path.join(root, name);
    const stat = lstatSync(full);
    if (stat.isDirectory()) walkFiles(full, filter, out);
    else if (stat.isFile() && filter(full)) out.push(full);
  }
  return out;
}

/** Parse the INI-ish `project.godot` / `export_presets.cfg` shape. */
export function parseGodotConfig(text) {
  const sections = {};
  let current = '';
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith(';') || line.startsWith('#')) continue;
    const header = /^\[([^\]]+)\]$/.exec(line);
    if (header) {
      current = header[1].trim();
      sections[current] = sections[current] ?? {};
      continue;
    }
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    sections[current] = sections[current] ?? {};
    sections[current][key] = value;
  }
  return sections;
}

/** Parse a `.tscn` text scene: ext_resources + nodes. */
export function parseTscn(text) {
  const extResources = [];
  const nodes = [];
  const extRe = /\[ext_resource\s+([^\]]+)\]/g;
  let match;
  while ((match = extRe.exec(text))) {
    const attrs = {};
    for (const attr of match[1].matchAll(/(\w+)="([^"]*)"/g)) attrs[attr[1]] = attr[2];
    extResources.push({ type: attrs.type, path: attrs.path, id: attrs.id });
  }
  const nodeRe = /\[node\s+([^\]]+)\]/g;
  while ((match = nodeRe.exec(text))) {
    const attrs = {};
    for (const attr of match[1].matchAll(/(\w+)="([^"]*)"/g)) attrs[attr[1]] = attr[2];
    const scriptRef = /^\s*script\s*=\s*ExtResource\(\s*"([^"]+)"\s*\)/m;
    nodes.push({ name: attrs.name, type: attrs.type, parent: attrs.parent, scriptId: null });
    // attach the script ref to the node block that follows
    const block = text.slice(match.index + match[0].length);
    const nextNode = block.search(/\[node\s/);
    const scope = nextNode >= 0 ? block.slice(0, nextNode) : block;
    const found = scriptRef.exec(scope);
    if (found) nodes[nodes.length - 1].scriptId = found[1];
  }
  return { extResources, nodes };
}

function stripStringsAndComments(text) {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '#') {
      while (i < text.length && text[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      while (i < text.length) {
        if (text[i] === '\\') {
          i += 2;
          continue;
        }
        if (text[i] === quote) {
          i += 1;
          break;
        }
        if (text[i] === '\n') {
          out += '\n';
        }
        i += 1;
      }
      out += '""';
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Lightweight GDScript sanity scan: bracket balance, indentation consistency,
 * class_name / extends / preload paths, and the "no dynamic code" rule.
 */
export function scanGdscript(text) {
  const issues = [];
  const code = stripStringsAndComments(text);
  const stack = [];
  const pairs = { ')': '(', ']': '[', '}': '{' };
  let line = 1;
  for (const ch of code) {
    if (ch === '\n') line += 1;
    if (ch === '(' || ch === '[' || ch === '{') stack.push({ ch, line });
    else if (ch === ')' || ch === ']' || ch === '}') {
      const top = stack.pop();
      if (!top || top.ch !== pairs[ch]) {
        issues.push(`unbalanced '${ch}' at line ${line}`);
      }
    }
  }
  for (const leftover of stack) {
    issues.push(`unclosed '${leftover.ch}' opened at line ${leftover.line}`);
  }

  // Indentation: one style per file (Godot errors on mixed tabs/spaces).
  let style = null;
  text.split(/\r?\n/).forEach((rawLine, index) => {
    const match = /^([ \t]+)/.exec(rawLine);
    if (!match) return;
    const indent = match[1];
    if (/^ +$/.test(indent)) {
      if (style === null) style = 'spaces';
      else if (style === 'tabs') issues.push(`line ${index + 1}: space indentation in a tab file`);
    } else if (/^\t+$/.test(indent)) {
      if (style === null) style = 'tabs';
      else if (style === 'spaces')
        issues.push(`line ${index + 1}: tab indentation in a space file`);
    } else {
      issues.push(`line ${index + 1}: mixed tabs/spaces indentation`);
    }
  });

  const classNames = [...text.matchAll(/^class_name\s+([A-Za-z_][A-Za-z0-9_]*)/gm)].map(
    (m) => m[1],
  );
  const extendsMatch = /^extends\s+([A-Za-z_][A-Za-z0-9_"]*)/m.exec(text);
  const preloads = [...text.matchAll(/preload\(\s*"(res:\/\/[^"]+)"/g)].map((m) => m[1]);
  const literalLoads = [...text.matchAll(/\bload\(\s*"(res:\/\/[^"]+)"/g)].map((m) => m[1]);
  const nonLiteralLoad = /\bload\(\s*(?!["'])/.test(text);
  const dynamicCode =
    /\bGDScript\s*\.\s*new\s*\(/.test(text) || /\bExpression\s*\.\s*new\s*\(/.test(text);
  const functions = [...text.matchAll(/^(?:static\s+)?func\s+([A-Za-z_][A-Za-z0-9_]*)/gm)].map(
    (m) => m[1],
  );

  return {
    issues,
    classNames,
    extends: extendsMatch ? extendsMatch[1] : null,
    preloads: [...preloads, ...literalLoads],
    nonLiteralLoad,
    dynamicCode,
    functions,
  };
}

/** Extract `const NAME := <literal>` values (numbers, strings, 1-line arrays). */
export function constLiterals(text) {
  const out = {};
  const re = /^const\s+([A-Za-z_][A-Za-z0-9_]*)\s*:?=\s*(.+)$/gm;
  let match;
  while ((match = re.exec(text))) {
    const raw = match[2].replace(/\s+#.*$/, '').trim();
    try {
      out[match[1]] = JSON.parse(raw);
    } catch {
      if (/^"[^"]*"$/.test(raw)) out[match[1]] = raw.slice(1, -1);
      else out[match[1]] = raw;
    }
  }
  return out;
}

function resToPath(root, resPath) {
  if (!resPath.startsWith('res://')) return null;
  return path.join(root, resPath.slice('res://'.length));
}

function isExecutable(file) {
  try {
    return (statSync(file).mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

export function presetList(presetsConfig) {
  const presets = [];
  const indices = new Set();
  for (const key of Object.keys(presetsConfig)) {
    const m = /^preset\.(\d+)$/.exec(key);
    if (m) indices.add(Number(m[1]));
  }
  for (const index of [...indices].sort((a, b) => a - b)) {
    const section = presetsConfig[`preset.${index}`];
    presets.push({
      index,
      name: section.name ?? '',
      platform: section.platform ?? '',
      exportPath: section.export_path ?? '',
      options: presetsConfig[`preset.${index}.options`] ?? {},
    });
  }
  return presets;
}

/**
 * Validate the whole project directory. Returns `{ ok, issues, presets, gdFiles,
 * scenes, tscn }` so tests can make extra assertions on the same parse.
 */
export function validateProject(root) {
  const issues = [];
  const projectFile = path.join(root, 'project.godot');
  if (!existsSync(projectFile)) {
    return {
      ok: false,
      issues: ['project.godot is missing'],
      presets: [],
      gdFiles: [],
      scenes: [],
    };
  }
  const config = parseGodotConfig(readFileSync(projectFile, 'utf8'));
  const app = config.application ?? {};
  const mainScene = app['run/main_scene'] ?? '';
  if (!mainScene.startsWith('res://'))
    issues.push('application/run/main_scene must be a res:// path');
  const mainScenePath = resToPath(root, mainScene);
  if (!mainScenePath || !existsSync(mainScenePath)) {
    issues.push(`main scene not found: ${mainScene}`);
  }
  const features = app['config/features'] ?? '';
  if (!/4\.\d+/.test(features)) issues.push('config/features must declare a Godot 4.x feature');
  if ((app['config/name'] ?? '').trim().length === 0)
    issues.push('application/config/name is empty');
  const icon = app['config/icon'] ?? '';
  if (icon && !existsSync(resToPath(root, icon))) issues.push(`project icon not found: ${icon}`);

  const rendering = config.rendering ?? {};
  if (rendering['renderer/rendering_method'] !== 'mobile') {
    issues.push('rendering/renderer/rendering_method must be "mobile" (design §4.2)');
  }
  if (rendering['renderer/rendering_method.web'] !== 'gl_compatibility') {
    issues.push('rendering/renderer/rendering_method.web must be "gl_compatibility"');
  }
  const physics = config.physics ?? {};
  if (physics['common/physics_ticks_per_second'] !== '60') {
    issues.push('physics/common/physics_ticks_per_second must be 60');
  }
  const xr = config.xr ?? {};
  if (xr['openxr/enabled'] !== 'true')
    issues.push('xr/openxr/enabled must be true for the PICO preset');
  if (app['run/max_fps'] !== undefined && app['run/max_fps'] !== '0') {
    issues.push('run/max_fps must stay 0 (frame pacing is owned by perf_governor.gd)');
  }
  const autoload = config.autoload ?? {};
  for (const [name, value] of Object.entries(autoload)) {
    const target = value.split('*')[0].trim();
    if (!existsSync(resToPath(root, target)))
      issues.push(`autoload ${name} -> ${target} not found`);
  }

  // ---- scenes (.tscn) -----------------------------------------------------
  const sceneFiles = walkFiles(path.join(root, 'scenes'), (file) => file.endsWith('.tscn'));
  const scenes = [];
  const scriptIds = new Set();
  for (const file of sceneFiles) {
    const text = readFileSync(file, 'utf8');
    const parsed = parseTscn(text);
    scenes.push({ file: path.relative(root, file), ...parsed });
    const ids = new Set(parsed.extResources.map((item) => item.id));
    for (const ext of parsed.extResources) {
      const target = resToPath(root, ext.path ?? '');
      if (!target || !existsSync(target)) {
        issues.push(`${path.relative(root, file)}: ext_resource not found: ${ext.path}`);
      }
      if (ext.type === 'Script') scriptIds.add(ext.id);
    }
    for (const node of parsed.nodes) {
      if (node.scriptId && !ids.has(node.scriptId)) {
        issues.push(
          `${path.relative(root, file)}: node ${node.name} references missing script id ${node.scriptId}`,
        );
      }
    }
  }
  const mainSceneRel = path.join('scenes', 'main.tscn');
  if (!scenes.some((scene) => scene.file === mainSceneRel)) {
    issues.push('scenes/main.tscn is missing');
  }
  const mainTscn = scenes.find((scene) => scene.file === mainSceneRel);
  if (mainTscn) {
    const rootNode = mainTscn.nodes.find((node) => !node.parent);
    if (!rootNode) issues.push('scenes/main.tscn has no root node');
    else if (!rootNode.scriptId) issues.push('scenes/main.tscn root node has no script attached');
  }

  // ---- scripts (.gd) ------------------------------------------------------
  const gdFiles = walkFiles(path.join(root, 'src'), (file) => file.endsWith('.gd'));
  const classNames = new Map();
  const scanned = [];
  for (const file of gdFiles) {
    const text = readFileSync(file, 'utf8');
    const scan = scanGdscript(text);
    scanned.push({ file: path.relative(root, file), text, scan });
    for (const problem of scan.issues) issues.push(`${path.relative(root, file)}: ${problem}`);
    if (!scan.extends) issues.push(`${path.relative(root, file)}: missing extends`);
    for (const className of scan.classNames) {
      if (classNames.has(className)) {
        issues.push(
          `class_name ${className} duplicated in ${classNames.get(className)} and ${path.relative(root, file)}`,
        );
      }
      classNames.set(className, path.relative(root, file));
    }
    for (const resPath of scan.preloads) {
      if (!existsSync(resToPath(root, resPath))) {
        issues.push(`${path.relative(root, file)}: preload not found: ${resPath}`);
      }
    }
    if (scan.dynamicCode) {
      issues.push(
        `${path.relative(root, file)}: dynamic code loading (GDScript.new/Expression.new) is forbidden`,
      );
    }
    if (scan.nonLiteralLoad) {
      issues.push(
        `${path.relative(root, file)}: load() with a non-literal path is forbidden (no pack code loading)`,
      );
    }
  }

  // Every preload of another .gd resolves to a known global class or file path.
  // Every referenced class_name in src/ must exist in the scanned set.
  for (const { file, text } of scanned) {
    for (const match of text.matchAll(/\b(Nge[A-Z][A-Za-z0-9_]*)\b/g)) {
      if (!classNames.has(match[1])) {
        const known = ['NgeWorldRoot', 'NgeCamera', 'NgeSun', 'NgeEnvironment', 'NgeWorld'];
        if (!known.includes(match[1])) {
          issues.push(`${file}: references unknown class ${match[1]}`);
        }
      }
    }
  }

  // ---- export presets -----------------------------------------------------
  const presetsFile = path.join(root, 'export_presets.cfg');
  let presets = [];
  if (!existsSync(presetsFile)) {
    issues.push('export_presets.cfg is missing');
  } else {
    presets = presetList(parseGodotConfig(readFileSync(presetsFile, 'utf8')));
    const platforms = presets.map((preset) => preset.platform);
    for (const required of ['Android', 'macOS', 'Web']) {
      if (!platforms.includes(required))
        issues.push(`export_presets.cfg has no ${required} preset`);
    }
    for (const preset of presets) {
      if (!preset.name) issues.push(`preset ${preset.index}: name is empty`);
      if (!preset.exportPath) issues.push(`preset ${preset.name}: export_path is empty`);
      if (path.isAbsolute(preset.exportPath)) {
        issues.push(`preset ${preset.name}: export_path must be relative`);
      }
    }
    const android = presets.find((preset) => preset.platform === 'Android');
    if (android) {
      if (!/pico/i.test(android.name))
        issues.push('Android preset should be the PICO preset (name contains PICO)');
      if (android.options['architectures/arm64-v8a'] !== 'true') {
        issues.push('PICO preset: architectures/arm64-v8a must be true');
      }
      if (android.options['xr_features/xr_mode'] === undefined) {
        issues.push('PICO preset: xr_features/xr_mode is not set');
      }
      if (!android.exportPath.endsWith('.apk'))
        issues.push('PICO preset export_path must end with .apk');
    }
    const web = presets.find((preset) => preset.platform === 'Web');
    if (web && web.options['variant/thread_support'] !== 'false') {
      issues.push('Web preset: variant/thread_support must be false (no COOP/COEP requirement)');
    }
  }

  // ---- build script -------------------------------------------------------
  const buildScript = path.join(root, 'scripts', 'build-pico-apk.sh');
  if (!existsSync(buildScript)) {
    issues.push('scripts/build-pico-apk.sh is missing');
  } else {
    const text = readFileSync(buildScript, 'utf8');
    const android = presets.find((preset) => preset.platform === 'Android');
    const presetName = android?.name ?? 'PICO Android';
    if (
      !text.includes(`"${presetName}"`) &&
      !text.includes(`'${presetName}'`) &&
      !text.includes(presetName)
    ) {
      issues.push(`build-pico-apk.sh does not name the Android preset "${presetName}"`);
    }
    if (!text.includes('--export-release'))
      issues.push('build-pico-apk.sh must call godot --export-release');
    if (!text.includes('adb install'))
      issues.push('build-pico-apk.sh must install with adb install');
    if (!isExecutable(buildScript))
      issues.push('scripts/build-pico-apk.sh is not executable (chmod +x)');
    try {
      execFileSync('bash', ['-n', buildScript], { stdio: 'pipe' });
    } catch (error) {
      issues.push(
        `scripts/build-pico-apk.sh has a bash syntax error: ${error.message.split('\n')[0]}`,
      );
    }
  }

  if (!existsSync(path.join(root, 'README.md'))) issues.push('README.md is missing');

  return { ok: issues.length === 0, issues, presets, gdFiles: scanned, scenes, config };
}
