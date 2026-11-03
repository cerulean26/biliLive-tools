/**
 * PK 昵称事后补全（backfill）。
 *
 * 背景：昵称只能从 battle 消息的 `user_infos` 拿，而分数消息只带 uid。当一段录制里
 * 既没有 battle 也没有 battleFinish（录制中途开始、切段落在 PK 中间、WS 抖动），
 * 唯一出路是按 uid 反查 profile 接口 —— 这是一次**网络 IO**。
 *
 * 早期实现把它放在 `flush()` 里同步等待（最多 1.5s），代价有两个，且都不小：
 * - `flush` 期间 `addMessage` 全部丢弃（`hasCompleted` 已置位），等于每段必然丢一窗口消息；
 * - 为「在 1.5s 预算内决定要不要中止」发明了一整套机制：失败分级、连续失败升级拉黑、
 *   本轮熔断与阈值调参。它们的存在理由只有预算，没有预算就没有「本轮」。
 *
 * 现在改为**文件闭合之后**再补：`flush` 只把仍缺昵称的 uid 写成
 * `<!--pk_pending ...-->` 注释（在 `</i>` 之后，合法 XML 且 XSL 不受影响），
 * 由本模块读回来查、再把结果插入 `</i>` 之前的 `<pk_users>` 段。
 *
 * 关键约束（改之前务必理解）：
 * 1. `</i>` 已写 ⇒ 之后的**元素**非法；只能重写文件（本实现）或预留定长槽位。
 *    侧车文件（另存 json 让 XSL 读）走不通：XSLT 的 `document()` 被同源策略拦。
 * 2. 待补清单跟着文件走，天然持久化：进程被杀后文件里仍有注释，下次启动扫描可续。
 * 3. 重写必须「写临时文件 + rename」，不能就地覆盖 —— 中途崩溃会留下半份文件。
 */

import fs from "node:fs";
import path from "node:path";
import { createReadStream, createWriteStream } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { pipeline } from "node:stream/promises";

import {
  buildPkPendingComment,
  buildPkUserMapXml,
  parsePkPendingComment,
} from "./pk_nickname_xml.js";
import type { RecorderLogLevel } from "./recorder_log.js";

/** 待补清单永远在文件末尾，读这么多字节足够（注释里只有 uid，几十个也才几百字节） */
const TAIL_BYTES = 8 * 1024;
/** 从尾部回扫 `</i>` 的块大小 */
const SCAN_CHUNK_BYTES = 64 * 1024;
const CLOSE_TAG = Buffer.from("</i>");
/** 补查并发：离线场景不急，压低以降低风控风险 */
const DEFAULT_CONCURRENCY = 3;

export type PkNicknameBackfillStatus =
  /** 文件里没有待补清单：无需动作（绝大多数段都是这个结果） */
  | "no-pending"
  /** 全部补齐，清单已从文件移除 */
  | "resolved"
  /** 补到一部分，剩余 uid 的清单被重新写入文件 */
  | "partial"
  /** 一个都没补到，文件未被改动（清单留在原处，下次再试） */
  | "unresolved"
  /** 重写失败（文件被占用等），原文件保持不变 */
  | "aborted";

export interface PkNicknameBackfillResult {
  status: PkNicknameBackfillStatus;
  /** 本次待补 uid 数 */
  total: number;
  /** 本次补齐条数 */
  resolved: number;
  /** 仍然缺的条数（partial / unresolved / aborted 时 > 0） */
  remaining: number;
}

export interface PkNicknameBackfillOptions {
  /** 单个 uid → 昵称；返回 `null` 表示本次没拿到（保留待补，下次重试） */
  query: (uid: string) => Promise<string | null>;
  concurrency?: number;
  /**
   * 诊断日志出口；录制器接 DebugLog 并**透传 level**，测试可忽略。
   *
   * level 决定这条日志落到 main.log 的哪一级：
   * - `debug`：常态结果（补齐成功）—— 每段录制都可能出现，收紧 logLevel 时应当消失
   * - `info` / `warn`：需要人关注的结果（部分失败、全部失败、中止）
   */
  onLog?: (text: string, level: RecorderLogLevel) => void;
}

