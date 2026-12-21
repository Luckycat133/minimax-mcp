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

function dbExists() {
  try {
    return fs.statSync(DB_PATH).isFile();
  } catch {
    return false;
  }
}

function safeParse(text, fallback = null) {
  if (typeof text !== 'string' || !text) return fallback;
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

/**
 * sqlite3 CLI 不支持把绑定参数放在 SQL 后面（多出来的 argv 会被当成下一条 SQL），
 * 所以这里把参数转义后直接内联。数字/布尔做严格校验，字符串用双写单引号转义。
 */
function literal(value) {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('非法数字参数');
    return String(value);
  }
  if (typeof value === 'boolean') return value ? '1' : '0';
  const clean = String(value).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
  return `'${clean.replace(/'/g, "''")}'`;
}

/**
 * 把 ? 占位符换成转义后的字面量。
 * 只在单引号外面替换，避免误改字符串字面量里的问号（如 like '%?%'）。
 */
function inlineParams(sql, params) {
  let out = '';
  let i = 0;
  let inQuote = false;
  for (let pos = 0; pos < sql.length; pos += 1) {
    const ch = sql[pos];
    if (ch === "'") {
      if (inQuote && sql[pos + 1] === "'") {
        out += "''";
        pos += 1;
        continue;
      }
      inQuote = !inQuote;
      out += ch;
      continue;
    }
    if (ch === '?' && !inQuote) {
      if (i >= params.length) throw new Error('SQL 占位符数量与参数不一致');
      out += literal(params[i]);
      i += 1;
      continue;
    }
    out += ch;
  }
  if (i !== params.length) throw new Error(`SQL 占位符 ${i} 个但给了 ${params.length} 个参数`);
  return out;
}

/** 执行一条查询，返回解析后的数组。失败时抛错，由上层转成工具错误。 */
function query(sql, params = []) {
  if (!dbExists()) {
    throw new Error(`找不到 MiniMax 数据库: ${DB_PATH}`);
  }
  const inlined = inlineParams(sql, params);
  const out = execFileSync(SQLITE_BIN, ['-readonly', '-json', DB_PATH, inlined], {
    encoding: 'utf8',
    timeout: 15000,
    maxBuffer: 32 * 1024 * 1024,
  });
  const text = out.trim();
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    throw new Error('sqlite3 输出不是合法 JSON');
  }
}

function one(sql, params = []) {
  return query(sql, params)[0] || null;
}

function optionalCount(sql, params = []) {
  try {
    return Number(one(sql, params)?.n || 0);
  } catch {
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
  const fold = s => s.replace(/[A-Z]+/g, part => part.toLowerCase());
  const hit = /[a-zA-Z]/.test(kw) ? fold(raw).indexOf(fold(kw)) : raw.indexOf(kw);
  if (hit < 0) return `${str.slice(0, previewBoundary(str, maxLen))}…`;
  // The prefix may end with a separator that remains in the full preview.
  const idx = raw.slice(0, hit).replace(/\s+/g, ' ').trimStart().length;
  let start = Math.max(0, idx - Math.floor(maxLen / 2));
  const end = previewBoundary(str, Math.min(str.length, start + maxLen));
  if (previewBoundary(str, start) !== start) start++;
  return `${start > 0 ? '…' : ''}${str.slice(start, end).trim()}${end < str.length ? '…' : ''}`;
};

const escapeLike = (value) => value.replace(/[\\%_]/g, (c) => `\\${c}`);

module.exports = {
  DB_PATH,
  dbExists,
  safeParse,
  query,
  one,
  optionalCount,
  localTime,
  compactText,
  clip,
  extractFocusSnippet,
  escapeLike,
};
