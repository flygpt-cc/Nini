import { createContext, useContext } from 'react';

/** Opens the read-only link preview for one local file path. */
export type OpenLocalFile = (path: string) => void;

/**
 * T1378: the per-chat-screen handler `Markdown` uses for `file-link` tokens.
 * `null` means "no preview surface here" — file links render as plain text
 * (and the preview's own markdown wraps in a `null` provider so a link inside
 * a preview never opens another modal recursively).
 */
export const LocalFilePreviewContext = createContext<OpenLocalFile | null>(null);

export function useLocalFilePreview(): OpenLocalFile | null {
  return useContext(LocalFilePreviewContext);
}