/**
 * 补全一份 XML 里缺失的 PK 昵称。
 *
 * 幂等：没有 `pk_pending` 注释时立即返回 `no-pending`，不读全文、不改文件。
 */
export async function backfillPkNicknames(
  xmlPath: string,
  opts: PkNicknameBackfillOptions,
): Promise<PkNicknameBackfillResult> {
  const log = opts.onLog ?? (() => {});
  const empty = (status: PkNicknameBackfillStatus, total = 0): PkNicknameBackfillResult => ({
    status,
    total,
    resolved: 0,
    remaining: total,
  });

  /** 日志里带文件名：一次录制会产生多个分段，只有文件名能让结论对到具体某一段 */
  const name = path.basename(xmlPath);
  /**
   * 结果留痕。
   *
   * 录制器侧是 `void enqueuePkNicknameBackfill(...)`，返回值被丢弃 ⇒ 补全有没有生效、
   * 还剩几个，**只能**从这条日志看出来。所以除 `no-pending` 外每种结果都必须打：
   * 没有清单的段（无 PK，或 battle 覆盖了全部选手）是绝大多数，打出来只是刷屏。
   *
   * 分级原则：**成功是常态**（每段都可能有待补），记 `debug`；只要有人没补上就是
   * 需要关注的事，记 `info` / `warn`。这样把 `logLevel` 收紧到 info 时，
   * 天天刷屏的「已写入」会安静下来，而真正的异常仍然留着。
   */
  const report = (result: PkNicknameBackfillResult): PkNicknameBackfillResult => {
    switch (result.status) {
      case "resolved":
        log(`[PK] 昵称补全：${result.resolved}/${result.total} 已写入（${name}）`, "debug");
        break;
      case "partial":
        log(
          `[PK] 昵称补全：${result.resolved}/${result.total} 已写入，` +
            `${result.remaining} 个留待下次（${name}）`,
          "info",
        );
        break;
      case "unresolved":
        log(`[PK] 昵称补全：${result.total} 个全部未取到，留待下次（${name}）`, "warn");
        break;
      case "aborted":
        // 具体原因在上面的失败日志里（找不到 `</i>` / rename 失败），这里补上数量
        log(`[PK] 昵称补全中止：${result.total} 个仍待补（${name}）`, "warn");
        break;
      case "no-pending":
        break;
    }
    return result;
  };

  const tail = await readTailText(xmlPath, TAIL_BYTES);
  if (tail === null) return report(empty("no-pending"));
  const pending = parsePkPendingComment(tail);
  if (!pending) return report(empty("no-pending"));

  const found = new Map<string, string>();
  await mapWithConcurrency(pending, opts.concurrency ?? DEFAULT_CONCURRENCY, async (uid) => {
    try {
      const nickname = await opts.query(uid);
      if (nickname) found.set(uid, nickname);
    } catch (error) {
      log(
        `uid ${uid} 补查昵称失败：${error instanceof Error ? error.message : String(error)}`,
        "warn",
      );
    }
  });

  if (found.size === 0) return report(empty("unresolved", pending.length));

  const remaining = pending.filter((uid) => !found.has(uid));
  const closeOffset = await findLastCloseTagOffset(xmlPath);
  if (closeOffset < 0) {
    log(`文件里找不到 </i>，放弃补写：${xmlPath}`, "warn");
    return report(empty("aborted", pending.length));
  }

  const tmpPath = `${xmlPath}.pkbackfill.tmp`;
  try {
    await fs.promises.rm(tmpPath, { force: true });
    // 只复制到 `</i>` 之前：原来的待补注释落在闭合标签之后，正好一并丢弃。
    await pipeline(createReadStream(xmlPath, { end: closeOffset - 1 }), createWriteStream(tmpPath));
    await fs.promises.appendFile(
      tmpPath,
      buildPkUserMapXml(found) + "</i>" + buildPkPendingComment(remaining),
    );
    await fs.promises.rename(tmpPath, xmlPath);
  } catch (error) {
    // Windows 下目标被播放器/编辑器打开时 rename 会失败：保留原文件，下次启动再补。
    await fs.promises.rm(tmpPath, { force: true }).catch(() => {});
    log(
      `PK 昵称补写失败（保留原文件，稍后重试）：${xmlPath} —— ` +
        (error instanceof Error ? error.message : String(error)),
      "warn",
    );
    return report(empty("aborted", pending.length));
  }

  return report({
    status: remaining.length > 0 ? "partial" : "resolved",
    total: pending.length,
    resolved: found.size,
    remaining: remaining.length,
  });
}

