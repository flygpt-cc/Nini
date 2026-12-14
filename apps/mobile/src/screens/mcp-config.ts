/**
 * T778 — MCP connector config as a form, plus a validated JSON editor.
 *
 * Why this module exists: the phone's connector tab used to hand the user a
 * raw `<textarea>`-style JSON box. A phone keyboard makes a stray comma the
 * default outcome, and the save button shipped the broken text straight to
 * `PUT /api/mcp/config` where the daemon could only answer with one flat
 * "invalid JSON" string. The form below owns the fields the daemon's
 * `mcpServers` schema actually has (`command`, `args`, `env`; see
 * `packages/nini-core/nini_core/mcp/config.py`), keeps every field it does not
 * edit (`cwd`, `url`, `headers`, `disabled`, `autoApprove`), and validates
 * before anything is sent.
 *
 * One correction to the card's field list: `mcp.json` has **no** per-server
 * `timeout` field — `McpServerConfig` has only name/command/args/env/cwd/
 * transport/url/headers/disabled/autoApprove, and the request timeout is a
 * client constant (`nini_core/mcp/client.py REQUEST_TIMEOUT`). Inventing a
 * field here would silently drop it on the daemon side, so the form does not
 * render one; `timeout` (or any future key) stays reachable through the JSON
 * editor.
 *
 * Dependency-free (no React, no i18n, no network) so the node test can drive
 * every decision without a renderer. Errors carry an i18n `messageKey` plus
 * the exact `field` path; the screen localises them.
 */

export interface McpServerForm {
  name: string;
  command: string;
  /** One argument per line (arguments may contain spaces). */
  args: string;
  /** `KEY=VALUE`, one per line. */
  env: string;
  /** The name this row had in the loaded document (keeps unknown fields on rename). */
  originalName?: string;
}

export interface McpConfigError {
  /** `json`, `root`, `mcpServers`, `mcpServers.demo.command`, `servers[0].name`, … */
  field: string;
  /** i18n key under `settings.connectors.error.*`. */
  messageKey: string;
  params?: Record<string, string | number>;
  line?: number;
  column?: number;
}

export type ParseResult =
  | {
      ok: true;
      servers: McpServerForm[];
      document: Record<string, unknown>;
      serversKey: string;
      raw: string;
    }
  | { ok: false; errors: McpConfigError[] };

export type PlanResult = { ok: true; raw: string } | { ok: false; errors: McpConfigError[] };

export type SaveInput =
  | {
      mode: 'form';
      form: McpServerForm[];
      baseDocument: Record<string, unknown>;
      serversKey: string;
      originalRaw: string;
    }
  | { mode: 'edit'; raw: string };

export interface SaveOk {
  ok: true;
  raw: string;
}

export interface SaveFailed {
  ok: false;
  errors: McpConfigError[];
}

export type SaveResult = SaveOk | SaveFailed;

export type McpRequest = (
  method: 'GET' | 'PUT' | 'POST',
  path: string,
  body?: unknown,
) => Promise<unknown>;

