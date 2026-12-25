import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  buildRepoMap,
  clearRepoMapCache,
  extractFileSymbols,
  formatRepoMapMarkdown
} from '../src/runtime/repo-map.js';
import { classifyToolRisk } from '../src/runtime/permissions.js';
import { loadConfig } from '../src/config.js';
import { createAgentRuntime } from '../src/runtime/runtime.js';
import { createAppServer } from '../src/server.js';
import { createMockModel } from './mock-model.js';

const tempDirs = [];

async function makeTempDir(prefix = 'repo-map-test-') {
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

describe('extractFileSymbols', () => {
  it('extracts JS/TS exports, classes, methods, arrow functions, types, and relative imports', () => {
    const tsCode = [
      "import { helper } from './helper.js';",
      "import fs from 'node:fs';",
      "const cfg = require('../config');",
      'export interface UserDto {',
      '  id: string;',
      '}',
      'export type UserId = string;',
      'export enum Role {',
      '  Admin = "admin"',
      '}',
      'export class UserService {',
      '  async findById(id: string) {',
      '    return helper(id);',
      '  }',
      '  private normalize(name: string) {',
      '    return name.trim();',
      '  }',
      '}',
      'export function formatUser(u: UserDto) {',
      '  return u.id;',
      '}',
      'const buildKey = (id: string) => `${cfg}:${id}`;',
      'export default function handler() {}'
    ].join('\n');

    const res = extractFileSymbols(tsCode, 'src/services/user-service.ts');
    assert.equal(res.language, 'typescript');
    assert.ok(res.symbols.includes('export interface UserDto'));
    assert.ok(res.symbols.includes('export type UserId'));
    assert.ok(res.symbols.includes('export enum Role'));
    assert.ok(res.symbols.includes('export class UserService'));
    assert.ok(res.symbols.includes('UserService.findById'));
    assert.ok(res.symbols.includes('UserService.normalize'));
    assert.ok(res.symbols.includes('export function formatUser'));
    assert.ok(res.symbols.includes('const buildKey'));
    assert.ok(res.symbols.includes('export default function handler'));
    assert.ok(res.references.includes('./helper.js'));
    assert.ok(res.references.includes('../config'));
    assert.ok(!res.references.includes('node:fs'));
  });

  it('extracts Java + Spring annotations, records, mappings, and imports', () => {
    const javaCode = [
      'package com.acme.order;',
      'import com.acme.order.service.OrderService;',
      'import java.util.List;',
      '',
      '@RestController',
      '@RequestMapping("/api/orders")',
      'public class OrderController {',
      '  @GetMapping("/{id}")',
      '  public OrderDto getOrder(Long id) {',
      '    return null;',
      '  }',
      '  @PostMapping("/create")',
      '  protected OrderDto createOrder(OrderDto req) {',
      '    return req;',
      '  }',
      '}',
      '',
      'public record OrderDto(Long id, String code) {}'
    ].join('\n');

    const res = extractFileSymbols(javaCode, 'OrderController.java');
    assert.equal(res.language, 'java');
    assert.ok(res.symbols.includes('package com.acme.order'));
    assert.ok(res.symbols.includes('@RestController class OrderController'));
    assert.ok(res.symbols.includes('@GetMapping("/{id}") getOrder'));
    assert.ok(res.symbols.includes('@PostMapping("/create") createOrder'));
    assert.ok(res.symbols.includes('record OrderDto'));
    assert.ok(res.references.includes('OrderService'));
    assert.ok(res.references.includes('com.acme.order.service.OrderService'));
  });

  it('extracts Kotlin classes and functions', () => {
    const ktCode = [
      'package com.acme.user',
      'import com.acme.user.UserRepo',
      '@Service',
      'class UserService {',
      '  suspend fun fetchProfile(id: String): String = id',
      '}'
    ].join('\n');

    const res = extractFileSymbols(ktCode, 'UserService.kt');
    assert.equal(res.language, 'kotlin');
    assert.ok(res.symbols.includes('@Service class UserService'));
    assert.ok(res.symbols.includes('fun fetchProfile'));
    assert.ok(res.references.includes('UserRepo'));
  });

  it('extracts MyBatis XML mapper namespace and CRUD ids, skipping non-mapper XML', () => {
    const mapperXml = [
      '<?xml version="1.0" encoding="UTF-8" ?>',
      '<mapper namespace="com.acme.mapper.OrderMapper">',
      '  <select id="findById" resultType="com.acme.dto.OrderDto">',
      '    SELECT * FROM orders WHERE id = #{id}',
      '  </select>',
      '  <insert',
      '    id="insertOrder" parameterType="com.acme.dto.OrderDto">',
      '    INSERT INTO orders VALUES (#{id})',
      '  </insert>',
      '  <update id="updateStatus">UPDATE orders SET status = 1</update>',
      '  <delete id="deleteById">DELETE FROM orders WHERE id = #{id}</delete>',
      '</mapper>'
    ].join('\n');

    const res = extractFileSymbols(mapperXml, 'mapper/OrderMapper.xml');
    assert.equal(res.language, 'mybatis-xml');
    assert.ok(res.symbols.includes('mapper com.acme.mapper.OrderMapper'));
    assert.ok(res.symbols.includes('select findById'));
    assert.ok(res.symbols.includes('insert insertOrder'));
    assert.ok(res.symbols.includes('update updateStatus'));
    assert.ok(res.symbols.includes('delete deleteById'));
    assert.ok(res.references.includes('OrderMapper'));
    assert.ok(res.references.includes('OrderDto'));

    const pomXml = '<project><modelVersion>4.0.0</modelVersion><artifactId>demo</artifactId></project>';
    const pomRes = extractFileSymbols(pomXml, 'pom.xml');
    assert.equal(pomRes.language, 'xml');
    assert.deepEqual(pomRes.symbols, []);
  });

  it('extracts Python classes, methods, async defs, and imports', () => {
    const pyCode = [
      'import os',
      'from app.db import SessionLocal, get_user as fetch_user',
      '',
      'class UserRepo:',
      '    def find(self, uid):',
      '        return uid',
      '',
      '    async def save(self, data):',
      '        return data',
      '',
      'def standalone():',
      '    pass'
    ].join('\n');

    const res = extractFileSymbols(pyCode, 'repo.py');
    assert.equal(res.language, 'python');
    assert.ok(res.symbols.includes('class UserRepo'));
    assert.ok(res.symbols.includes('def UserRepo.find'));
    assert.ok(res.symbols.includes('async def UserRepo.save'));
    assert.ok(res.symbols.includes('def standalone'));
    assert.ok(res.references.includes('app.db'));
    assert.ok(res.references.includes('SessionLocal'));
    assert.ok(res.references.includes('get_user'));
  });

  it('extracts Go package, struct, interface, receiver methods, and plain functions', () => {
    const goCode = [
      'package server',
      '',
      'import (',
      '  "fmt"',
      '  "example.com/pkg/store"',
      ')',
      '',
      'type Handler interface {',
      '  Serve() error',
      '}',
      '',
      'type App struct {}',
      '',
      'func (a *App) Start(port int) error { return nil }',
      'func NewApp() *App { return &App{} }'
    ].join('\n');

    const res = extractFileSymbols(goCode, 'server.go');
    assert.equal(res.language, 'go');
    assert.ok(res.symbols.includes('package server'));
    assert.ok(res.symbols.includes('type Handler interface'));
    assert.ok(res.symbols.includes('type App struct'));
    assert.ok(res.symbols.includes('func (*App) Start'));
    assert.ok(res.symbols.includes('func NewApp'));
    assert.ok(res.references.includes('store'));
  });

  it('extracts Rust pub types, traits, functions, impls, and use/mod refs', () => {
    const rsCode = [
      'use crate::core::engine::Engine;',
      'mod helpers;',
      'pub struct Config { pub port: u16 }',
      'pub enum Mode { Fast, Safe }',
      'pub trait Runner { fn run(&self); }',
      'pub async fn start_server() {}',
      'fn internal_helper() {}',
      'impl Runner for Config {}'
    ].join('\n');

    const res = extractFileSymbols(rsCode, 'lib.rs');
    assert.equal(res.language, 'rust');
    assert.ok(res.symbols.includes('pub struct Config'));
    assert.ok(res.symbols.includes('pub enum Mode'));
    assert.ok(res.symbols.includes('pub trait Runner'));
    assert.ok(res.symbols.includes('pub fn start_server'));
    assert.ok(res.symbols.includes('fn internal_helper'));
    assert.ok(res.symbols.includes('impl Runner for Config'));
    assert.ok(res.references.includes('Engine'));
    assert.ok(res.references.includes('helpers'));
  });

  it('handles malformed, huge minified lines, and binary strings safely without throwing or hanging', () => {
    const minifiedLine = `const x = ${'a'.repeat(50_000)};export function hidden(){}`;
    const malformed = [
      minifiedLine,
      'export class {{{((([[[ broken',
      '/* unterminated comment',
      'export function afterComment() {}'
    ].join('\n');

    const start = Date.now();
    const res = extractFileSymbols(malformed, 'dist/huge.js');
    const elapsed = Date.now() - start;

    assert.ok(elapsed < 1000, `Extraction took too long: ${elapsed}ms`);
    assert.equal(res.skippedLines, 1);

    const binaryRes = extractFileSymbols('abc\0def\0export function nope(){}', 'bin.js');
    assert.deepEqual(binaryRes.symbols, []);
    assert.equal(binaryRes.lines, 0);
  });
});

describe('buildRepoMap', () => {
  it('skips DEFAULT_IGNORED_DIRS, dotfiles, minified bundles, non-mapper XML, and .gitignore matches', async () => {
    const root = await makeTempDir();
    await writeFixtureFiles(root, {
      '.gitignore': 'generated/\n*.gen.js\n',
      'src/app.js': 'export function boot() {}\n',
      'src/order-mapper.xml': '<mapper namespace="com.acme.OrderMapper"><select id="list">SELECT 1</select></mapper>',
      'src/pom.xml': '<project><artifactId>skip-me</artifactId></project>',
      'src/vendor.min.js': 'export function minified() {}\n',
      'src/foo.bundle.js': 'export function bundled() {}\n',
      'src/model.gen.js': 'export function ignoredByGitignore() {}\n',
      'generated/code.js': 'export function ignoredDir() {}\n',
      'node_modules/pkg/index.js': 'export function dep() {}\n',
      'target/classes/Main.java': 'public class Main {}\n',
      '.git/config.js': 'export function gitInternal() {}\n',
      '.hidden/secret.js': 'export function hidden() {}\n'
    });

    const map = await buildRepoMap({ workspaceRoot: root });
    const paths = map.files.map((f) => f.path);

    assert.ok(paths.includes('src/app.js'));
    assert.ok(paths.includes('src/order-mapper.xml'));
    assert.ok(!paths.includes('src/pom.xml'));
    assert.ok(!paths.includes('src/vendor.min.js'));
    assert.ok(!paths.includes('src/foo.bundle.js'));
    assert.ok(!paths.includes('src/model.gen.js'));
    assert.ok(!paths.some((p) => p.includes('generated/')));
    assert.ok(!paths.some((p) => p.includes('node_modules/')));
    assert.ok(!paths.some((p) => p.includes('target/')));
    assert.ok(!paths.some((p) => p.includes('.git/')));
    assert.ok(!paths.some((p) => p.includes('.hidden/')));
  });

  it('boosts ranking for heavily referenced files and focusQuery matches', async () => {
    const root = await makeTempDir();
    await writeFixtureFiles(root, {
      'src/core-billing.js': 'export function calculateInvoice() {}\n',
      'src/a.js': "import { calculateInvoice } from './core-billing.js';\nexport function runA() { return calculateInvoice(); }\n",
      'src/b.js': "import { calculateInvoice } from './core-billing.js';\nexport function runB() { return calculateInvoice(); }\n",
      'src/c.js': "import { calculateInvoice } from './core-billing.js';\nexport function runC() { return calculateInvoice(); }\n",
      'src/d.js': "import { calculateInvoice } from './core-billing.js';\nexport function runD() { return calculateInvoice(); }\n",
      'src/deep/sub/zeta-search.js': 'export function fuzzyVectorRank() {}\n'
    });

    const general = await buildRepoMap({ workspaceRoot: root });
    assert.equal(general.files[0].path, 'src/core-billing.js');

    const focused = await buildRepoMap({ workspaceRoot: root, focusQuery: 'fuzzyVectorRank' });
    assert.equal(focused.files[0].path, 'src/deep/sub/zeta-search.js');
  });

  it('enforces maxFiles and maxTokens budgets cleanly', async () => {
    const root = await makeTempDir();
    const files = {};
    for (let i = 0; i < 30; i += 1) {
      files[`src/module_${i}.js`] = [
        `export function alpha_${i}() {}`,
        `export function beta_${i}() {}`,
        `export function gamma_${i}() {}`,
        `export function delta_${i}() {}`,
        `export function epsilon_${i}() {}`
      ].join('\n');
    }
    await writeFixtureFiles(root, files);

    const byFiles = await buildRepoMap({ workspaceRoot: root, maxFiles: 5, maxTokens: 4000 });
    assert.equal(byFiles.fileCount, 5);
    assert.equal(byFiles.files.length, 5);
    assert.equal(byFiles.truncated, true);

    const byTokens = await buildRepoMap({ workspaceRoot: root, maxFiles: 60, maxTokens: 200 });
    assert.ok(byTokens.estimatedTokens <= 200, `Expected <= 200 tokens, got ${byTokens.estimatedTokens}`);
    assert.equal(byTokens.truncated, true);
    assert.ok(byTokens.fileCount < 30);

    const formatted = formatRepoMapMarkdown(byFiles, { maxTokens: 200, maxFiles: 3, includeScore: true });
    assert.ok(formatted.includes('# Repo Map:'));
    assert.ok(formatted.length > 0);
  });

  it('caches repeated calls and invalidates via clearRepoMapCache or dir changes', async () => {
    const root = await makeTempDir();
    await writeFixtureFiles(root, {
      'src/index.js': 'export function main() {}\n'
    });

    const first = await buildRepoMap({ workspaceRoot: root });
    assert.equal(first.cached, false);

    const second = await buildRepoMap({ workspaceRoot: root });
    assert.equal(second.cached, true);
    assert.equal(second.fileCount, first.fileCount);

    clearRepoMapCache(root);
    const third = await buildRepoMap({ workspaceRoot: root });
    assert.equal(third.cached, false);

    // Directory signature invalidation when a new top-level file appears
    await writeFile(path.join(root, 'extra.js'), 'export function extra() {}\n', 'utf8');
    const fourth = await buildRepoMap({ workspaceRoot: root });
    assert.equal(fourth.cached, false);
    assert.ok(fourth.files.some((f) => f.path === 'extra.js'));
  });

  it('rejects path traversal, null bytes, and escaping symlinks in subpath', async () => {
    const root = await makeTempDir();
    const outside = await makeTempDir();
    await writeFixtureFiles(root, { 'src/ok.js': 'export const ok = true;\n' });
    await writeFixtureFiles(outside, { 'secret.js': 'export const secret = 1;\n' });

    await assert.rejects(() => buildRepoMap({ workspaceRoot: root, subpath: '../' }), /escapes/i);
    await assert.rejects(() => buildRepoMap({ workspaceRoot: root, subpath: 'src/../../etc' }), /escapes/i);
    await assert.rejects(() => buildRepoMap({ workspaceRoot: root, subpath: outside }), /escapes/i);
    await assert.rejects(() => buildRepoMap({ workspaceRoot: root, subpath: 'src\0bad' }), /null byte/i);

    let symlinkCreated = false;
    const linkPath = path.join(root, 'escape-link');
    try {
      await symlink(outside, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
      symlinkCreated = true;
    } catch {
      // Skip symlink assertion if OS lacks privilege.
    }
    if (symlinkCreated) {
      await assert.rejects(() => buildRepoMap({ workspaceRoot: root, subpath: 'escape-link' }), /symlink|escapes/i);
    }
  });

  it('skips oversized files (> 512 KB) without failing', async () => {
    const root = await makeTempDir();
    const oversized = `export function big() {}\n${'x'.repeat(600 * 1024)}`;
    await writeFixtureFiles(root, {
      'src/small.js': 'export function small() {}\n',
      'src/big.js': oversized
    });

    const map = await buildRepoMap({ workspaceRoot: root });
    const paths = map.files.map((f) => f.path);
    assert.ok(paths.includes('src/small.js'));
    assert.ok(!paths.includes('src/big.js'));
  });
});

describe('repo_map runtime & HTTP integration', () => {
  it('classifies repo_map as read-only, keeps chat mode at 9 tools, and serves GET /api/workbench/repo-map with 403 traversal guard', async () => {
    assert.equal(classifyToolRisk('repo_map'), 'read');

    const root = await makeTempDir('repo-map-http-');
    await writeFixtureFiles(root, {
      'src/service.js': 'export class OrderService { createOrder() {} }\n'
    });

    const config = loadConfig({
      port: 0,
      sessionStore: 'sqlite',
      sqliteDbPath: '',
      sessionDir: '.agent-sessions',
      outputDir: 'outputs',
      enabledToolPacks: 'all',
      workspaceRoot: root
    });
    const mockModel = createMockModel([
      { content: 'ok' }
    ]);
    const runtime = createAgentRuntime({
      appRoot: root,
      workspaceRoot: root,
      enabledPacks: 'all',
      config,
      model: mockModel
    });
    await runtime.init();
    const appServer = createAppServer({ runtime, config });

    try {
      await new Promise((resolve, reject) => {
        appServer.server.once('error', reject);
        appServer.server.listen(0, '127.0.0.1', () => {
          appServer.server.off('error', reject);
          resolve();
        });
      });
      const { port } = appServer.server.address();
      const baseUrl = `http://127.0.0.1:${port}`;

      // HTTP endpoint returns ranked symbols
      const okRes = await fetch(`${baseUrl}/api/workbench/repo-map?focus=OrderService&maxTokens=600`);
      assert.equal(okRes.status, 200);
      const okBody = await okRes.json();
      assert.equal(okBody.fileCount, 1);
      assert.ok(String(okBody.markdown).includes('OrderService'));

      // Traversal rejected with 403
      const badRes = await fetch(`${baseUrl}/api/workbench/repo-map?subpath=../`);
      assert.equal(badRes.status, 403);

      // Chat mode stays strictly 9 tools (repo_map excluded)
      const chat = await runtime.createSession(root, { mode: 'chat' });
      await runtime.runStream({ sessionId: chat.sessionId, message: 'hello' });
      const chatTools = (mockModel.calls[0].tools || []).map((t) => t?.name ?? t?.function?.name);
      assert.equal(chatTools.length, 9);
      assert.ok(!chatTools.includes('repo_map'));

      // Project mode exposes repo_map
      const projTools = runtime._hookedTools.map((t) => t.name);
      assert.ok(projTools.includes('repo_map'));
    } finally {
      await appServer.close();
    }
  });
});
