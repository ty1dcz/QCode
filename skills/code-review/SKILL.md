---
name: code-review
description: Review local git changes for correctness, edge cases, security, and maintainability using git_diff and read.
---

# Code Review Checklist

Use this workflow when asked to review diffs, pull requests, or pending local changes.

## 1. Gather Context
- Run `git_status` to identify staged, unstaged, and untracked files.
- Run `git_diff` to inspect the exact hunks before commenting.
- Use `read` (with `offset` / `limit`) around every modified function to verify callers, invariants, and surrounding error handling—never review hunks in isolation.

## 2. Evaluate Key Areas
- **Correctness**: Off-by-one errors, null/undefined handling, async/await races, missing `return`s, swallowed errors.
- **Contracts & Compatibility**: Public export names, return shapes, schema/API compatibility, and unintended breaking changes.
- **Security & Safety**: Path traversal, command/SQL injection, unescaped HTML, leaked secrets, unbounded reads/loops.
- **Scope & Maintainability**: Unrelated edits, dead code, duplicated logic, unclear naming, or missing JSDoc/tests for new behavior.

## 3. Report Findings Clearly
- Lead with concrete, actionable issues ranked by severity (`bug`, `risk`, `nit`).
- Cite exact file paths, line numbers, and the failure scenario.
- Keep praise brief; if no issues are found, state clearly what was checked and any remaining test gaps.
