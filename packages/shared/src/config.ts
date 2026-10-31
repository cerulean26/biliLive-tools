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

function readJsonFile(filepath: string): any {
  const text = fs.readFileSync(filepath, "utf-8");
  if (!text.trim()) {
    throw new Error(`配置文件为空: ${filepath}`);
  }
  return JSON.parse(text);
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
    fd = fs.openSync(tmpPath, "w");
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
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw error;
  }
}

/**
 * 备份当前配置到 `.bak`。
 *
 * 只有当前文件能解析时才备份：避免把损坏/空文件覆盖掉唯一可用的 `.bak`。
 * 备份失败（磁盘满、权限）只告警，不阻塞本次保存。
 */
function backupConfigFile(filepath: string): void {
  if (!fs.existsSync(filepath)) return;

  try {
    readJsonFile(filepath);
  } catch {
    log.warn("当前配置无法解析，跳过备份以保留既有 .bak", { filepath });
    return;
  }

  const backupPath = getBackupPath(filepath);
  const tmpBackupPath = `${backupPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.copyFileSync(filepath, tmpBackupPath);
    fs.renameSync(tmpBackupPath, backupPath);
  } catch (error) {
    try {
      if (fs.existsSync(tmpBackupPath)) fs.unlinkSync(tmpBackupPath);
    } catch {
      // ignore
    }
    log.warn("备份配置文件失败，继续保存", { filepath, error });
  }
}

export default class Config extends TypedEmitter<ConfigEvents> {
  filepath: string;
  data: {
    [propName: string]: any;
  };
  /** 本次进程内已备份的损坏文件，避免重复生成 .corrupt-* */
  private preservedCorruptPath?: string;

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
    try {
      const content = JSON.stringify(this.data);
      const tmpPath = writeTempFile(this.filepath, content);

      try {
        backupConfigFile(this.filepath);
        // 临时文件与目标同目录，同一卷上的 rename 是原子替换：
        // 失败时目标文件仍是旧版本，不会出现 0 字节/半截 JSON。
        fs.renameSync(tmpPath, this.filepath);
      } catch (error) {
        try {
          if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
        } catch {
          // ignore
        }
        throw error;
      }

      this.preservedCorruptPath = undefined;
    } catch (error) {
      log.error("保存配置文件失败", { filepath: this.filepath, error });
      throw error;
    }
  }
  load(filepath: string) {
    this.filepath = filepath;
  }
  init(filepath: string, initData: { [propName: string]: any } = {}) {
    this.filepath = filepath;
    if (!fs.existsSync(this.filepath)) {
      this.data = initData;
    } else {
      try {
        this.read();
        this.data = defaultsDeep(this.data, initData);
      } catch (e) {
        // 保留损坏文件供排查；不要直接覆盖，否则无法定位是磁盘满还是崩溃
        this.preserveCorruptFile();
        this.data = initData;
        log.error(e);
        log.error("读取配置文件失败，初始化配置");
      }
    }

    try {
      this.save();
    } catch (error) {
      // 磁盘满时 save 会失败；此时原文件保持不动，应用仍可用内存配置启动
      log.error("初始化配置保存失败", { filepath, error });
    }
  }
  clear() {
    // 清空文件
    this.data = {};
    this.save();
  }
  read() {
    let primaryError: unknown;

    try {
      this.data = readJsonFile(this.filepath);
      return this.data;
    } catch (error) {
      primaryError = error;
    }

    const backupPath = getBackupPath(this.filepath);
    if (fs.existsSync(backupPath)) {
      try {
        const backupData = readJsonFile(backupPath);
        this.preserveCorruptFile();

        // 用 .bak 恢复主文件；失败时本次仍返回 .bak 内容，不阻塞调用方
        try {
          const backupText = fs.readFileSync(backupPath, "utf-8");
          const tmpPath = writeTempFile(this.filepath, backupText);
          fs.renameSync(tmpPath, this.filepath);
          log.warn("主配置文件损坏，已从 .bak 恢复", { filepath: this.filepath });
        } catch (restoreError) {
          log.warn("从 .bak 恢复主配置失败，本次使用 .bak 内容", {
            filepath: this.filepath,
            restoreError,
          });
        }

        this.data = backupData;
        return this.data;
      } catch (backupError) {
        log.error("主配置与 .bak 均无法解析", {
          filepath: this.filepath,
          primaryError,
          backupError,
        });
      }
    }

    throw primaryError instanceof Error ? primaryError : new Error(String(primaryError));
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
