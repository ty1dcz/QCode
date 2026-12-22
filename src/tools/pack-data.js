import { mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, sep } from 'node:path';
import { CORE_MAX_WRITE_BYTES, createPathHelpers } from './core.js';

const MAX_DATA_READ_BYTES = 120 * 1024;

/**
 * Simple RFC-4180-compatible CSV parser supporting quotes, escaped quotes, and embedded newlines.
 * @param {string} text
 * @param {string} [delimiter]
 * @returns {string[][]}
 */
function parseCsv(text, delimiter = ',') {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '"' && quoted && text[index + 1] === '"') {
      field += '"';
      index += 1;
    } else if (char === '"') {
      quoted = !quoted;
    } else if (char === delimiter && !quoted) {
      row.push(field);
      field = '';
    } else if ((char === '\n' || char === '\r') && !quoted) {
      if (char === '\r' && text[index + 1] === '\n') index += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += char;
    }
  }
  if (field || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((current) => current.some((value) => value !== ''));
}

/**
 * Strip SQL comments, string literals, and quoted identifiers for safe static inspection.
 * @param {string} sql
 * @returns {string}
 */
function stripSqlLiteralsAndComments(sql) {
  let out = '';
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i];
    const next = sql[i + 1];
    // Line comment --
    if (ch === '-' && next === '-') {
      while (i < sql.length && sql[i] !== '\n') i += 1;
      out += ' ';
      continue;
    }
    // Block comment /* ... */
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i += 1;
      i += 1;
      out += ' ';
      continue;
    }
    // Single-quoted string literal ('...' with '' escape)
    if (ch === "'") {
      i += 1;
      while (i < sql.length) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (sql[i] === "'") break;
        i += 1;
      }
      out += " '' ";
      continue;
    }
    // Double-quoted identifier ("..." with "" escape)
    if (ch === '"') {
      i += 1;
      while (i < sql.length) {
        if (sql[i] === '"' && sql[i + 1] === '"') {
          i += 2;
          continue;
        }
        if (sql[i] === '"') break;
        i += 1;
      }
      out += ' "" ';
      continue;
    }
    out += ch;
  }
  return out;
}

/**
 * Ensure a SQL string is strictly a single read-only SELECT, WITH, or PRAGMA statement.
 * @param {string} sql
 * @returns {boolean}
 */
function isReadOnlySql(sql) {
  if (typeof sql !== 'string') return false;
  const stripped = stripSqlLiteralsAndComments(sql).trim();
  if (!stripped) return false;
  if (!/^(select|with|pragma)\b/i.test(stripped)) return false;
  // Disallow stacked statements after a semicolon (outside string literals/comments).
  const withoutTrailingSemi = stripped.replace(/;\s*$/, '');
  if (withoutTrailingSemi.includes(';')) return false;
  // Disallow mutating DML/DDL keywords (e.g. WITH ... DELETE FROM ... RETURNING *).
  if (/\b(insert|update|delete|replace|drop|alter|create|attach|detach|vacuum|reindex)\b/i.test(withoutTrailingSemi)) {
    return false;
  }
  // Disallow mutating PRAGMA assignments (e.g. PRAGMA journal_mode = WAL).
  if (/^pragma\b/i.test(withoutTrailingSemi) && withoutTrailingSemi.includes('=')) {
    return false;
  }
  return true;
}

/**
 * Create the data & utilities tool pack:
 * `get_current_time`, `calculator`, `read_json_file`, `write_json_file`, `read_csv_file`, `sqlite_query`.
 * @param {{ workspaceRoot?: string }} [options]
 */
