/**
 * Local real-socket test server. v2 tests exercise actual cancellation
 * and handle cleanup against node:http instead of request interception.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ResolvedConfig } from '../../src/config/resolve.js';

export interface TestServer {
  /** Base origin, e.g. http://127.0.0.1:54321 */
  url: string;
  close(): Promise<void>;
}

export async function startServer(
  handler: http.RequestListener,
): Promise<TestServer> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  let closed = false;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => {
      if (closed) {
        return Promise.resolve();
      }
      closed = true;
      return new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}

/**
 * Hand-built config snapshot pointing at a local test server. The
 * public resolveConfig gate enforces HTTPS for custom gateways; the
 * transport trusts the resolved snapshot, so tests inject http roots.
 */
export function testConfig(baseURL: string): ResolvedConfig {
  return {
    apiKey: 'sk-test',
    workspace: undefined,
    region: 'cn-beijing',
    protocol: 'native',
    timeoutMs: 5_000,
    roots: {
      native: `${baseURL}/api/v1`,
      compatible: `${baseURL}/compatible-mode/v1`,
      anthropic: `${baseURL}/apps/anthropic`,
      usedLegacyGateway: false,
    },
    customGateway: true,
  };
}

export async function collectBytes(
  stream: AsyncIterable<Uint8Array>,
): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}