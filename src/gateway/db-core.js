'use strict';

/**
 * db-core.js — SQLite CLI 只读查询与文本格式化基础工具。
 */

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DB_PATH = process.env.MINIMAX_DB_PATH || path.join(os.homedir(), '.minimax/v2/sqlite/runtime-state.sqlite');
const SQLITE_BIN = process.env.MINIMAX_SQLITE_BIN || 'sqlite3';

function createSqlParamError(message) {
  const err = new Error(message);
  err.code = 'ERR_SQL_PARAM';
  return err;
}

function recordDbDebug(stage, error) {
  if (process.env.MINIMAX_MCP_DEBUG === '1') {
    const msg = error && error.message ? error.message : String(error);
    process.stderr.write(`[minimax-mcp:db-core:${stage}] ${msg}\n`);
  }
}

function dbExists() {
  try {
    return fs.statSync(DB_PATH).isFile();
  } catch (error) {
    if (error && error.code !== 'ENOENT') {
      recordDbDebug('dbExists', error);
    }
    return false;
  }
}

function safeParse(text, fallback = null) {
  if (typeof text !== 'string' || !text) return fallback;
  try {
    return JSON.parse(text);
  } catch (error) {
    recordDbDebug('safeParse', error);
    return fallback;
  }
}

/**
 * sqlite3 CLI 不支持把绑定参数放在 SQL 后面（多出来的 argv 会被当成下一条 SQL），
 * 所以这里把参数转义后直接内联。数字/布尔做严格校验，字符串用双写单引号转义，
 * 并将嵌入的 NUL 字节编码为 SQLite `char(0)` 拼接表达式，避免 execFileSync 因 argv 含 `\0` 崩溃。
 */
function literal(value) {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw createSqlParamError('非法数字参数');
    return String(value);
  }
  if (typeof value === 'boolean') return value ? '1' : '0';
  const escaped = String(value).replace(/'/g, "''");
  if (!escaped.includes('\0')) return `'${escaped}'`;
  return escaped.split('\0').map((part) => `'${part}'`).join(' || char(0) || ');
}

/**
 * 把 ? 占位符换成转义后的字面量。
 * 跳过单引号字符串、双引号/反引号/方括号标识符以及单行/多行 SQL 注释中的问号。
 */
function inlineParams(sql, params) {
  if (typeof sql !== 'string') {
    throw createSqlParamError('SQL 语句必须是字符串');
  }
  const list = Array.isArray(params) ? params : [];
  let out = '';
  let i = 0;
  let mode = 'code';

  for (let pos = 0; pos < sql.length; pos += 1) {
    const ch = sql[pos];
    const next = sql[pos + 1];

    if (mode === 'single') {
      out += ch;
      if (ch === "'") {
        if (next === "'") {
          out += "'";
          pos += 1;
        } else {
          mode = 'code';
        }
      }
      continue;
    }

    if (mode === 'double') {
      out += ch;
      if (ch === '"') {
        if (next === '"') {
          out += '"';
          pos += 1;
        } else {
          mode = 'code';
        }
      }
      continue;
    }

    if (mode === 'backtick') {
      out += ch;
      if (ch === '`') {
        if (next === '`') {
          out += '`';
          pos += 1;
        } else {
          mode = 'code';
        }
      }
      continue;
    }

    if (mode === 'bracket') {
      out += ch;
      if (ch === ']') mode = 'code';
      continue;
    }

    if (mode === 'line_comment') {
      out += ch;
      if (ch === '\n') mode = 'code';
      continue;
    }

    if (mode === 'block_comment') {
      out += ch;
      if (ch === '*' && next === '/') {
        out += '/';
        pos += 1;
        mode = 'code';
      }
      continue;
    }

    if (ch === "'") {
      mode = 'single';
      out += ch;
      continue;
    }
    if (ch === '"') {
      mode = 'double';
      out += ch;
      continue;
    }
    if (ch === '`') {
      mode = 'backtick';
      out += ch;
      continue;
    }
    if (ch === '[') {
      mode = 'bracket';
      out += ch;
      continue;
    }
    if (ch === '-' && next === '-') {
      mode = 'line_comment';
      out += '--';
      pos += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      mode = 'block_comment';
      out += '/*';
      pos += 1;
      continue;
    }
    if (ch === '?') {
      if (i >= list.length) throw createSqlParamError('SQL 占位符数量与参数不一致');
      out += literal(list[i]);
      i += 1;
      continue;
    }
    out += ch;
  }

  if (i !== list.length) throw createSqlParamError(`SQL 占位符 ${i} 个但给了 ${list.length} 个参数`);
  return out;
}

