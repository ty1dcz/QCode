import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  parseSkillFrontmatter,
  discoverSkills,
  formatSkillsPromptSection,
  createSkillsExtension
} from '../src/runtime/skills.js';
import { ExtensionHost, ToolRegistry } from '../src/runtime/extensions.js';
import { assembleSystemPrompt } from '../src/runtime/prompt-loader.js';
import { createTools } from '../src/tools/index.js';

/**
 * Create a temporary directory and register cleanup.
 * @returns {string}
 */
function makeTempDir() {
  return mkdtempSync(path.join(os.tmpdir(), 'pi-skills-test-'));
}

/**
 * Write a `SKILL.md` file at `<baseDir>/<relPath>`.
 * @param {string} baseDir
 * @param {string} relPath
 * @param {string} content
 * @returns {string}
 */
function writeSkill(baseDir, relPath, content) {
  const fullPath = path.join(baseDir, relPath);
  mkdirSync(path.dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content, 'utf8');
  return fullPath;
}

describe('parseSkillFrontmatter', () => {
  test('parses single-line unquoted fields and body', () => {
    const md = `---
name: sample-skill
description: Does something useful # trailing comment
version: 1.0
---

# Heading
Follow these steps.
`;
    const parsed = parseSkillFrontmatter(md);
    assert.equal(parsed.name, 'sample-skill');
    assert.equal(parsed.description, 'Does something useful');
    assert.equal(parsed.frontmatter.version, '1.0');
    assert.equal(parsed.body, '# Heading\nFollow these steps.');
  });

  test('parses double-quoted and single-quoted strings with escapes', () => {
    const md = `---
name: "quoted-skill"
description: "Uses \\"quotes\\", #hash, and\\nnewline"
note: 'It''s single-quoted'
---
Body text.`;
    const parsed = parseSkillFrontmatter(md);
    assert.equal(parsed.name, 'quoted-skill');
    assert.equal(parsed.description, 'Uses "quotes", #hash, and\nnewline');
    assert.equal(parsed.frontmatter.note, "It's single-quoted");
    assert.equal(parsed.body, 'Body text.');
  });

  test('parses folded (>, >-) and literal (|, |-) block scalars', () => {
    const md = `---
name: block-skill
description: >
  First folded line
  second folded line.

  New paragraph here.
checklist: |-
  step 1
  step 2
---
# Steps`;
    const parsed = parseSkillFrontmatter(md);
    assert.equal(parsed.name, 'block-skill');
    assert.equal(parsed.description, 'First folded line second folded line.\n\nNew paragraph here.');
    assert.equal(parsed.frontmatter.checklist, 'step 1\nstep 2');
    assert.equal(parsed.body, '# Steps');
  });

  test('handles UTF-8 BOM and CRLF line endings', () => {
    const md = '\uFEFF---\r\nname: win-skill\r\ndescription: Works on Windows\r\n---\r\n\r\nHello\r\nWorld\r\n';
    const parsed = parseSkillFrontmatter(md);
    assert.equal(parsed.name, 'win-skill');
    assert.equal(parsed.description, 'Works on Windows');
    assert.equal(parsed.body, 'Hello\nWorld');
  });

  test('returns empty metadata when frontmatter is missing or unclosed', () => {
    const noHeader = '# Just markdown\nNo frontmatter here.';
    assert.deepEqual(parseSkillFrontmatter(noHeader), {
      name: '',
      description: '',
      body: noHeader,
      frontmatter: {}
    });

    const unclosed = '---\nname: broken\nno closing fence';
    assert.deepEqual(parseSkillFrontmatter(unclosed), {
      name: '',
      description: '',
      body: unclosed,
      frontmatter: {}
    });
  });
});

