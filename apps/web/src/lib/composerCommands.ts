/**
 * The `/` command catalogue — one list shared by the web console (and mirrored
 * by the TUI palette, which reads its own `COMMANDS`).
 *
 * `insert` is what Tab writes into the draft; `run` is the id the composer
 * dispatches on Enter. A command with no `run` is "web knows the word but has no
 * panel for it" — Enter then explains where it lives instead of silently doing
 * nothing.
 */

export type CommandId =
  | 'new'
  | 'sessions'
  | 'model'
  | 'stop'
  | 'compact'
  | 'files'
  | 'terminal'
  | 'mcp'
  | 'import'
  | 'theme'
  | 'clear'
  | 'consolelog'
  | 'help';

export interface ComposerCommand {
  id: CommandId;
  /** `/<id>`; what Tab completes to. */
  insert: string;
  /** i18n key for the one-line description shown in the panel. */
  descriptionKey: string;
}

export const COMMANDS: ComposerCommand[] = [
  { id: 'new', insert: '/new', descriptionKey: 'cmd.new.desc' },
  { id: 'sessions', insert: '/sessions', descriptionKey: 'cmd.sessions.desc' },
  { id: 'model', insert: '/model', descriptionKey: 'cmd.model.desc' },
  { id: 'stop', insert: '/stop', descriptionKey: 'cmd.stop.desc' },
  { id: 'compact', insert: '/compact', descriptionKey: 'cmd.compact.desc' },
  { id: 'files', insert: '/files', descriptionKey: 'cmd.files.desc' },
  { id: 'terminal', insert: '/terminal', descriptionKey: 'cmd.terminal.desc' },
  { id: 'mcp', insert: '/mcp', descriptionKey: 'cmd.mcp.desc' },
  { id: 'import', insert: '/import', descriptionKey: 'cmd.import.desc' },
  { id: 'theme', insert: '/theme', descriptionKey: 'cmd.theme.desc' },
  { id: 'clear', insert: '/clear', descriptionKey: 'cmd.clear.desc' },
  { id: 'consolelog', insert: '/consolelog', descriptionKey: 'cmd.consolelog.desc' },
  { id: 'help', insert: '/help', descriptionKey: 'cmd.help.desc' },
];

export function findCommand(id: string): ComposerCommand | undefined {
  const name = id.startsWith('/') ? id.slice(1) : id;
  return COMMANDS.find((command) => command.id === name);
}

/**
 * What the `/` menu filters against: the command name plus its localized
 * description, so `/theme`, `/主题` and `/外观` all find the same row.
 * The description is passed in (the caller owns the i18n lookup) to keep this
 * module free of imports — node's type-stripping tests import it directly.
 */
export function commandSearchText(command: ComposerCommand, description: string): string {
  return `${command.insert} ${command.id} ${description}`;
}
