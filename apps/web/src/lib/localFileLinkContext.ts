import { createContext, useContext } from 'react';

/** Opens the read-only link preview for one local file path. */
export type OpenLocalFile = (path: string) => void;

/**
 * T1378: the console-level handler Markdown uses to open a local file link.
 * `null` means "no preview surface here" — file links then render as plain
 * text instead of dead buttons (or navigating the SPA to a `file://` URL).
 *
 * Kept in its own module so `Markdown` and the dialog provider can both import
 * it without a cycle (`Markdown` ← `LinkPreviewDialog` for markdown previews).
 */
export const LocalFileLinkContext = createContext<OpenLocalFile | null>(null);

export function useOpenLocalFile(): OpenLocalFile | null {
  return useContext(LocalFileLinkContext);
}