describe('discoverSkills', () => {
  test('discovers skills upward, respects .git boundary, and lets closer dirs override parents', () => {
    const tmp = makeTempDir();
    try {
      const aboveGit = path.join(tmp, 'outer');
      const repoRoot = path.join(aboveGit, 'repo');
      const subDir = path.join(repoRoot, 'packages', 'app');
      mkdirSync(path.join(repoRoot, '.git'), { recursive: true });
      mkdirSync(subDir, { recursive: true });

      // Above git root (should be ignored when stopAtGitRoot=true).
      writeSkill(
        aboveGit,
        'skills/outer-only/SKILL.md',
        '---\nname: outer-only\ndescription: Outside repo\n---\nOuter body'
      );

      // Repo root skills.
      writeSkill(
        repoRoot,
        'skills/shared/SKILL.md',
        '---\nname: shared\ndescription: Root version\n---\nRoot body'
      );
      writeSkill(
        repoRoot,
        'skills/root-only/SKILL.md',
        '---\nname: root-only\ndescription: From repo root\n---\nRoot only body'
      );

      // Subdir overrides `shared`, and `.pi/skills` overrides `skills` in the same dir.
      writeSkill(
        subDir,
        'skills/shared/SKILL.md',
        '---\nname: shared\ndescription: Subdir skills version\n---\nSubdir body'
      );
      writeSkill(
        subDir,
        '.pi/skills/shared/SKILL.md',
        '---\nname: shared\ndescription: Subdir .pi override\n---\nPI body'
      );
      writeSkill(
        subDir,
        '.pi/skills/local/SKILL.md',
        '---\nname: local\ndescription: Local skill\n---\nLocal body'
      );

      // Invalid / missing-name files should be skipped gracefully.
      writeSkill(subDir, 'skills/no-name/SKILL.md', '---\ndescription: Missing name\n---\nNope');
      writeSkill(subDir, 'skills/plain/SKILL.md', '# Not a frontmatter skill');
      writeFileSync(path.join(subDir, 'skills', 'README.txt'), 'ignore me', 'utf8');

      const scoped = discoverSkills(subDir);
      assert.deepEqual(
        scoped.map((s) => s.name),
        ['local', 'root-only', 'shared']
      );
      const shared = scoped.find((s) => s.name === 'shared');
      assert.equal(shared?.description, 'Subdir .pi override');
      assert.equal(shared?.body, 'PI body');

      // Disabling stopAtGitRoot includes skills above `.git`.
      const unbounded = discoverSkills(subDir, { stopAtGitRoot: false });
      assert.deepEqual(
        unbounded.map((s) => s.name),
        ['local', 'outer-only', 'root-only', 'shared']
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('supports extraDirs (direct and nested skills/) with workspace taking priority', () => {
    const tmp = makeTempDir();
    try {
      const workspace = path.join(tmp, 'ws');
      const extraDirect = path.join(tmp, 'extra-direct');
      const extraRoot = path.join(tmp, 'extra-root');
      mkdirSync(path.join(workspace, '.git'), { recursive: true });

      writeSkill(
        extraDirect,
        'alpha/SKILL.md',
        '---\nname: alpha\ndescription: From extra direct\n---\nExtra alpha'
      );
      writeSkill(
        extraRoot,
        'skills/beta/SKILL.md',
        '---\nname: beta\ndescription: From extra nested\n---\nExtra beta'
      );
      writeSkill(
        workspace,
        'skills/alpha/SKILL.md',
        '---\nname: alpha\ndescription: From workspace\n---\nWS alpha'
      );

      const skills = discoverSkills(workspace, { extraDirs: [extraDirect, extraRoot] });
      assert.deepEqual(skills.map((s) => s.name), ['alpha', 'beta']);
      assert.equal(skills[0].description, 'From workspace');
      assert.equal(skills[1].description, 'From extra nested');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('discovers sample code-review and repo-tour skills in repo root', () => {
    const repoRoot = path.resolve(import.meta.dirname, '..');
    const skills = discoverSkills(repoRoot);
    const names = skills.map((s) => s.name);
    assert.ok(names.includes('code-review'), `Expected code-review in ${names.join(', ')}`);
    assert.ok(names.includes('repo-tour'), `Expected repo-tour in ${names.join(', ')}`);
  });
});

describe('formatSkillsPromptSection', () => {
  test('returns empty string for empty list', () => {
    assert.equal(formatSkillsPromptSection([]), '');
  });

  test('formats concise pi-style listing with collapsed descriptions', () => {
    const output = formatSkillsPromptSection([
      {
        name: 'code-review',
        description: 'Review git\n   diffs carefully.',
        path: '/repo/skills/code-review/SKILL.md',
        dir: '/repo/skills/code-review',
        body: '',
        frontmatter: {}
      },
      {
        name: 'bare',
        description: '',
        path: '/repo/skills/bare/SKILL.md',
        dir: '/repo/skills/bare',
        body: '',
        frontmatter: {}
      }
    ]);

    assert.match(output, /^## Skills/m);
    assert.ok(output.includes('- code-review: Review git diffs carefully. (read /repo/skills/code-review/SKILL.md)'));
    assert.ok(output.includes('- bare (read /repo/skills/bare/SKILL.md)'));
  });
});

describe('createSkillsExtension', () => {
  test('integrates with ExtensionHost and ToolRegistry (valid and unknown load_skill)', async () => {
    const tmp = makeTempDir();
    try {
      mkdirSync(path.join(tmp, '.git'), { recursive: true });
      const skillPath = writeSkill(
        tmp,
        'skills/deploy-check/SKILL.md',
        '---\nname: deploy-check\ndescription: Pre-deploy verification checklist.\n---\nRun tests before deploying.'
      );

      const registry = new ToolRegistry();
      const host = new ExtensionHost({ registry, cwd: tmp });
      host.use(createSkillsExtension({ workspaceRoot: tmp }));

      assert.equal(registry.has('load_skill'), true);

      const sections = host.getPromptSections();
      assert.equal(sections.length, 1);
      assert.equal(sections[0].id, 'skills');
      assert.ok(sections[0].content.includes('deploy-check: Pre-deploy verification checklist.'));

      // Ensure assembleSystemPrompt does not duplicate the "## Skills" heading.
      const assembled = assembleSystemPrompt({
        basePrompt: 'Base prompt',
        extraSections: sections
      });
      assert.equal((assembled.match(/^## Skills$/gm) || []).length, 1);

      // Valid skill load.
      const okResult = await registry.execute('load_skill', { name: 'deploy-check' });
      assert.equal(okResult.isError, false);
      assert.ok(okResult.content.includes('# Skill: deploy-check'));
      assert.ok(okResult.content.includes('Run tests before deploying.'));
      assert.equal(okResult.details.path, skillPath);

      // Unknown skill returns clean isError: true with available list.
      const missingResult = await registry.execute('load_skill', { name: 'does-not-exist' });
      assert.equal(missingResult.isError, true);
      assert.match(missingResult.content, /Unknown skill.*does-not-exist/i);
      assert.ok(missingResult.content.includes('deploy-check'));
      assert.equal(missingResult.details.code, 'UNKNOWN_SKILL');

      // Empty skill name returns clean isError: true.
      const emptyResult = await registry.execute('load_skill', { name: '   ' });
      assert.equal(emptyResult.isError, true);
      assert.equal(emptyResult.details.code, 'INVALID_SKILL_NAME');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('plugs directly into createTools using api.cwd fallback', async () => {
    const repoRoot = path.resolve(import.meta.dirname, '..');
    const { registry, host } = createTools({
      workspaceRoot: repoRoot,
      enabledPacks: [],
      extensions: [createSkillsExtension()]
    });

    assert.equal(registry.has('load_skill'), true);
    assert.ok(host.getPromptSections().some((s) => s.id === 'skills' && s.content.includes('code-review')));

    const loaded = await registry.execute('load_skill', { name: 'code-review' });
    assert.equal(loaded.isError, false);
    assert.ok(loaded.content.includes('git_diff'));
  });
});
