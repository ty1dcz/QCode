import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  validateCdpEndpoint,
  parseDevToolsActivePort,
  discoverLocalCdpEndpoints,
  createCdpManager,
  createCdpPack
} from '../src/tools/pack-cdp.js';
import { normalizeCdpStatus } from '../public/js/agent-modals.js';
import { extractContextTokensFromMetrics } from '../public/js/state.js';

describe('CDP endpoint validation and DevToolsActivePort auto-discovery', () => {
  test('validateCdpEndpoint preserves ws/wss browser paths while keeping http origins normalized', () => {
    assert.equal(validateCdpEndpoint('http://127.0.0.1:9222'), 'http://127.0.0.1:9222');
    assert.equal(validateCdpEndpoint('http://127.0.0.1:9222/json/version'), 'http://127.0.0.1:9222');
    assert.equal(validateCdpEndpoint('ws://127.0.0.1:9222'), 'http://127.0.0.1:9222');
    assert.equal(
      validateCdpEndpoint('ws://127.0.0.1:9222/devtools/browser/ea22b8b6-da06-495e-9827-a3f2e962d5b6'),
      'ws://127.0.0.1:9222/devtools/browser/ea22b8b6-da06-495e-9827-a3f2e962d5b6'
    );

    assert.throws(() => validateCdpEndpoint('ws://127.0.0.1:9222/devtools/browser/../evil'));
    assert.throws(() => validateCdpEndpoint('ws://127.0.0.1:9222/devtools/browser/abc?token=1'));
    assert.throws(() => validateCdpEndpoint('ws://evil.example.com:9222/devtools/browser/abc'));
    assert.throws(() => validateCdpEndpoint('ws://169.254.169.254:9222/devtools/browser/abc'));
  });

  test('parseDevToolsActivePort parses valid files and rejects malformed inputs', () => {
    const parsed = parseDevToolsActivePort('9222\n/devtools/browser/ea22b8b6-da06-495e-9827-a3f2e962d5b6\n');
    assert.deepEqual(parsed, {
      port: 9222,
      wsPath: '/devtools/browser/ea22b8b6-da06-495e-9827-a3f2e962d5b6',
      wsUrl: 'ws://127.0.0.1:9222/devtools/browser/ea22b8b6-da06-495e-9827-a3f2e962d5b6'
    });

    assert.equal(parseDevToolsActivePort(''), null);
    assert.equal(parseDevToolsActivePort('not-a-port\n/devtools/browser/abc'), null);
    assert.equal(parseDevToolsActivePort('70000\n/devtools/browser/abc'), null);
    assert.equal(parseDevToolsActivePort('9222\n/devtools/page/abc'), null);
    assert.equal(parseDevToolsActivePort('9222\n/devtools/browser/../abc'), null);
  });

  test('discoverLocalCdpEndpoints skips stale ports and deduplicates live entries', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'q-cdp-test-'));
    try {
      const liveFile = path.join(dir, 'live');
      const staleFile = path.join(dir, 'stale');
      await writeFile(liveFile, '9222\n/devtools/browser/live-id\n', 'utf8');
      await writeFile(staleFile, '9333\n/devtools/browser/stale-id\n', 'utf8');

      const found = await discoverLocalCdpEndpoints({
        candidates: [
          { browser: 'Google Chrome', filePath: staleFile },
          { browser: 'Google Chrome', filePath: liveFile },
          { browser: 'Duplicate Chrome', filePath: liveFile }
        ],
        checkPort: async (_host, port) => port === 9222
      });

      assert.equal(found.length, 1);
      assert.equal(found[0].browser, 'Google Chrome');
      assert.equal(found[0].wsUrl, 'ws://127.0.0.1:9222/devtools/browser/live-id');
      assert.equal(found[0].source, 'devtools-active-port');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('createCdpManager falls back to DevToolsActivePort when /json/version returns 404', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response('', { status: 404 });

    const wsUrl = 'ws://127.0.0.1:9222/devtools/browser/chrome-136-id';
    let connectedTarget = null;
    let connectedTimeout = null;
    const fakeBrowser = {
      isConnected: () => true,
      contexts: () => [{ pages: () => [] }],
      version: () => 'Chrome/136.0.0.0',
      on: () => {},
      close: async () => {}
    };

    try {
      const manager = createCdpManager({
        discoverEndpoints: async () => [{
          browser: 'Google Chrome',
          port: 9222,
          wsPath: '/devtools/browser/chrome-136-id',
          wsUrl,
          endpoint: wsUrl,
          source: 'devtools-active-port'
        }],
        connectOverCDP: async (target, opts) => {
          connectedTarget = target;
          connectedTimeout = opts?.timeout;
          return fakeBrowser;
        }
      });

      const probed = await manager.probe();
      assert.equal(probed.reachable, true);
      assert.equal(probed.autoDetected, true);
      assert.equal(probed.source, 'devtools-active-port');
      assert.equal(probed.endpoint, wsUrl);
      assert.equal(probed.browser, 'Google Chrome');

      const conn = await manager.connect();
      assert.equal(conn.connected, true);
      assert.equal(conn.endpoint, wsUrl);
      assert.equal(conn.source, 'devtools-active-port');
      assert.equal(connectedTarget, wsUrl);
      assert.ok(connectedTimeout >= 15_000, 'WS DevToolsActivePort connect timeout should allow Allow prompt');

      // Explicit non-matching port must not silently hijack a different port.
      const miss = await manager.probe('http://127.0.0.1:9999');
      assert.equal(miss.reachable, false);
      assert.equal(miss.endpoint, 'http://127.0.0.1:9999');
      assert.match(miss.error, /404/);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('normalizeCdpStatus merges probe reachability, autoDetected, note, and error fields', () => {
    const normalized = normalizeCdpStatus({
      config: { endpoint: 'http://127.0.0.1:9222', allowInChat: true },
      status: { connected: false, endpoint: 'http://127.0.0.1:9222', tabs: [], tabCount: 0, activeTabIndex: 0 },
      probe: {
        reachable: true,
        autoDetected: true,
        source: 'devtools-active-port',
        browser: 'Google Chrome',
        endpoint: 'ws://127.0.0.1:9222/devtools/browser/abc',
        note: 'allow dialog',
        tabs: []
      }
    });

    assert.equal(normalized.connected, false);
    assert.equal(normalized.reachable, true);
    assert.equal(normalized.autoDetected, true);
    assert.equal(normalized.source, 'devtools-active-port');
    assert.equal(normalized.browser, 'Google Chrome');
    assert.equal(normalized.endpoint, 'ws://127.0.0.1:9222/devtools/browser/abc');
    assert.equal(normalized.allowInChat, true);
    assert.equal(normalized.note, 'allow dialog');
  });

  test('cdp_navigate strips ANSI escape codes from Playwright error logs', async () => {
    const fakeManager = {
      getActivePage: async () => ({
        goto: async () => {
          throw new Error('page.goto: net::ERR_CONNECTION_REFUSED at http://127.0.0.1:63803/\nCall log:\n\u001b[2m  - navigating to "http://127.0.0.1:63803/"\u001b[22m\n');
        },
        url: () => 'about:blank'
      }),
      handlePotentialDisconnect: () => false
    };
    const tools = createCdpPack({ cdpManager: fakeManager });
    const nav = tools.find((t) => t.name === 'cdp_navigate');
    const res = await nav.execute({ url: 'http://127.0.0.1:63803/' });
    assert.equal(res.isError, true);
    assert.equal(/\u001b\[/.test(res.content), false);
    assert.equal(/\u001b\[/.test(res.details?.error || ''), false);
    assert.match(res.content, /navigating to "http:\/\/127\.0\.0\.1:63803\/"/);
  });

  test('extractContextTokensFromMetrics prefers single-round contextTokens/lastPromptTokens over cumulative sums', () => {
    assert.equal(
      extractContextTokensFromMetrics(
        { promptTokens: 286702, completionTokens: 3711, lastPromptTokens: 33514, contextTokens: 33750 },
        null,
        { allowCumulativeFallback: false }
      ),
      33750
    );
    assert.equal(
      extractContextTokensFromMetrics(
        { promptTokens: 286702, completionTokens: 3711, lastPromptTokens: 33514 },
        null,
        { allowCumulativeFallback: false }
      ),
      33514
    );
    assert.equal(
      extractContextTokensFromMetrics(
        { promptTokens: 286702, completionTokens: 3711 },
        null,
        { allowCumulativeFallback: false }
      ),
      0
    );
    assert.equal(
      extractContextTokensFromMetrics(
        { promptTokens: 12000, completionTokens: 300 },
        null,
        { allowCumulativeFallback: true }
      ),
      12300
    );
  });
});