const SERVER_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const DEFAULT_KEYS = ['mcpServers', 'servers'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** Zero-based position → 1-based line/column in `raw`. */
function lineColumn(raw: string, position: number): { line: number; column: number } {
  const safe = Number.isFinite(position) ? Math.max(0, Math.min(position, raw.length)) : 0;
  const before = raw.slice(0, safe);
  const lines = before.split('\n');
  return { line: lines.length, column: lines[lines.length - 1].length + 1 };
}

/** Pull the character position out of Node's JSON.parse message (or measure it). */
function jsonSyntaxError(raw: string, error: unknown): McpConfigError {
  const message = error instanceof Error ? error.message : String(error ?? '');
  const positionMatch = /position\s+(\d+)/i.exec(message);
  const lineMatch = /line\s+(\d+)\s+column\s+(\d+)/i.exec(message);
  let line: number;
  let column: number;
  if (lineMatch) {
    line = Math.max(1, Number(lineMatch[1]));
    column = Math.max(1, Number(lineMatch[2]));
  } else if (positionMatch) {
    const at = lineColumn(raw, Number(positionMatch[1]));
    line = at.line;
    column = at.column;
  } else {
    // V8 sometimes reports "Unexpected token ... in JSON at position N"; if
    // even that is absent point at the first non-whitespace character rather
    // than inventing a location.
    const first = raw.search(/\S/);
    const at = lineColumn(raw, first >= 0 ? first : 0);
    line = at.line;
    column = at.column;
  }
  return {
    field: 'json',
    messageKey: 'settings.connectors.error.json',
    params: { detail: message },
    line,
    column,
  };
}

/** `{ mcpServers: {...} }` / `{ servers: {...} }` / a bare `name → server` map. */
function serversContainer(
  document: Record<string, unknown>,
): { key: string; entries: Record<string, unknown>; bare: boolean } | null {
  for (const key of DEFAULT_KEYS) {
    if (!(key in document)) continue;
    const value = document[key];
    if (!isRecord(value)) return null;
    return { key, entries: value, bare: false };
  }
  const values = Object.values(document);
  if (values.length === 0) {
    return { key: 'mcpServers', entries: {}, bare: false };
  }
  if (values.every((value) => isRecord(value) && ('command' in value || 'url' in value))) {
    return { key: 'mcpServers', entries: document, bare: true };
  }
  return null;
}

function formFromEntry(name: string, entry: Record<string, unknown>): McpServerForm | McpConfigError {
  const errors: McpConfigError[] = [];
  const path = `mcpServers.${name}`;
  const command =
    typeof entry.command === 'string'
      ? entry.command
      : entry.command === undefined
        ? ''
        : (errors.push({
            field: `${path}.command`,
            messageKey: 'settings.connectors.error.commandString',
            params: { server: name },
          }),
          '');
  let args = '';
  if (entry.args !== undefined) {
    if (Array.isArray(entry.args) && entry.args.every((item) => typeof item === 'string')) {
      args = (entry.args as string[]).join('\n');
    } else {
      errors.push({
        field: `${path}.args`,
        messageKey: 'settings.connectors.error.argsArray',
        params: { server: name },
      });
    }
  }
  let env = '';
  if (entry.env !== undefined) {
    if (isRecord(entry.env) && Object.values(entry.env).every((value) => typeof value === 'string')) {
      env = Object.entries(entry.env)
        .map(([key, value]) => `${key}=${value as string}`)
        .join('\n');
    } else {
      errors.push({
        field: `${path}.env`,
        messageKey: 'settings.connectors.error.envObject',
        params: { server: name },
      });
    }
  }
  if (errors.length > 0) return errors[0];
  return { name, command, args, env, originalName: name };
}

/** Parse the raw JSON into the form model (lenient: missing command is a form error on save). */
export function parseMcpConfig(raw: string): ParseResult {
  const source = raw ?? '';
  if (!source.trim()) {
    return {
      ok: true,
      servers: [],
      document: { mcpServers: {} },
      serversKey: 'mcpServers',
      raw: source,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch (error) {
    return { ok: false, errors: [jsonSyntaxError(source, error)] };
  }
  if (!isRecord(parsed)) {
    return {
      ok: false,
      errors: [{ field: 'root', messageKey: 'settings.connectors.error.root' }],
    };
  }
  const container = serversContainer(parsed);
  if (!container) {
    const key = DEFAULT_KEYS.find((name) => name in parsed) ?? 'mcpServers';
    return {
      ok: false,
      errors: [
        {
          field: key,
          messageKey: 'settings.connectors.error.mcpServers',
          params: { key },
        },
      ],
    };
  }
  const servers: McpServerForm[] = [];
  for (const [name, value] of Object.entries(container.entries)) {
    if (!isRecord(value)) {
      return {
        ok: false,
        errors: [
          {
            field: `${container.key}.${name}`,
            messageKey: 'settings.connectors.error.serverObject',
            params: { server: name },
          },
        ],
      };
    }
    const row = formFromEntry(name, value);
    if ('messageKey' in row) {
      // Replace the `mcpServers.` prefix with the actual container key.
      return {
        ok: false,
        errors: [{ ...row, field: row.field.replace(/^mcpServers\./, `${container.key}.`) }],
      };
    }
    servers.push(row);
  }
  return {
    ok: true,
    servers,
    document: parsed,
    serversKey: container.key,
    raw: source,
  };
}

function parseEnv(
  raw: string,
  index: number,
  serverName: string,
): { ok: true; env: Record<string, string> } | { ok: false; errors: McpConfigError[] } {
  const lines = (raw ?? '').split(/\r?\n/);
  const env: Record<string, string> = {};
  const errors: McpConfigError[] = [];
  lines.forEach((line, offset) => {
    if (!line.trim()) return;
    const eq = line.indexOf('=');
    const key = eq >= 0 ? line.slice(0, eq) : '';
    if (eq < 1 || !ENV_KEY.test(key)) {
      errors.push({
        field: `servers[${index}].env`,
        messageKey: 'settings.connectors.error.envFormat',
        params: { server: serverName || `#${index + 1}`, line: offset + 1 },
        line: offset + 1,
      });
      return;
    }
    if (Object.hasOwn(env, key)) {
      errors.push({
        field: `servers[${index}].env`,
        messageKey: 'settings.connectors.error.envDuplicate',
        params: { server: serverName || `#${index + 1}`, key },
      });
      return;
    }
    env[key] = line.slice(eq + 1);
  });
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, env };
}

function validateForm(form: McpServerForm[], baseDocument: Record<string, unknown>, serversKey: string): {
  ok: true;
  document: Record<string, unknown>;
} | { ok: false; errors: McpConfigError[] } {
  const errors: McpConfigError[] = [];
  const seen = new Map<string, number>();
  const existingContainer =
    serversKey in baseDocument && isRecord(baseDocument[serversKey])
      ? (baseDocument[serversKey] as Record<string, unknown>)
      : {};

  const prepared: { name: string; entry: Record<string, unknown>; originalName?: string }[] = [];

  form.forEach((row, index) => {
    const name = (row.name ?? '').trim();
    const serverLabel = name || `#${index + 1}`;
    if (!name) {
      errors.push({
        field: `servers[${index}].name`,
        messageKey: 'settings.connectors.error.nameRequired',
        params: { index: index + 1 },
      });
    } else if (!SERVER_NAME.test(name)) {
      errors.push({
        field: `servers[${index}].name`,
        messageKey: 'settings.connectors.error.nameInvalid',
        params: { name },
      });
    } else if (seen.has(name)) {
      errors.push({
        field: `servers[${index}].name`,
        messageKey: 'settings.connectors.error.nameDuplicate',
        params: { name },
      });
    } else {
      seen.set(name, index);
    }

    const originalName = row.originalName ?? row.name;
    const baseEntry =
      originalName && isRecord(existingContainer[originalName])
        ? clone(existingContainer[originalName] as Record<string, unknown>)
        : {};
    const entry = baseEntry;

    const command = (row.command ?? '').trim();
    const hasUrl = typeof entry.url === 'string' && entry.url.trim().length > 0;
    if (!command && !hasUrl) {
      if (name) {
        errors.push({
          field: `servers[${index}].command`,
          messageKey: 'settings.connectors.error.commandRequired',
          params: { server: serverLabel },
        });
      }
    } else if (command && hasUrl) {
      errors.push({
        field: `servers[${index}].command`,
        messageKey: 'settings.connectors.error.commandUrlExclusive',
        params: { server: serverLabel },
      });
    }
    if (command) entry.command = command;
    else delete entry.command;

    const args = (row.args ?? '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (args.length > 0) entry.args = args;
    else delete entry.args;

    const env = parseEnv(row.env ?? '', index, name);
    if (!env.ok) {
      errors.push(...env.errors);
    } else if (Object.keys(env.env).length > 0) {
      entry.env = env.env;
    } else {
      delete entry.env;
    }

    prepared.push({ name, entry, originalName });
  });

  if (errors.length > 0) return { ok: false, errors };

  const nextContainer: Record<string, unknown> = {};
  for (const server of prepared) {
    nextContainer[server.name] = server.entry;
  }

  const document = DEFAULT_KEYS.some((key) => key in baseDocument) ? clone(baseDocument) : {};
  document[serversKey] = nextContainer;
  return { ok: true, document };
}

function formToDocument(
  form: McpServerForm[],
  baseDocument: Record<string, unknown>,
  serversKey: string,
): { ok: true; document: Record<string, unknown> } | { ok: false; errors: McpConfigError[] } {
  return validateForm(form, baseDocument, serversKey);
}

function serializeForm(input: {
  form: McpServerForm[];
  baseDocument: Record<string, unknown>;
  serversKey: string;
  originalRaw: string;
}): PlanResult {
  const result = formToDocument(input.form, input.baseDocument, input.serversKey);
  if (!result.ok) return result;
  // Untouched form: send the exact bytes the file had (the old screen did).
  const originalDocument = safeParseDocument(input.originalRaw);
  if (
    originalDocument &&
    JSON.stringify(result.document) === JSON.stringify(originalDocument)
  ) {
    return { ok: true, raw: input.originalRaw };
  }
  return { ok: true, raw: JSON.stringify(result.document, null, 2) };
}

function safeParseDocument(raw: string): Record<string, unknown> | null {
  if (!raw?.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function validateEntryFields(serversKey: string, name: string, entry: unknown): McpConfigError[] {
  const path = `${serversKey}.${name}`;
  const errors: McpConfigError[] = [];
  if (!SERVER_NAME.test(name)) {
    errors.push({
      field: path,
      messageKey: 'settings.connectors.error.nameInvalid',
      params: { name },
    });
  }
  if (!isRecord(entry)) {
    errors.push({
      field: path,
      messageKey: 'settings.connectors.error.serverObject',
      params: { server: name },
    });
    return errors;
  }
  const hasCommand = 'command' in entry;
  const hasUrl = 'url' in entry;
  if (hasCommand && hasUrl) {
    errors.push({
      field: `${path}.command`,
      messageKey: 'settings.connectors.error.commandUrlExclusive',
      params: { server: name },
    });
  } else if (!hasCommand && !hasUrl) {
    errors.push({
      field: `${path}.command`,
      messageKey: 'settings.connectors.error.commandRequired',
      params: { server: name },
    });
  }
  if (hasCommand && (typeof entry.command !== 'string' || !entry.command.trim())) {
    errors.push({
      field: `${path}.command`,
      messageKey: 'settings.connectors.error.commandString',
      params: { server: name },
    });
  }
  if (hasUrl) {
    const url = typeof entry.url === 'string' ? entry.url.trim() : '';
    if (!/^https?:\/\//i.test(url)) {
      errors.push({
        field: `${path}.url`,
        messageKey: 'settings.connectors.error.urlScheme',
        params: { server: name },
      });
    }
  }
  if (
    entry.args !== undefined &&
    !(Array.isArray(entry.args) && entry.args.every((item) => typeof item === 'string'))
  ) {
    errors.push({
      field: `${path}.args`,
      messageKey: 'settings.connectors.error.argsArray',
      params: { server: name },
    });
  }
  if (
    entry.env !== undefined &&
    !(isRecord(entry.env) && Object.values(entry.env).every((value) => typeof value === 'string'))
  ) {
    errors.push({
      field: `${path}.env`,
      messageKey: 'settings.connectors.error.envObject',
      params: { server: name },
    });
  }
  if (
    entry.autoApprove !== undefined &&
    !(
      typeof entry.autoApprove === 'boolean' ||
      (Array.isArray(entry.autoApprove) && entry.autoApprove.every((item) => typeof item === 'string'))
    )
  ) {
    errors.push({
      field: `${path}.autoApprove`,
      messageKey: 'settings.connectors.error.autoApprove',
      params: { server: name },
    });
  }
  return errors;
}

/** Validate a raw `mcp.json` document with the field-level rules the form uses. */
export function validateRawConfig(raw: string): PlanResult & { document?: Record<string, unknown> } {
  const source = raw ?? '';
  if (!source.trim()) {
    return { ok: true, raw: source, document: { mcpServers: {} } };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch (error) {
    return { ok: false, errors: [jsonSyntaxError(source, error)] };
  }
  if (!isRecord(parsed)) {
    return {
      ok: false,
      errors: [{ field: 'root', messageKey: 'settings.connectors.error.root' }],
    };
  }
  const container = serversContainer(parsed);
  if (!container) {
    const key = DEFAULT_KEYS.find((name) => name in parsed) ?? 'mcpServers';
    return {
      ok: false,
      errors: [
        {
          field: key,
          messageKey: 'settings.connectors.error.mcpServers',
          params: { key },
        },
      ],
    };
  }
  const errors: McpConfigError[] = [];
  for (const [name, entry] of Object.entries(container.entries)) {
    errors.push(...validateEntryFields(container.key, name, entry));
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, raw: source, document: parsed };
}

/** The one decision the save button asks before sending anything. */
export function planMcpSaveConfig(input: SaveInput): PlanResult {
  if (input.mode === 'edit') {
    const checked = validateRawConfig(input.raw);
    return checked.ok ? { ok: true, raw: input.raw } : { ok: false, errors: checked.errors };
  }
  const serialized = serializeForm(input);
  if (!serialized.ok) return serialized;
  const checked = validateRawConfig(serialized.raw);
  return checked.ok
    ? { ok: true, raw: serialized.raw }
    : { ok: false, errors: checked.errors };
}

/** Form mode → the JSON editor, without losing content. Failure leaves the form as is. */
export function switchToEdit(input: Extract<SaveInput, { mode: 'form' }>): PlanResult {
  return planMcpSaveConfig(input);
}

/** JSON editor → form mode. A broken draft returns itself untouched. */
export function switchToForm(raw: string):
  | {
      ok: true;
      servers: McpServerForm[];
      document: Record<string, unknown>;
      serversKey: string;
      raw: string;
    }
  | { ok: false; errors: McpConfigError[]; raw: string } {
  const parsed = parseMcpConfig(raw);
  if (!parsed.ok) return { ok: false, errors: parsed.errors, raw };
  const checked = validateRawConfig(raw);
  if (!checked.ok) return { ok: false, errors: checked.errors, raw };
  return parsed;
}

/**
 * Save through the daemon's existing contract: validate first, and only then
 * send `PUT /api/mcp/config { raw }` + `POST /api/mcp/reload`. An invalid
 * config performs **zero** requests — the caller renders `errors`.
 */
export async function saveMcpConfig(
  input: SaveInput,
  request: McpRequest,
  paths: { config: string; reload: string } = {
    config: '/api/mcp/config',
    reload: '/api/mcp/reload',
  },
): Promise<SaveResult> {
  const plan = planMcpSaveConfig(input);
  if (!plan.ok) return { ok: false, errors: plan.errors };
  await request('PUT', paths.config, { raw: plan.raw });
  await request('POST', paths.reload);
  return { ok: true, raw: plan.raw };
}
