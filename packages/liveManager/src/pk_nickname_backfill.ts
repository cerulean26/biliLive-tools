/**
 * PK 昵称事后补全（backfill）。
 *
 * 录制期先把 `<pkb>` / `<pkf>` 里已掌握的昵称与头像写进 `<pk_users>`；文件闭合后，
 * 本模块扫描 `<pk>` / `<pkb>` / `<pkf>` 中仍缺真实昵称的 uid，仅对这些缺口查 profile
 * 接口，再把结果合并回同一张 `<pk_users>`。一次响应同时给出昵称与可选头像，不额外打接口。
 *
 * 关键约束：
 * 1. `</i>` 已写 ⇒ 之后的**元素**非法；只能重写文件（本实现）或预留定长槽位。
 *    侧车文件（另存 json 让 XSL 读）走不通：XSLT 的 `document()` 被同源策略拦。
 * 2. 本地映射先落盘 ⇒ 接口还没查、进程就退出时，已掌握的档案不会丢；剩余缺口可重跑本函数补查。
 * 3. 重写必须「写临时文件 + rename」，不能就地覆盖 —— 中途崩溃会留下半份文件。
 */

import fs from "node:fs";
import path from "node:path";

import {
  buildPkUserMapXml,
  collectPkUids,
  hasPkNickname,
  mergePkUserProfiles,
  parsePkUserMapXml,
  removePkUserMapXml,
  type PkUserProfile,
} from "./pk_nickname_xml.js";

const CLOSE_TAG = Buffer.from("</i>");
/** 补查并发：离线场景不急，压低以降低风控风险 */
const DEFAULT_CONCURRENCY = 3;
/** 旧产物可能带待补注释；新实现不再生成，重写时顺手清理。 */
const LEGACY_PK_PENDING_RE = /<!--\s*pk_pending\s+[\w,]+\s*-->/g;

export type PkNicknameBackfillStatus =
  /** 没有缺失昵称的 uid：无需动作（绝大多数段都是这个结果） */
  | "no-missing"
  /** 全部补齐，映射表已合并为一张 */
  | "resolved"
  /** 补到一部分，其余 uid 仍未写昵称；重跑会继续补查 */
  | "partial"
  /** 一个都没补到，文件未被改动（本地映射与原缺口保持不变） */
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
  /**
   * 单个 uid → 档案（昵称 + 可选头像 URI，都来自同一次接口响应）。
   * 返回 `null`、昵称空串或昵称等于 uid 表示本次没拿到，重跑时会再次补查。
   */
  query: (uid: string) => Promise<PkUserProfile | null>;
  concurrency?: number;
  /**
   * 诊断日志出口；录制器接 `DebugLog`，测试可忽略。
   */
  onLog?: (text: string) => void;
}

/**
 * 补全一份 XML 里缺失的 PK 昵称。
 *
 * 幂等：所有 PK uid 都已有真实昵称时立即返回 `no-missing`，不查接口、不改文件。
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
   * 录制器侧是 `void enqueuePkNicknameBackfill(...)`，返回值被丢弃 ⇒ 开启调试模式时，
   * 补全有没有生效、还剩几个，只能从这条日志看出来。所以除 `no-missing` 外每种结果都必须打：
   * 没有缺口的段（无 PK，或本地映射已覆盖全部选手）是绝大多数，打出来只是刷屏。
   *
   * 是否输出由调用方决定：录制器仅在 `debugLevel !== "none"` 时注入 `onLog`
   * （见 `DouYinRecorder/src/index.ts` 的 `createDebugLogger`）；失败原因已经写在
   * 文案里，靠文案而不是靠级别区分。
   */
  const report = (result: PkNicknameBackfillResult): PkNicknameBackfillResult => {
    switch (result.status) {
      case "resolved":
        log(`[PK] 昵称补全：${result.resolved}/${result.total} 已写入（${name}）`);
        break;
      case "partial":
        log(
          `[PK] 昵称补全：${result.resolved}/${result.total} 已写入，` +
            `${result.remaining} 个仍缺昵称（${name}）`,
        );
        break;
      case "unresolved":
        log(`[PK] 昵称补全：${result.total} 个全部未取到，保留本地映射（${name}）`);
        break;
      case "aborted":
        // 具体原因在上面的失败日志里（找不到 `</i>` / rename 失败），这里补上数量
        log(`[PK] 昵称补全中止：${result.total} 个仍待补（${name}）`);
        break;
      case "no-missing":
        break;
    }
    return result;
  };

  let buffer: Buffer;
  try {
    buffer = await fs.promises.readFile(xmlPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return report(empty("no-missing"));
    throw error;
  }

  const xml = buffer.toString("utf8");
  let profiles: Map<string, PkUserProfile>;
  try {
    profiles = parsePkUserMapXml(xml);
  } catch (error) {
    log(
      `PK 选手映射表解析失败，放弃补写：${xmlPath} —— ` +
        (error instanceof Error ? error.message : String(error)),
    );
    return report(empty("aborted"));
  }

  const missing = collectPkUids(xml).filter((uid) => !hasPkNickname(uid, profiles.get(uid)));
  if (missing.length === 0) return report(empty("no-missing"));

  const closeOffset = buffer.lastIndexOf(CLOSE_TAG);
  if (closeOffset < 0) {
    log(`文件里找不到 </i>，放弃补写：${xmlPath}`);
    return report(empty("aborted", missing.length));
  }

  const found = new Set<string>();
  await mapWithConcurrency(missing, opts.concurrency ?? DEFAULT_CONCURRENCY, async (uid) => {
    try {
      const profile = await opts.query(uid);
      // 只有拿到真实昵称才算补齐；昵称等于 uid 是占位，不能阻止下次重试。
      if (profile && hasPkNickname(uid, profile)) {
        mergePkUserProfiles(profiles, [[uid, profile]]);
        found.add(uid);
      }
    } catch (error) {
      log(`uid ${uid} 补查昵称失败：${error instanceof Error ? error.message : String(error)}`);
    }
  });

  if (found.size === 0) return report(empty("unresolved", missing.length));

  const remaining = missing.filter((uid) => !found.has(uid));
  const tmpPath = `${xmlPath}.pkbackfill.tmp`;
  try {
    await fs.promises.rm(tmpPath, { force: true });
    const prefix = removePkUserMapXml(buffer.subarray(0, closeOffset).toString("utf8"));
    const tail = buffer
      .subarray(closeOffset + CLOSE_TAG.length)
      .toString("utf8")
      .replace(LEGACY_PK_PENDING_RE, "");
    // 只替换映射表与闭合标签之间的内容，其余字节原样保留；旧实现留下的多个映射块也会合并成一张。
    const nextXml = prefix + buildPkUserMapXml(profiles) + "</i>" + tail;
    await fs.promises.writeFile(tmpPath, nextXml, "utf8");
    await fs.promises.rename(tmpPath, xmlPath);
  } catch (error) {
    // Windows 下目标被播放器/编辑器打开时 rename 会失败：保留原文件，重跑再补。
    await fs.promises.rm(tmpPath, { force: true }).catch(() => {});
    log(
      `PK 昵称补写失败（保留原文件，稍后重试）：${xmlPath} —— ` +
        (error instanceof Error ? error.message : String(error)),
    );
    return report(empty("aborted", missing.length));
  }

  return report({
    status: remaining.length > 0 ? "partial" : "resolved",
    total: missing.length,
    resolved: found.size,
    remaining: remaining.length,
  });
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
