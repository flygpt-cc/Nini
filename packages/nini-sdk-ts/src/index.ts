/** Nini TypeScript SDK (skeleton). */

export const PROTOCOL_VERSION = 1;

export interface NiniClientOptions {
  baseUrl: string;
  token?: string;
}

/**
 * HTTP/WebSocket client for nini-service.
 *
 * The transport is intentionally not implemented yet; N3/N6 will fill it in.
 */
export class NiniClient {
  readonly baseUrl: string;
  readonly token?: string;

  constructor({ baseUrl, token }: NiniClientOptions) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.token = token;
  }
}