/** 读文件尾部文本；文件不存在时返回 `null`（调用方按「没活干」处理） */
async function readTailText(filePath: string, bytes: number): Promise<string | null> {
  let handle: FileHandle | undefined;
  try {
    handle = await fs.promises.open(filePath, "r");
    const { size } = await handle.stat();
    if (size === 0) return "";
    const length = Math.min(size, bytes);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    return buffer.toString("utf8");
  } catch {
    return null;
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

/**
 * 找文件中**最后一个** `</i>` 的字节偏移；找不到返回 -1。
 *
 * 必须在 Buffer 上扫而不是先解码成字符串：从字节中点截断会切坏多字节字符，
 * 解码后的长度与原始字节数不等，算出来的偏移会错位（把昵称插进某个中文昵称中间）。
 */
async function findLastCloseTagOffset(filePath: string): Promise<number> {
  let handle: FileHandle | undefined;
  try {
    handle = await fs.promises.open(filePath, "r");
    const { size } = await handle.stat();
    let end = size;
    while (end > 0) {
      const start = Math.max(0, end - SCAN_CHUNK_BYTES);
      const length = end - start;
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, start);
      const index = buffer.lastIndexOf(CLOSE_TAG);
      if (index >= 0) return start + index;
      end = start;
    }
    return -1;
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

/** 有上限的并发映射（不引第三方库：只需一个游标 + N 个 worker） */
async function mapWithConcurrency<T>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let cursor = 0;
  const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (true) {
      const index = cursor++;
      if (index >= items.length) return;
      await fn(items[index]);
    }
  });
  await Promise.all(workers);
}

/** 同一文件同时只允许一个补写任务；整体串行，避免并发重写互相覆盖 */
const inflight = new Set<string>();
let chain: Promise<unknown> = Promise.resolve();

/**
 * 把一次补写排进串行队列。
 *
 * 同一路径已在队列里时直接返回 `null`（重复入队无意义，补写是幂等的）。
 * 队列失败不会打断后续任务（`chain` 挂的是静默版本）。
 */
export function enqueuePkNicknameBackfill(
  xmlPath: string,
  opts: PkNicknameBackfillOptions,
): Promise<PkNicknameBackfillResult | null> {
  if (inflight.has(xmlPath)) return Promise.resolve(null);
  inflight.add(xmlPath);

  const task = chain
    .then(() => backfillPkNicknames(xmlPath, opts))
    .catch((error) => {
      opts.onLog?.(
        `PK 昵称补全任务异常：${xmlPath} —— ` +
          (error instanceof Error ? error.message : String(error)),
        "error",
      );
      return null;
    })
    .finally(() => {
      inflight.delete(xmlPath);
    });

  chain = task.catch(() => {});
  return task;
}

/** 测试用：等待队列清空（生产代码不需要） */
export function waitForPkNicknameBackfillIdle(): Promise<unknown> {
  return chain;
}

/** 视频文件路径 → 同名 XML 路径（录制器侧统一按这个规则推导） */
export function resolveXmlPathFromVideoPath(videoPath: string): string {
  const parsed = path.parse(videoPath);
  return path.join(parsed.dir, `${parsed.name}.xml`);
}
