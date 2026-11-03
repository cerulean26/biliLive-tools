import fs from "node:fs";
import path from "node:path";
import os from "node:os";

import { defaultsDeep, get, set, cloneDeep } from "lodash-es";
import { TypedEmitter } from "tiny-typed-emitter";
import { APP_DEFAULT_CONFIG } from "./enum.js";
import log from "./utils/log.js";

import type { AppConfig as AppConfigType, DeepPartial } from "@biliLive-tools/types";

interface ConfigEvents {
  /** 更新配置时触发 */
  update: (newData: any, oldData: any, key: string | number | null) => void;
}

const CONFIG_BACKUP_SUFFIX = ".bak";
const CONFIG_CORRUPT_SUFFIX = ".corrupt";

function getBackupPath(filepath: string): string {
  return `${filepath}${CONFIG_BACKUP_SUFFIX}`;
}

function getBakTmpPath(backupPath: string): string {
  return `${backupPath}.${process.pid}.${Date.now()}.tmp`;
}

function safeUnlink(filepath?: string) {
  if (!filepath) return;
  try {
    if (fs.existsSync(filepath)) fs.unlinkSync(filepath);
  } catch {
    // 清理失败不影响主流程
  }
}

/** 配置文件的合法根形状：普通对象。`{}` 必须保留（`clear()` 的产物） */
function isConfigObject(data: unknown): data is Record<string, any> {
  return data !== null && typeof data === "object" && !Array.isArray(data);
}

/** 磁盘满等写入失败的关键信息在 error.code 上，显式记录以免日志里只剩一句 message */
function getErrorCode(error: unknown): string | undefined {
  if (error === null || typeof error !== "object" || !("code" in error)) return undefined;
  const code = (error as NodeJS.ErrnoException).code;
  return code === undefined ? undefined : String(code);
}

/**
 * 读取并解析配置文件。
 *
 * 判据不止「JSON.parse 是否抛错」：`null`/数组/字符串/数字都能 parse，但赋给
 * `this.data` 后 `set()` 改的是非索引属性、`stringify` 时被丢弃，用户改设置会
 * 静默失效。这类内容按损坏处理，走与空文件相同的回退路径。
 * 顺带剥掉 UTF-8 BOM：Windows 记事本另存为会把 BOM 写进 `.json`，而
 * `JSON.parse("\uFEFF{...}")` 直接抛错。
 */
function readJsonFile(filepath: string): any {
  const text = fs.readFileSync(filepath, "utf-8").replace(/^\uFEFF/, "");
  if (!text.trim()) {
    throw new Error(`配置文件为空: ${filepath}`);
  }
  const data = JSON.parse(text);
  if (!isConfigObject(data)) {
    throw new Error(`配置文件内容不是对象: ${filepath}`);
  }
  return data;
}

/** 按未闭合的括号栈生成补全串，用于把截断的 JSON 接回去 */
function buildClosers(stack: string[]): string {
  let closers = "";
  for (let i = stack.length - 1; i >= 0; i--) {
    closers += stack[i] === "{" ? "}" : "]";
  }
  return closers;
}

/** 抢救时最多回退的结构边界数，避免病态输入把启动拖住 */
const SALVAGE_MAX_ATTEMPTS = 50;

/**
 * 从被截断的配置文本里抢救可解析的部分。
 *
 * 磁盘满/断电导致的中断几乎总是「尾部缺失」：前面的键值对仍然完整，只是 JSON
 * 没有闭合。此时直接落到默认值会让用户丢掉全部设置（2026-10-16 事故即如此），
 * 所以按结构边界从后往前回退，找到最长的可解析前缀再补齐括号。
 *
 * 只在主文件与 `.bak` 都读不出时作为最后手段使用；原文由 `.corrupt-*` 保留。
 */
function salvageTruncatedObject(text: string): Record<string, any> | undefined {
  const source = text.replace(/^\uFEFF/, "");
  if (!source.trim()) return undefined;

  const candidates: { end: number; closers: string }[] = [];
  const stack: string[] = [];
  let inString = false;
  let escaped = false;

  for (let i = 0; i < source.length; i++) {
    const char = source[i];

    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }

    if (char === '"') {
      inString = true;
    } else if (char === "{" || char === "[") {
      stack.push(char);
    } else if (char === "}" || char === "]") {
      stack.pop();
      if (stack.length === 0) {
        // 顶层值已经闭合，后面的内容都是垃圾，没必要再往后看
        candidates.push({ end: i + 1, closers: "" });
        break;
      }
      candidates.push({ end: i + 1, closers: buildClosers(stack) });
    } else if (char === "," && stack.length > 0) {
      // 逗号前是完整的成员，从这里截断只丢掉尚未写完的那一个
      candidates.push({ end: i, closers: buildClosers(stack) });
    }
  }

  // 末尾直接补括号：截断点正好落在完整值之后时能救回全部剩余内容
  if (stack.length > 0) {
    candidates.push({ end: source.length, closers: buildClosers(stack) });
  }

  // 越靠后的边界保留的数据越多，从后往前试
  const attempts = candidates.slice(-SALVAGE_MAX_ATTEMPTS).reverse();
  for (const candidate of attempts) {
    const prefix = source.slice(0, candidate.end).trimEnd();
    try {
      const data = JSON.parse(prefix + candidate.closers);
      if (isConfigObject(data)) return data;
    } catch {
      // 这个边界救不回来，继续往前退
    }
  }

  return undefined;
}

