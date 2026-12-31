#!/usr/bin/env node
// Zero-dependency syntax & 3-layer architecture boundary verifier.
// Checks:
//  1. `node --check` on every tracked JS/MJS/CJS source file across src/, public/js/, scripts/, extensions/, desktop/
//  2. Strict 3-layer dependency rule:
//     - Layer 1 (src/ai/) must NEVER import src/core/, src/runtime/, src/tools/, src/routes/, or src/cs-demo/
//     - Layer 2 (src/core/) must NEVER import src/runtime/, src/tools/, src/routes/, or src/cs-demo/
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const SCAN_DIRS = ['src', path.join('public', 'js'), 'scripts', 'extensions', 'desktop'];
const SKIP_DIRS = new Set(['node_modules', '.pack-stage', 'dist', '.git']);
const VALID_EXTS = new Set(['.js', '.mjs', '.cjs']);

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(ent.name)) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(full, out);
    else if (ent.isFile() && VALID_EXTS.has(path.extname(ent.name).toLowerCase())) {
      out.push(full);
    }
  }
  return out;
}

const files = [];
for (const d of SCAN_DIRS) {
  walk(path.join(ROOT, d), files);
}

let syntaxFailures = 0;
let layerViolations = 0;

for (const file of files) {
  const rel = path.relative(ROOT, file).replace(/\\/g, '/');
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  } catch (err) {
    syntaxFailures += 1;
    console.error(`[SYNTAX ERROR] ${rel}:\n${err.stderr?.toString('utf8') || err.message}`);
  }

  // Enforce strict 3-layer boundary
  if (rel.startsWith('src/ai/') || rel.startsWith('src/core/')) {
    const content = fs.readFileSync(file, 'utf8');
    const imports = [...content.matchAll(/(?:import|export)\s+[^'"]*?\s+from\s+['"]([^'"]+)['"]/g)]
      .map((m) => m[1]);
    for (const spec of imports) {
      if (!spec.startsWith('.')) continue;
      const target = path.relative(ROOT, path.resolve(path.dirname(file), spec)).replace(/\\/g, '/');
      if (rel.startsWith('src/ai/') && !target.startsWith('src/ai/')) {
        layerViolations += 1;
        console.error(`[LAYER VIOLATION] Layer 1 (${rel}) imports outside src/ai/: ${target}`);
      }
      if (rel.startsWith('src/core/') && !(target.startsWith('src/core/') || target.startsWith('src/ai/'))) {
        layerViolations += 1;
        console.error(`[LAYER VIOLATION] Layer 2 (${rel}) imports forbidden layer: ${target}`);
      }
    }
  }
}

if (syntaxFailures > 0 || layerViolations > 0) {
  console.error(`\nCheck failed: ${syntaxFailures} syntax errors, ${layerViolations} layer violations (scanned ${files.length} files).`);
  process.exit(1);
}

console.log(`✓ Syntax & 3-layer architecture check passed across ${files.length} files (0 syntax errors, 0 layer violations).`);