/** 执行一条查询，返回解析后的数组。失败时抛错，由上层转成工具错误。 */
function query(sql, params = []) {
  if (!dbExists()) {
    throw new Error(`找不到 MiniMax 数据库: ${DB_PATH}`);
  }
  const inlined = inlineParams(sql, params);
  const safeDbPath = DB_PATH.startsWith('-') ? path.resolve(DB_PATH) : DB_PATH;
  const out = execFileSync(SQLITE_BIN, ['-readonly', '-json', safeDbPath, inlined], {
    encoding: 'utf8',
    timeout: 15000,
    maxBuffer: 32 * 1024 * 1024,
  });
  const text = out.trim();
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch (error) {
    recordDbDebug('query.parse', error);
    throw new Error('sqlite3 输出不是合法 JSON');
  }
}

function one(sql, params = []) {
  return query(sql, params)[0] || null;
}

function optionalCount(sql, params = []) {
  try {
    return Number(one(sql, params)?.n || 0);
  } catch (error) {
    if (error && error.code === 'ERR_SQL_PARAM') {
      throw error;
    }
    recordDbDebug('optionalCount', error);
    return 0;
  }
}

const localTime = (ms) => {
  if (!ms) return null;
  const d = new Date(Number(ms));
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};

// Preserve the existing UTF-16 preview budget without truncating a Unicode character in half.
function previewBoundary(text, index) {
  const left = text.charCodeAt(index - 1);
  const right = text.charCodeAt(index);
  return left >= 0xd800 && left <= 0xdbff && right >= 0xdc00 && right <= 0xdfff ? index - 1 : index;
}

const compactText = (text, maxLen = 0) => {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  return maxLen > 0 ? flat.slice(0, previewBoundary(flat, maxLen)) : flat;
};

const clip = (s, n = 90) => {
  const t = compactText(s);
  return t.length > n ? `${t.slice(0, previewBoundary(t, n))}…` : t;
};

const extractFocusSnippet = (text, keyword, maxLen = 90) => {
  const raw = String(text ?? '');
  const str = compactText(raw);
  if (!str || str.length <= maxLen) return str;
  // SQLite LIKE folds ASCII case, not whitespace. Locate the actual hit
  // before flattening, or an earlier look-alike may take its place.
  const kw = String(keyword || '').trim();
  const fold = (s) => s.replace(/[A-Z]+/g, (part) => part.toLowerCase());
  const hit = /[a-zA-Z]/.test(kw) ? fold(raw).indexOf(fold(kw)) : raw.indexOf(kw);
  if (hit < 0) return `${str.slice(0, previewBoundary(str, maxLen))}…`;
  // The prefix may end with a separator that remains in the full preview.
  const idx = raw.slice(0, hit).replace(/\s+/g, ' ').trimStart().length;
  let start = Math.max(0, idx - Math.floor(maxLen / 2));
  const end = previewBoundary(str, Math.min(str.length, start + maxLen));
  if (previewBoundary(str, start) !== start) start++;
  return `${start > 0 ? '…' : ''}${str.slice(start, end).trim()}${end < str.length ? '…' : ''}`;
};

const escapeLike = (value) => String(value ?? '').replace(/[\\%_]/g, (c) => `\\${c}`);

module.exports = {
  DB_PATH,
  dbExists,
  safeParse,
  literal,
  inlineParams,
  query,
  one,
  optionalCount,
  localTime,
  compactText,
  clip,
  extractFocusSnippet,
  escapeLike,
};
