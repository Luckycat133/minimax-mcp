'use strict';
/**
 * validate.js — 按工具自己的 inputSchema 校验入参。
 *
 * 为什么要这一层：MCP 协议规定"参数不合 schema 时服务端应该报错"，但很多实现
 * 只是把参数直接丢进业务代码，于是 `limit: "abc"` 会一路变成 `limit NaN`、
 * `x: "foo"` 会变成 `click(NaN, NaN)`。这类问题不会崩，但会静默做错事——
 * 比崩溃更糟。
 *
 * 这里实现 JSON Schema 的一个够用子集：type / required / enum / minimum /
 * maximum / properties / additionalProperties / items / minLength / maxLength / pattern。
 * 不追求完整规范，追求"把明显错的参数挡在门外"。
 */

const REGEX_CACHE = new Map();
const MAX_REGEX_CACHE = 256;

function compilePattern(pattern) {
  const cached = REGEX_CACHE.get(pattern);
  if (cached) return cached;
  const compiled = new RegExp(pattern);
  if (REGEX_CACHE.size >= MAX_REGEX_CACHE) {
    const oldest = REGEX_CACHE.keys().next().value;
    REGEX_CACHE.delete(oldest);
  }
  REGEX_CACHE.set(pattern, compiled);
  return compiled;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const TYPE_CHECKS = {
  object: isPlainObject,
  array: Array.isArray,
  string: (v) => typeof v === 'string',
  number: (v) => typeof v === 'number' && Number.isFinite(v),
  integer: (v) => typeof v === 'number' && Number.isInteger(v),
  boolean: (v) => typeof v === 'boolean',
  null: (v) => v === null,
};

function describe(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (typeof v === 'number' && !Number.isFinite(v)) return 'NaN/Infinity';
  return typeof v;
}

/**
 * 校验一个值。返回错误字符串数组（空数组=通过）。
 * path 用于拼出 "policy.autoNudge.cooldownMinutes 必须是整数" 这种可读路径。
 */
function checkValue(schema, value, path, errors) {
  if (!isPlainObject(schema)) return;

  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const ok = types.some((t) => (TYPE_CHECKS[t] ? TYPE_CHECKS[t](value) : true));
    if (!ok) {
      errors.push(`${path} 类型应为 ${types.join('|')}，实际是 ${describe(value)}`);
      return;
    }
  }

  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    errors.push(`${path} 只能是 ${schema.enum.map((x) => JSON.stringify(x)).join(' / ')}，实际是 ${JSON.stringify(value)}`);
  }

  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      errors.push(`${path} 不能小于 ${schema.minimum}，实际是 ${value}`);
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      errors.push(`${path} 不能大于 ${schema.maximum}，实际是 ${value}`);
    }
  }

  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' || typeof schema.maxLength === 'number') {
      // JSON Schema length is in Unicode code points, not UTF-16 code units.
      let length = 0;
      for (const _ of value) length++;
      if (typeof schema.minLength === 'number' && length < schema.minLength) {
        errors.push(`${path} 长度不能小于 ${schema.minLength}（当前 ${length}）`);
      }
      if (typeof schema.maxLength === 'number' && length > schema.maxLength) {
        errors.push(`${path} 长度不能大于 ${schema.maxLength}（当前 ${length}）`);
      }
    }
    if (schema.pattern) {
      try {
        if (!compilePattern(schema.pattern).test(value)) {
          errors.push(`${path} 不符合格式 ${schema.pattern}`);
        }
      } catch {
        errors.push(`${path} schema pattern 无效`);
      }
    }
  }

  if (isPlainObject(value) && schema.properties) {
    const prefix = path ? `${path}.` : '';
    for (const key of schema.required || []) {
      if (!Object.hasOwn(value, key) || value[key] === undefined) errors.push(`缺少必填参数 ${prefix}${key}`);
    }
    if (schema.additionalProperties === false) {
      const supported = Object.keys(schema.properties).join(', ');
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(schema.properties, key)) {
          errors.push(`${prefix}${key} 不是这个工具支持的参数（支持：${supported}）`);
        }
      }
    }
    for (const [key, sub] of Object.entries(schema.properties)) {
      if (!Object.hasOwn(value, key) || value[key] === undefined) continue;
      checkValue(sub, value[key], `${prefix}${key}`, errors);
    }
  }

  if (Array.isArray(value) && schema.items) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      errors.push(`${path} 至少要有 ${schema.minItems} 项`);
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      errors.push(`${path} 最多 ${schema.maxItems} 项`);
    }
    value.forEach((item, i) => checkValue(schema.items, item, `${path}[${i}]`, errors));
  }
}

/**
 * 校验一次工具调用。
 * 返回 {ok, errors, args}；args 会把 undefined 去掉并补上默认值，
 * 这样业务代码不用到处写 `?? 默认值`。
 */
function validateArgs(tool, args) {
  const errors = [];
  const input = args === undefined || args === null ? {} : args;

  if (!isPlainObject(input)) {
    return { ok: false, errors: [`参数必须是一个对象，实际是 ${describe(input)}`], args: {} };
  }

  checkValue(tool.inputSchema || { type: 'object' }, input, '', errors);

  const withDefaults = {};
  for (const key of Object.keys(input)) {
    if (input[key] !== undefined) {
      Object.defineProperty(withDefaults, key, {
        value: input[key], enumerable: true, configurable: true, writable: true,
      });
    }
  }
  for (const [key, schema] of Object.entries((tool.inputSchema || {}).properties || {})) {
    if (!Object.hasOwn(withDefaults, key) && schema.default !== undefined) {
      withDefaults[key] = schema.default;
    }
  }

  return { ok: errors.length === 0, errors, args: withDefaults };
}

module.exports = { validateArgs, checkValue, isPlainObject };