export function createDataPack({ workspaceRoot = process.cwd() } = {}) {
  const { workspace, resolveFilePath, displayPath } = createPathHelpers(workspaceRoot);

  const isInsideDir = (baseDir, targetPath) => {
    const rel = relative(baseDir, targetPath);
    if (!rel) return true;
    if (isAbsolute(rel)) return false;
    return rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('../');
  };

  const resolveNearestRealpath = async (targetPath) => {
    let cursor = targetPath;
    while (true) {
      try {
        return await realpath(cursor);
      } catch (error) {
        if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') {
          return null;
        }
        const parent = dirname(cursor);
        if (parent === cursor) return null;
        cursor = parent;
      }
    }
  };

  const readText = async (filePath, maxBytes = MAX_DATA_READ_BYTES) => {
    const target = resolveFilePath(filePath);
    const info = await stat(target);
    if (!info.isFile()) throw new Error('只能读取文件，不能读取目录。');
    if (info.size > maxBytes) throw new Error(`文件太大，最多读取 ${maxBytes} 字节。`);
    return { target, content: await readFile(target, 'utf8') };
  };

  const writeText = async (filePath, content) => {
    const target = resolveFilePath(filePath);
    if (!isInsideDir(workspace, target)) {
      throw new Error(`write_json_file 路径超出工作区根目录: ${filePath}`);
    }
    const realWorkspace = await resolveNearestRealpath(workspace);
    const realTargetAncestor = await resolveNearestRealpath(dirname(target));
    if (realWorkspace && realTargetAncestor && !isInsideDir(realWorkspace, realTargetAncestor)) {
      throw new Error(`write_json_file 路径通过符号链接超出工作区根目录: ${filePath}`);
    }
    const bytes = Buffer.byteLength(content, 'utf8');
    if (bytes > CORE_MAX_WRITE_BYTES) {
      throw new Error(`文件太大，最多写入 ${CORE_MAX_WRITE_BYTES} 字节。`);
    }
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content, 'utf8');
    return { filePath: displayPath(target), bytes, ok: true };
  };

  return [
    {
      name: 'get_current_time',
      label: 'Current Time',
      description: 'Get the current local time for an IANA timezone.',
      promptSnippet: 'get_current_time: Get current local time in an IANA timezone.',
      parameters: {
        type: 'object',
        properties: { timeZone: { type: 'string' } },
        required: ['timeZone'],
        additionalProperties: false
      },
      execute: ({ timeZone }) => ({
        timeZone,
        iso: new Date().toLocaleString('sv-SE', { timeZone })
      })
    },
    {
      name: 'calculator',
      label: 'Calculator',
      description: 'Evaluate basic arithmetic using numbers and + - * / ( ) %.',
      promptSnippet: 'calculator: Evaluate basic arithmetic expressions.',
      parameters: {
        type: 'object',
        properties: { expression: { type: 'string' } },
        required: ['expression'],
        additionalProperties: false
      },
      execute: ({ expression }) => {
        if (typeof expression !== 'string' || !/^[0-9+\-*/().%\s]+$/.test(expression)) {
          throw new Error('Only basic arithmetic is allowed.');
        }
        return {
          expression,
          result: Function(`"use strict"; return (${expression})`)()
        };
      }
    },
    {
      name: 'read_json_file',
      label: 'Read JSON',
      description: 'Read and parse a JSON file.',
      promptSnippet: 'read_json_file: Read and parse a JSON file.',
      parameters: {
        type: 'object',
        properties: { filePath: { type: 'string' } },
        required: ['filePath'],
        additionalProperties: false
      },
      execute: async ({ filePath }) => {
        const result = await readText(filePath);
        return { filePath: displayPath(result.target), data: JSON.parse(result.content) };
      }
    },
    {
      name: 'write_json_file',
      label: 'Write JSON',
      description: 'Write an object as formatted JSON.',
      promptSnippet: 'write_json_file: Write formatted JSON to disk.',
      parameters: {
        type: 'object',
        properties: {
          filePath: { type: 'string', description: 'Output JSON file path. For new standalone exports without a user-specified path, use outputs/<filename>.json.' },
          data: { type: 'object' }
        },
        required: ['filePath', 'data'],
        additionalProperties: false
      },
      execute: ({ filePath, data }) => writeText(filePath, `${JSON.stringify(data, null, 2)}\n`)
    },
    {
      name: 'read_csv_file',
      label: 'Read CSV',
      description: 'Read a CSV file into rows. The first row is treated as headers by default.',
      promptSnippet: 'read_csv_file: Parse a CSV file into row objects or arrays.',
      parameters: {
        type: 'object',
        properties: {
          filePath: { type: 'string' },
          hasHeader: { type: 'boolean' },
          delimiter: { type: 'string' }
        },
        required: ['filePath'],
        additionalProperties: false
      },
      execute: async ({ filePath, hasHeader = true, delimiter = ',' }) => {
        const result = await readText(filePath);
        const rows = parseCsv(result.content, delimiter[0] || ',');
        const headers = hasHeader ? (rows.shift() || []) : [];
        const data = hasHeader
          ? rows.map((row) => Object.fromEntries(headers.map((header, index) => [header || `column_${index + 1}`, row[index] ?? ''])))
          : rows;
        return {
          filePath: displayPath(result.target),
          columns: headers,
          rowCount: data.length,
          rows: data
        };
      }
    },
    {
      name: 'sqlite_query',
      label: 'SQLite Query',
      description: 'Run a read-only SELECT, WITH, or PRAGMA query against a SQLite database.',
      promptSnippet: 'sqlite_query: Run a read-only SELECT/WITH/PRAGMA query via node:sqlite.',
      parameters: {
        type: 'object',
        properties: {
          databasePath: { type: 'string' },
          sql: { type: 'string' },
          params: { type: 'array', items: {} }
        },
        required: ['databasePath', 'sql'],
        additionalProperties: false
      },
      execute: async ({ databasePath, sql, params = [] }) => {
        if (!isReadOnlySql(sql)) {
          throw new Error('sqlite_query 只允许单条只读 SELECT、WITH 或 PRAGMA 查询。');
        }
        const { DatabaseSync } = await import('node:sqlite');
        const isMemory = databasePath === ':memory:';
        const target = isMemory ? ':memory:' : resolveFilePath(databasePath);
        const db = new DatabaseSync(target, { readOnly: !isMemory });
        try {
          const rows = db.prepare(sql).all(...(Array.isArray(params) ? params : []));
          return {
            databasePath: isMemory ? ':memory:' : displayPath(target),
            rows
          };
        } finally {
          db.close();
        }
      }
    }
  ];
}