/** 目标文件已存在时沿用它的权限位，避免替换后放宽（用户可能把含 passKey 的配置设为 600） */
function getExistingMode(filepath: string): number | undefined {
  try {
    return fs.statSync(filepath).mode & 0o777;
  } catch {
    return undefined;
  }
}

/**
 * 把内容写入同目录的临时文件并 fsync，返回临时文件路径。
 *
 * 不在目标文件上直接 write：`writeFileSync(target)` 会先截断目标文件，
 * 磁盘满/写入失败时会把原配置清空（2026-10-16 实测：ENOSPC → appConfig.json 0 字节）。
 */
function writeTempFile(filepath: string, content: string): string {
  const dir = path.dirname(filepath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filepath)}.${process.pid}.${Date.now()}.${Math.random()
      .toString(36)
      .slice(2, 8)}.tmp`,
  );

  let fd: number | undefined;
  try {
    fd = fs.openSync(tmpPath, "w", getExistingMode(filepath));
    fs.writeFileSync(fd, content, { encoding: "utf-8" });
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    return tmpPath;
  } catch (error) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
    safeUnlink(tmpPath);
    throw error;
  }
}

/**
 * 把当前主文件复制成「待提交的备份」，返回临时备份路径。
 *
 * 不在替换主文件之前直接覆盖 `.bak`：保存失败时 `.bak` 应保持上一版，
 * 而不是退化成与主文件同版（那样会白白吃掉一版历史）。
 * 只有当前文件能解析时才备份：避免把损坏/空文件覆盖掉唯一可用的 `.bak`。
 */
function prepareBackup(filepath: string): string | undefined {
  if (!fs.existsSync(filepath)) return undefined;

  try {
    readJsonFile(filepath);
  } catch {
    log.warn("当前配置无法解析，跳过备份以保留既有 .bak", { filepath });
    return undefined;
  }

  const bakTmpPath = getBakTmpPath(getBackupPath(filepath));
  try {
    fs.copyFileSync(filepath, bakTmpPath);
    return bakTmpPath;
  } catch (error) {
    safeUnlink(bakTmpPath);
    log.warn("备份配置文件失败，继续保存", { filepath, error });
    return undefined;
  }
}

/** 主文件替换成功后再提交备份；失败只告警，不影响本次保存结果 */
function commitBackup(filepath: string, bakTmpPath?: string) {
  if (!bakTmpPath) return;
  try {
    fs.renameSync(bakTmpPath, getBackupPath(filepath));
  } catch (error) {
    safeUnlink(bakTmpPath);
    log.warn("提交配置备份失败", { filepath, error });
  }
}

/**
 * 保证 `.bak` 存在且可解析，否则用当前主文件重建。
 *
 * 没有这一步时，首次启动（保存时目标文件还不存在）不会产生 `.bak`，
 * 于是一次损坏就没有任何可回退的副本。
 */
function ensureBackup(filepath: string) {
  const backupPath = getBackupPath(filepath);

  try {
    readJsonFile(backupPath);
    return;
  } catch {
    // 不存在或已损坏 → 下面重建
  }

  try {
    readJsonFile(filepath);
  } catch {
    // 主文件本身不可用，没有可复制的来源
    return;
  }

  const bakTmpPath = getBakTmpPath(backupPath);
  try {
    fs.copyFileSync(filepath, bakTmpPath);
    fs.renameSync(bakTmpPath, backupPath);
  } catch (error) {
    safeUnlink(bakTmpPath);
    log.warn("创建配置备份失败", { filepath, error });
  }
}

export default class Config extends TypedEmitter<ConfigEvents> {
  filepath: string;
  data: {
    [propName: string]: any;
  };
  /** 本轮损坏已保留的副本，避免同一轮里反复生成 `.corrupt-*`；成功保存后重置 */
  private preservedCorruptPath?: string;
  /** 回退到 `.bak` 的告警只打一次，避免读路径（get 默认不走缓存）刷屏 */
  private fallbackWarned = false;

  constructor() {
    super();
    this.filepath = "";
    this.data = {};
  }
  set(key: string | number, value: any) {
    this.read();
    const oldData = cloneDeep(this.data);
    set(this.data, key, value);
    this.save();
    this.emit("update", this.data, oldData, key);
  }
  setAll(data: { [propName: string]: any }) {
    const oldData = this.read();
    this.data = data;
    this.save();
    this.emit("update", this.data, oldData, null);
  }
  get(key: string | number) {
    this.read();
    return get(this.data, key);
  }
  save() {
    let tmpPath: string | undefined;
    let bakTmpPath: string | undefined;
    try {
      const content = JSON.stringify(this.data);
      tmpPath = writeTempFile(this.filepath, content);
      bakTmpPath = prepareBackup(this.filepath);

      // 临时文件与目标同目录，同一卷上的 rename 是原子替换：
      // 失败时目标文件仍是旧版本，不会出现 0 字节/半截 JSON。
      fs.renameSync(tmpPath, this.filepath);
      tmpPath = undefined;

      commitBackup(this.filepath, bakTmpPath);
      bakTmpPath = undefined;

      this.preservedCorruptPath = undefined;
    } catch (error) {
      safeUnlink(tmpPath);
      safeUnlink(bakTmpPath);
      // 磁盘满/权限不足时唯一有用的信息是 error.code，单独记一份便于事后定性
      log.error("保存配置文件失败", {
        filepath: this.filepath,
        code: getErrorCode(error),
        error,
      });
      throw error;
    }
  }
  load(filepath: string) {
    this.filepath = filepath;
  }
  init(filepath: string, initData: { [propName: string]: any } = {}) {
    this.filepath = filepath;
    this.fallbackWarned = false;

    if (!fs.existsSync(this.filepath)) {
      this.data = initData;
    } else {
      try {
        const { data, fromBackup } = this.loadData();
        this.data = defaultsDeep(data, initData);
        if (fromBackup) {
          // 保留损坏文件供排查；修复主文件只在 init 做，读路径不写盘
          this.preserveCorruptFile();
          this.repairMainFileFromBackup();
        }
      } catch (e) {
        // 保留损坏文件供排查；不要直接覆盖，否则无法定位是磁盘满还是崩溃
        this.preserveCorruptFile();

        // 没有可用的 `.bak` 时，磁盘满留下的通常是「尾部被截断」的配置，
        // 前面大部分设置仍然完整，尽力救回来比整份落回默认值好
        const salvaged = this.salvageCorruptFile();
        if (salvaged) {
          this.data = defaultsDeep(salvaged, initData);
          log.warn("配置文件损坏，已尽力恢复可解析部分，请检查设置是否完整", {
            filepath: this.filepath,
            corruptBackup: this.preservedCorruptPath,
            error: e,
          });
        } else {
          this.data = initData;
          log.error(e);
          log.error("读取配置文件失败，初始化配置");
        }
      }
    }

    try {
      this.save();
    } catch (error) {
      // 磁盘满时 save 会失败；此时原文件保持不动，应用仍可用内存配置启动
      log.error("初始化配置保存失败", {
        filepath,
        code: getErrorCode(error),
        error,
      });
    }

    // 首次启动没有 `.bak` 时补一份，否则第一次损坏就无备份可回退
    ensureBackup(this.filepath);
  }
  clear() {
    // 清空文件
    this.data = {};
    this.save();
  }
  read() {
    this.data = this.loadData().data;
    return this.data;
  }

  /**
   * 读取配置：主文件不可解析时改用 `.bak` 内容。
   *
   * 纯读，不写盘。修复主文件的动作交给 `init()`：`AppConfig.get()` 默认
   * 不走缓存，若在读路径里恢复主文件，"配置损坏且不可写" 时每次 get 都会
   * 变成一次临时文件写入 + fsync + 告警。
   */
  private loadData(): { data: any; fromBackup: boolean } {
    try {
      return { data: readJsonFile(this.filepath), fromBackup: false };
    } catch (error) {
      const backupPath = getBackupPath(this.filepath);
      if (fs.existsSync(backupPath)) {
        try {
          const data = readJsonFile(backupPath);
          if (!this.fallbackWarned) {
            this.fallbackWarned = true;
            log.warn("主配置文件无法解析，本次改用 .bak 内容", {
              filepath: this.filepath,
              error,
            });
          }
          return { data, fromBackup: true };
        } catch (backupError) {
          if (!this.fallbackWarned) {
            this.fallbackWarned = true;
            log.error("主配置与 .bak 均无法解析", {
              filepath: this.filepath,
              primaryError: error,
              backupError,
            });
          }
        }
      }

      throw error instanceof Error ? error : new Error(String(error));
    }
  }

  /**
   * 主文件与 `.bak` 都读不出时的最后手段：从损坏文本里抢救可解析的部分。
   *
   * 读的是主文件原本的内容（`preserveCorruptFile` 已经另存了一份），返回
   * `undefined` 表示连部分恢复也做不到，调用方应回落到默认配置。
   */
  private salvageCorruptFile(): Record<string, any> | undefined {
    try {
      const text = fs.readFileSync(this.filepath, "utf-8");
      return salvageTruncatedObject(text);
    } catch (error) {
      log.warn("读取损坏的配置文件失败，无法尝试恢复", {
        filepath: this.filepath,
        code: getErrorCode(error),
        error,
      });
      return undefined;
    }
  }

  /** 主文件损坏但 `.bak` 可用时，用 `.bak` 内容重写主文件 */
  private repairMainFileFromBackup() {
    const backupPath = getBackupPath(this.filepath);
    let tmpPath: string | undefined;
    try {
      const backupText = fs.readFileSync(backupPath, "utf-8");
      tmpPath = writeTempFile(this.filepath, backupText);
      fs.renameSync(tmpPath, this.filepath);
      tmpPath = undefined;
      log.warn("主配置文件损坏，已从 .bak 恢复", { filepath: this.filepath });
    } catch (error) {
      safeUnlink(tmpPath);
      log.warn("从 .bak 恢复主配置失败，本次使用 .bak 内容", {
        filepath: this.filepath,
        error,
      });
    }
  }

  private preserveCorruptFile() {
    if (this.preservedCorruptPath) return;
    if (!fs.existsSync(this.filepath)) return;

    const target = `${this.filepath}${CONFIG_CORRUPT_SUFFIX}-${Date.now()}`;
    try {
      fs.copyFileSync(this.filepath, target);
      this.preservedCorruptPath = target;
      log.warn("已备份损坏的配置文件", { filepath: this.filepath, backup: target });
    } catch (error) {
      log.error("备份损坏配置失败", { filepath: this.filepath, error });
    }
  }
}

export class AppConfig extends Config {
  declare data: AppConfigType;
  constructor(configPath?: string) {
    super();
    if (configPath) {
      this.load(configPath);
    }
  }
  load(filepath: string) {
    this.init(filepath);
  }
  // 需要传递：{ffmpegPath:"",ffprobePath:"",tool:{download:{savePath:""}}}
  init(filepath: string, data: DeepPartial<AppConfigType> = {}) {
    APP_DEFAULT_CONFIG.tool.download.savePath = path.join(os.homedir(), "Downloads");
    APP_DEFAULT_CONFIG.recorder.savePath = path.join(os.homedir(), "Downloads");
    APP_DEFAULT_CONFIG.video.subSavePath = path.join(os.homedir(), "Downloads");

    const isDocker = process.env.IS_DOCKER;
    if (isDocker) {
      APP_DEFAULT_CONFIG.tool.download.savePath = path.join("/app", "video");
      APP_DEFAULT_CONFIG.recorder.savePath = path.join("/app", "video");
      APP_DEFAULT_CONFIG.video.subSavePath = path.join("/app", "video");
      APP_DEFAULT_CONFIG.sync.baiduPCS.execPath = "/app/bin/BaiduPCS-Go";
      APP_DEFAULT_CONFIG.sync.aliyunpan.execPath = "/app/bin/aliyunpan";
    }
    // 16位随机密码，包含大小写字母和数字
    APP_DEFAULT_CONFIG.passKey = Math.random().toString(36).slice(-16);

    const initData = defaultsDeep(data, APP_DEFAULT_CONFIG);
    super.init(filepath, initData);
  }
  /** withCache 为 true 时读取内存缓存，默认重新读取文件并刷新缓存。 */
  get<K extends keyof AppConfigType>(key: K, withCache?: boolean): AppConfigType[K];
  get<TPath extends string>(key: TPath, withCache?: boolean): ReturnType<typeof get>;
  get(key: keyof AppConfigType | string, withCache = false) {
    if (withCache) {
      return get(this.data, key);
    }
    return super.get(key);
  }
  // 使用lodash的get方法，保留type
  getDeep<TPath extends string>(path: TPath): ReturnType<typeof get> {
    return get(this.data, path);
  }
  set<K extends keyof AppConfigType>(key: K, value: AppConfigType[K]): void;
  set(key: string, value: any): void;
  set(key: keyof AppConfigType | string, value: any) {
    return super.set(key, value);
  }
  setAll(newConfig: AppConfigType) {
    return super.setAll(newConfig);
  }
  getAll() {
    const data = this.read() as AppConfigType;
    return data;
  }
}

export const appConfig = new AppConfig();
