import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  buildRepoMap,
  clearRepoMapCache,
  formatRepoMapMarkdown
} from '../src/runtime/repo-map.js';

const tempDirs = [];

async function makeTempDir(prefix = 'repo-map-lsp-test-') {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function writeFixtureFiles(root, files) {
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(root, relPath);
    await mkdir(path.dirname(absPath), { recursive: true });
    await writeFile(absPath, content, 'utf8');
  }
}

afterEach(async () => {
  clearRepoMapCache();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe('buildRepoMap LSP enrichment', () => {
  it('enriches top-ranked files with nested DocumentSymbol and flat SymbolInformation entries', async () => {
    const root = await makeTempDir();
    await writeFixtureFiles(root, {
      'src/order-service.ts': [
        'export class OrderService {',
        '  createOrder() {}',
        '}',
        'export const regexOnlyFlag = true;'
      ].join('\n'),
      'src/billing.js': [
        'export function computeTotal() {}'
      ].join('\n'),
      'src/notes.py': [
        'class NoteStore:',
        '    def save(self):',
        '        pass'
      ].join('\n'),
      'src/OrderMapper.xml': '<mapper namespace="com.acme.OrderMapper"><select id="find">SELECT 1</select></mapper>'
    });

    const queries = [];
    const mockLspManager = {
      getStatus() {
        return { available: true };
      },
      async query(params) {
        queries.push(params);
        if (params.filePath.endsWith('order-service.ts')) {
          return {
            ok: true,
            available: true,
            language: 'typescript',
            action: 'symbols',
            filePath: params.filePath,
            result: [
              {
                name: 'OrderService',
                kind: 5, // Class
                children: [
                  {
                    name: 'createOrder',
                    kind: 6, // Method
                    children: [
                      { name: 'localScratchVar', kind: 13 } // Local variable inside method -> skipped
                    ]
                  },
                  { name: 'cancelOrder', kind: 6 }
                ]
              }
            ]
          };
        }
        if (params.filePath.endsWith('billing.js')) {
          return {
            ok: true,
            available: true,
            language: 'typescript',
            action: 'symbols',
            filePath: params.filePath,
            result: [
              { name: 'InvoiceCalc', kind: 5 }, // Class
              { name: 'computeTotal', kind: 12 }, // Function
              { name: 'applyTax', kind: 6, containerName: 'InvoiceCalc' }, // Method with containerName
              { name: 'InvoiceCalc.finalize', kind: 6, containerName: 'InvoiceCalc' } // Already prefixed
            ]
          };
        }
        return {
          ok: true,
          available: true,
          language: 'python',
          action: 'symbols',
          filePath: params.filePath,
          result: []
        };
      }
    };

    const result = await buildRepoMap({
      workspaceRoot: root,
      lspManager: mockLspManager,
      lspMaxFiles: 6
    });

    assert.equal(result.cached, false);
    assert.equal(result.lspEnrichedCount, 2);
    assert.ok(queries.every((q) => q.action === 'symbols'));
    assert.ok(!queries.some((q) => q.filePath.endsWith('.xml')));
    assert.ok(result.markdown.includes('lspEnriched: 2'));

    const orderFile = result.files.find((f) => f.path === 'src/order-service.ts');
    assert.ok(orderFile);
    assert.equal(orderFile.symbolSource, 'lsp+regex');
    assert.deepEqual(orderFile.symbols.slice(0, 3), [
      'class OrderService',
      'method OrderService.createOrder',
      'method OrderService.cancelOrder'
    ]);
    assert.ok(orderFile.symbols.includes('export const regexOnlyFlag'));
    assert.ok(!orderFile.symbols.includes('export class OrderService'));
    assert.ok(!orderFile.symbols.includes('OrderService.createOrder'));
    assert.ok(!orderFile.symbols.some((s) => s.includes('localScratchVar')));

    const billingFile = result.files.find((f) => f.path === 'src/billing.js');
    assert.ok(billingFile);
    assert.equal(billingFile.symbolSource, 'lsp+regex');
    assert.deepEqual(billingFile.symbols, [
      'class InvoiceCalc',
      'function computeTotal',
      'method InvoiceCalc.applyTax',
      'method InvoiceCalc.finalize'
    ]);

    const notesFile = result.files.find((f) => f.path === 'src/notes.py');
    assert.ok(notesFile);
    assert.equal(notesFile.symbolSource, 'regex');
  });

  it('matches real lsp-client.js getStatus() object shape and skips unavailable language servers', async () => {
    const root = await makeTempDir();
    await writeFixtureFiles(root, {
      'src/app.ts': 'export function start() {}\n',
      'src/worker.py': 'def run():\n    pass\n'
    });

    const queries = [];
    const mockLspManager = {
      getStatus() {
        return {
          available: { typescript: '/usr/bin/typescript-language-server', python: null },
          running: []
        };
      },
      async query(params) {
        queries.push(params);
        return {
          ok: true,
          available: true,
          language: 'typescript',
          action: 'symbols',
          filePath: params.filePath,
          result: [{ name: 'start', kind: 12 }]
        };
      }
    };

    const result = await buildRepoMap({ workspaceRoot: root, lspManager: mockLspManager });
    assert.equal(queries.length, 1);
    assert.ok(queries[0].filePath.endsWith('app.ts'));
    assert.equal(result.lspEnrichedCount, 1);
    assert.equal(result.files.find((f) => f.path === 'src/app.ts')?.symbolSource, 'lsp+regex');
    assert.equal(result.files.find((f) => f.path === 'src/worker.py')?.symbolSource, 'regex');
  });

  it('falls back gracefully without querying when lspManager reports available: false', async () => {
    const root = await makeTempDir();
    await writeFixtureFiles(root, {
      'src/service.js': 'export class Service { run() {} }\n'
    });

    let queryCalls = 0;
    const mockLspManager = {
      getStatus() {
        return { available: false };
      },
      async query() {
        queryCalls += 1;
        throw new Error('should not be called');
      }
    };

    const result = await buildRepoMap({ workspaceRoot: root, lspManager: mockLspManager });
    assert.equal(queryCalls, 0);
    assert.equal(result.lspEnrichedCount, 0);
    assert.ok(!result.markdown.includes('lspEnriched'));
    assert.equal(result.files[0].symbolSource, 'regex');
    assert.ok(result.files[0].symbols.includes('export class Service'));
  });

  it('falls back gracefully on LSP query throw and bounded timeout (lspTimeoutMs: 50)', async () => {
    const root = await makeTempDir();
    await writeFixtureFiles(root, {
      'src/throwing.js': 'export function throwCase() {}\n',
      'src/slow.js': 'export function slowCase() {}\n',
      'src/ok.js': 'export function okCase() {}\n'
    });

    const mockLspManager = {
      getStatus() {
        return { available: true };
      },
      query({ filePath }) {
        if (filePath.endsWith('throwing.js')) {
          return Promise.reject(new Error('LSP crashed'));
        }
        if (filePath.endsWith('slow.js')) {
          return new Promise((resolve) => {
            const timer = setTimeout(() => {
              resolve({ ok: true, result: [{ name: 'tooLate', kind: 12 }] });
            }, 2000);
            timer.unref?.();
          });
        }
        return Promise.resolve({
          ok: true,
          result: [{ name: 'okCase', kind: 12 }, { name: 'lspAdded', kind: 12 }]
        });
      }
    };

    const start = Date.now();
    const result = await buildRepoMap({
      workspaceRoot: root,
      lspManager: mockLspManager,
      lspTimeoutMs: 50
    });
    const elapsed = Date.now() - start;

    assert.ok(elapsed < 1500, `Expected timeout fallback well under 1500ms, got ${elapsed}ms`);
    assert.equal(result.lspEnrichedCount, 1);

    const throwingFile = result.files.find((f) => f.path === 'src/throwing.js');
    assert.equal(throwingFile?.symbolSource, 'regex');
    assert.ok(throwingFile?.symbols.includes('export function throwCase'));

    const slowFile = result.files.find((f) => f.path === 'src/slow.js');
    assert.equal(slowFile?.symbolSource, 'regex');
    assert.ok(slowFile?.symbols.includes('export function slowCase'));
    assert.ok(!slowFile?.symbols.some((s) => s.includes('tooLate')));

    const okFile = result.files.find((f) => f.path === 'src/ok.js');
    assert.equal(okFile?.symbolSource, 'lsp+regex');
    assert.deepEqual(okFile?.symbols, ['function okCase', 'function lspAdded']);
  });

  it('distinguishes cache keys between un-enriched and LSP-enriched calls', async () => {
    const root = await makeTempDir();
    await writeFixtureFiles(root, {
      'src/index.js': 'export function main() {}\n'
    });

    const plain = await buildRepoMap({ workspaceRoot: root });
    assert.equal(plain.cached, false);
    assert.equal(plain.lspEnrichedCount, 0);
    assert.equal(plain.files[0].symbolSource, 'regex');

    const mockLspManager = {
      getStatus() {
        return { available: true };
      },
      async query() {
        return {
          ok: true,
          result: [{ name: 'main', kind: 12 }, { name: 'bootHelper', kind: 12 }]
        };
      }
    };

    // Enabling LSP must not hit the un-enriched cached entry
    const enriched = await buildRepoMap({ workspaceRoot: root, lspManager: mockLspManager });
    assert.equal(enriched.cached, false);
    assert.equal(enriched.lspEnrichedCount, 1);
    assert.equal(enriched.files[0].symbolSource, 'lsp+regex');
    assert.ok(enriched.files[0].symbols.includes('function bootHelper'));

    // Repeating LSP call hits the LSP-enriched cached entry
    const enrichedCached = await buildRepoMap({ workspaceRoot: root, lspManager: mockLspManager });
    assert.equal(enrichedCached.cached, true);
    assert.equal(enrichedCached.lspEnrichedCount, 1);

    // Repeating un-enriched call hits the un-enriched cached entry
    const plainCached = await buildRepoMap({ workspaceRoot: root });
    assert.equal(plainCached.cached, true);
    assert.equal(plainCached.lspEnrichedCount, 0);
    assert.equal(plainCached.files[0].symbolSource, 'regex');

    // Disabling enrichment explicitly also uses the un-enriched key
    const disabled = await buildRepoMap({ workspaceRoot: root, lspManager: mockLspManager, enrichWithLsp: false });
    assert.equal(disabled.cached, true);
    assert.equal(disabled.lspEnrichedCount, 0);

    // formatRepoMapMarkdown emits lspEnriched note when result has lspEnrichedCount > 0
    const md = formatRepoMapMarkdown({
      root,
      totalFilesScanned: 1,
      lspEnrichedCount: 1,
      files: [{ path: 'src/index.js', language: 'javascript', symbols: ['function main'], lines: 1 }]
    });
    assert.ok(md.includes('lspEnriched: 1'));

    // When files carry explicit symbolSource and truncation drops enriched entries, header reflects included files
    const mdTruncated = formatRepoMapMarkdown({
      root,
      totalFilesScanned: 2,
      lspEnrichedCount: 1,
      files: [
        { path: 'src/a.js', language: 'javascript', symbols: ['export function a'], symbolSource: 'regex', lines: 1 },
        { path: 'src/b.js', language: 'javascript', symbols: ['function b'], symbolSource: 'lsp+regex', lines: 1 }
      ]
    }, { maxFiles: 1 });
    assert.ok(!mdTruncated.includes('lspEnriched'));
  });

  it('clamps lspMaxFiles to 1..12', async () => {
    const root = await makeTempDir();
    const files = {};
    for (let i = 0; i < 15; i += 1) {
      files[`src/mod_${i}.js`] = `export function fn_${i}() {}\n`;
    }
    await writeFixtureFiles(root, files);

    const queried = [];
    const mockLspManager = {
      getStatus() {
        return { available: true };
      },
      async query(params) {
        queried.push(params.filePath);
        return { ok: true, result: [{ name: 'enriched', kind: 12 }] };
      }
    };

    const result = await buildRepoMap({
      workspaceRoot: root,
      lspManager: mockLspManager,
      lspMaxFiles: 50
    });
    assert.equal(queried.length, 12);
    assert.equal(result.lspEnrichedCount, 12);

    clearRepoMapCache(root);
    queried.length = 0;
    const minResult = await buildRepoMap({
      workspaceRoot: root,
      lspManager: mockLspManager,
      lspMaxFiles: 0
    });
    assert.equal(queried.length, 1);
    assert.equal(minResult.lspEnrichedCount, 1);
  });
});
