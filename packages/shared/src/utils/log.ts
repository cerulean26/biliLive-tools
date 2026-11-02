import axios from "axios";

import logger from "electron-log/node.js";
import type { LevelOption } from "electron-log";

logger.transports.file.maxSize = 1002430 * 5; // 5M
logger.transports.file.format = "[{y}-{m}-{d} {h}:{i}:{s}.{ms}] [{level}]{scope} {text}";
// logger.transports.file.resolvePathFn = () => path.join(app.getPath("logs"), `main.log`);

export function initLogger(path: string, level: LevelOption) {
  logger.transports.file.resolvePathFn = () => path;
  setLogLevel(level);
  logger.transports.file.setAppName("biliLive-tools");
  return logger;
}

export function setLogLevel(level: LevelOption) {
  logger.transports.file.level = level;
}

/** 写入日志前需要剔除的敏感字段/请求头（按小写比较） */
const SECRET_KEYS = ["cookie", "set-cookie", "authorization", "auth", "password"];

const removeSecretKeys = (obj: Record<string, any>) => {
  for (const key of Object.keys(obj)) {
    if (SECRET_KEYS.includes(key.toLowerCase())) {
      delete obj[key];
    }
  }
};

/**
 * 就地清理 axios 错误里可能带凭据的字段。
 *
 * - `config.headers`：axios 会把请求头原样挂在错误对象上
 * - `request` / `response.request`：Node 的 `http.ClientRequest`，其 `_header` 是
 *   发送出去的完整请求头字符串，里面同样有 `Cookie: ...`
 */
const sanitizeAxiosError = (error: any) => {
  try {
    const config = error.config;
    if (config) {
      config.transformRequest = undefined;
      config.transformResponse = undefined;
      config.env = undefined;
      if (config.headers) removeSecretKeys(config.headers);
    }
    delete error.request;
    if (error.response) delete error.response.request;
  } catch {
    // 清理失败时保持原样，不能因为脱敏把日志本身打挂
  }
  return error;
};

const isPlainObject = (value: object) => {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

/**
 * 递归清理日志参数里的凭据。
 *
 * `logger.error("Add recorder error", { recorder, error })` 这种嵌套结构里的
 * axios 错误同样需要处理，只判断顶层会漏。普通对象/数组返回副本，避免为了
 * 打日志而改动调用方仍在使用的对象。
 */
const sanitizeValue = (value: any, seen: WeakMap<object, any>, depth: number): any => {
  // 函数没有可序列化的状态，且 electron-log 会把函数 toString() 成整段源码写进日志
  if (typeof value === "function") return `[Function: ${value.name || "anonymous"}]`;
  if (value === null || typeof value !== "object" || depth > 4) return value;
  if (Buffer.isBuffer(value)) return value;

  if (axios.isAxiosError(value)) {
    return sanitizeAxiosError(value);
  }

  const cached = seen.get(value);
  if (cached) return cached;

  if (Array.isArray(value)) {
    const copy: any[] = [];
    seen.set(value, copy);
    for (const item of value) {
      copy.push(sanitizeValue(item, seen, depth + 1));
    }
    return copy;
  }

  // 只复制普通对象，避免触碰 ClientRequest / Stream / 类实例等宿主对象
  if (!isPlainObject(value)) return value;

  const copy: Record<string, any> = {};
  seen.set(value, copy);
  for (const [key, val] of Object.entries(value)) {
    if (SECRET_KEYS.includes(key.toLowerCase())) continue;
    copy[key] = sanitizeValue(val, seen, depth + 1);
  }
  return copy;
};

/** 脱敏日志参数，必须包住每一次写日志调用 */
export const sanitizeLogArgs = (args: any[]) => {
  const seen = new WeakMap<object, any>();
  return args.map((arg) => sanitizeValue(arg, seen, 0));
};

const logObj = {
  info: (...args: any[]) => {
    logger.info(...sanitizeLogArgs(args));
  },
  error: (...args: any[]) => {
    logger.error(...sanitizeLogArgs(args));
  },
  warn: (...args: any[]) => {
    logger.warn(...sanitizeLogArgs(args));
  },
  debug: (...args: any[]) => {
    logger.debug(...sanitizeLogArgs(args));
  },
};

export default logObj;
