/**
 * PK 选手昵称缓存（每个直播场次一份）。
 *
 * proto 的 `UserScores` 消息里**没有昵称字段**，昵称有两个来源：
 * - `battle`：PK 开始 / 结束消息的 `userInfos`，PK 官方数据，权威；
 * - `api`：按 uid 调用 `getUserNickname` 反查，兜底。
 *
 * 本文件只负责**状态与写入规则**（来源优先级、按场次隔离、容量淘汰）。
 * 「什么时候去查接口」在 `pk_nickname_backfill`（liveManager）里：它属于后处理，
 * 不占录制收尾的关键路径。
 *
 * 为什么独立成文件（2026-11-02 拆分自 index.ts）：
 * - 只有两处外部依赖（`getUserNickname` 与其返回类型），其余全是纯状态 / 纯函数；
 * - 上游 index.ts 中逐名 grep 这些符号均为 0 次 ⇒ 搬出去不产生同步冲突；
 * - 测试只覆盖本域（`pkNickname*`、`pkPlayerSort`）。
 *
 * ⚠️ 与 `pkNicknameCache.ts` 分工不同：本文件的 store 是**每个直播场次私有**（按
 * channelId#liveId 建键、可 LRU 淘汰），`pkNicknameCache.ts` 是**跨场次模块级**缓存。
 * 两者不可合并 —— 合并会丢掉「缓存命中后仍要补登记本场次 store」这一步。
 *
 * index.ts 仍 re-export 本文件的全部导出，包的公共 API 不变。
 */
import type { GetUserNicknameResult } from "./douyin_api.js";

/**
 * 昵称来源。`battle` 是 PK 官方数据，`api` 只是兜底，兜底不得覆盖权威。
 */
type PkNicknameSource = "battle" | "api";

interface PkNicknameEntry {
  nickname: string;
  /** 该昵称的来源，用于排查与决定覆盖优先级 */
  source: PkNicknameSource;
  updatedAt: number;
}

/** 昵称来源优先级：数值大的不允许被数值小的覆盖 */
const PK_NICKNAME_PRIORITY: Record<PkNicknameSource, number> = { api: 1, battle: 2 };

/** 缓存上限，防止长期录制累积过多条目（每条约百字节）；满则按 LRU 淘汰 */
export const PK_NICKNAME_CACHE_LIMIT = 5000;

/**
 * 一场「直播场次」的 PK 昵称状态。
 *
 * 为什么按**场次**隔离、而不是进程级单例：昵称会随主播改名而过期，跨场次复用旧值会
 * 显示出错误昵称（即"缓存不可跨录制使用"）。同时也不能按"录制会话"（函数调用）隔离 ——
 * `checkLiveStatusAndRecord` 会被定时轮询反复调用，按调用隔离会让缓存几十秒就失效。
 *
 * 键取 `${channelId}#${liveId}`：既隔离不同直播场次，也隔离不同直播间（多房间同时
 * 录制互不影响）；同一场直播内的断线重连 liveId 不变、缓存得以保留。
 */
export interface PkNicknameStore {
  /** uid -> 昵称（带来源与更新时间） */
  cache: Map<string, PkNicknameEntry>;
  /**
   * **永久**不再查询的 uid：只有「服务端确认查无此人」（`status_code` 3170 / 2）才进这里。
   *
   * ⚠️ 瞬时失败（ttwid 未就绪 / 网络抖动 / 响应体异常）**不**进这里：它与 uid 无关，
   * 按 uid 记账等于把环境故障误记成用户属性。待补的 uid 由 XML 里的 `pk_pending`
   * 清单承载 —— 补不到就留在清单里等下次，不需要连续失败计数，也不需要熔断。
   */
  failed: Set<string>;
  /** 已就「查不到昵称」提示过的 uid，避免刷屏 */
  warnedFailed: Set<string>;
}

/** 保留最近 N 个「直播场次」的昵称状态；超出淘汰最久未使用（LRU） */
const PK_NICKNAME_STORE_LIMIT = 8;

const pkNicknameStores = new Map<string, PkNicknameStore>();

/** 场次键：`${channelId}#${liveId}`；liveId 缺失时退化为按直播间隔离 */
export function buildPkNicknameStoreKey(channelId: string, liveId?: string): string {
  return `${channelId}#${liveId ?? "unknown"}`;
}

/** 新建一个空的场次昵称状态（供 `getPkNicknameStore` 与测试使用） */
export function createPkNicknameStore(): PkNicknameStore {
  return {
    cache: new Map(),
    failed: new Set(),
    warnedFailed: new Set(),
  };
}

/** 取（或懒创建）某场次的昵称状态；命中做 LRU touch，避免活跃场次被新场次挤掉 */
export function getPkNicknameStore(key: string): PkNicknameStore {
  const existing = pkNicknameStores.get(key);
  if (existing) {
    pkNicknameStores.delete(key);
    pkNicknameStores.set(key, existing);
    return existing;
  }
  const store = createPkNicknameStore();
  pkNicknameStores.set(key, store);
  while (pkNicknameStores.size > PK_NICKNAME_STORE_LIMIT) {
    const oldest = pkNicknameStores.keys().next();
    if (oldest.done) break;
    pkNicknameStores.delete(oldest.value);
  }
  return store;
}

/** 本会话不再查询的 uid 上限（D3：原无上限，长跑进程单调增长） */
const PK_NICKNAME_FAILED_LIMIT = 2000;
/** 已提示过「查不到昵称」的 uid 上限（D3） */
const PK_NICKNAME_WARNED_LIMIT = 2000;

/**
 * 写入昵称缓存。source 优先级更高的一方才允许覆盖，避免:
 * 1) battle 已写入权威昵称，却被稍后返回的 api 结果覆盖；
 * 2) api 结果先写入，随后 battle 覆盖时丢失 api 已查到的值（battle 昵称为空时）。
 *
 * 注意：**同来源**重复写入视为更新（后者覆盖前者），并非"首次为准"。
 *
 * 淘汰策略：`store.cache` 按 **LRU（最近使用）** 淘汰 —— 每次写入都把该键挪到
 * Map 末尾（`Map.set` 不改变已有键顺序，故「先删再插」），满 `PK_NICKNAME_CACHE_LIMIT`
 * 时淘汰最前（最久未写）的一条。只读命中**不**移动位置：昵称不随时间变化，
 * 让读路径去改顺序只会把淘汰变成「最久未查」而非「最久未用」，没有收益。
 * `updatedAt` 仅作诊断，不参与淘汰决策。
 *
 * @returns 是否**实际写入**。被更高优先级挡下时为 `false`。
 *   这个返回值是承重的 —— 缓存与映射表是两份独立状态，调用方必须据此决定
 *   要不要 `registerPkNickname`，否则会出现「缓存里是 battle 权威昵称、
 *   映射表却被迟到的 api 结果覆盖」的不一致。
 */
export function writePkNickname(
  store: PkNicknameStore,
  uid: string,
  nickname: string,
  source: PkNicknameSource,
): boolean {
  if (!uid || !nickname) return false;
  const existing = store.cache.get(uid);
  if (existing && PK_NICKNAME_PRIORITY[existing.source] > PK_NICKNAME_PRIORITY[source]) {
    return false;
  }
  // 容量保护：仅当**新键**且已满时，淘汰「最久未使用」的一条（Map 首项 = 最久未用）
  if (!store.cache.has(uid) && store.cache.size >= PK_NICKNAME_CACHE_LIMIT) {
    const oldest = store.cache.keys().next();
    if (!oldest.done) store.cache.delete(oldest.value);
  }
  // 写入 = 最近使用：先删再插，把该键挪到 Map 末尾（否则覆盖不改变原有顺序）
  if (store.cache.has(uid)) store.cache.delete(uid);
  store.cache.set(uid, { nickname, source, updatedAt: Date.now() });
  store.failed.delete(uid);
  return true;
}

/** 上限保护：超出后淘汰最旧的一条，防止长期进程无界增长（与 store.cache 的上限对称，D3） */
function capSet(set: Set<string>, limit: number): void {
  if (set.size > limit) {
    const it = set.values().next();
    if (!it.done) set.delete(it.value);
  }
}

/** 同一 uid 只告警一次（避免每次补全都刷一条） */
function warnAboutPkNickname(store: PkNicknameStore, uid: string, reason: string): void {
  if (store.warnedFailed.has(uid)) return;
  store.warnedFailed.add(uid);
  capSet(store.warnedFailed, PK_NICKNAME_WARNED_LIMIT);
  console.warn(`[PK] uid ${uid} ${reason}`);
}

/**
 * 把 uid 标记为**永久**不再查询（服务端确认查无此人）。
 *
 * 只有 `not_found` 走这里：它是结论（重试也没用），与「本次没拿到」不是一回事。
 * 后者不进任何集合 —— 待补清单在 XML 里，补不到就留着，下次接着补。
 */
export function markPkNicknameSkipped(store: PkNicknameStore, uid: string, reason: string): void {
  store.failed.add(uid);
  capSet(store.failed, PK_NICKNAME_FAILED_LIMIT);
  warnAboutPkNickname(store, uid, reason);
}

/**
 * 把查询结果路由到三个分支：
 * - `found`        → onFound（写缓存 / 返回昵称）
 * - `not_found`    → onNotFound（服务端结论，永久跳过）
 * - `unavailable`  → onUnavailable（本次没拿到，不记账，等下次补）
 *
 * 抽成纯函数是为了让「三态不得混同」这条规则可被单测直接钉住 —— 把 `unavailable`
 * 当成 `not_found` 会把一次网络抖动变成整场的永久降级（D1 / N-7 的根因）。
 */
export function routePkNicknameResult(
  result: GetUserNicknameResult,
  handlers: {
    onFound: (nickname: string) => void;
    onNotFound: () => void;
    onUnavailable: () => void;
  },
): void {
  if (result.status === "found") {
    handlers.onFound(result.nickname);
  } else if (result.status === "not_found") {
    handlers.onNotFound();
  } else {
    handlers.onUnavailable();
  }
}

/**
 * 对 PK 选手做确定性排序，供产出 pk_score 消息时使用。
 *
 * 背景：抖音推送的 `userScores` 顺序在同一场 PK 内是**逐帧轮转**的（像环形缓冲的
 * 读偏移在变，实测 497/497 段都满足"同一循环序列的旋转"）。若原样平铺，XSL 表格的
 * 选手行序会每秒乱跳、作为时间序列基本不可读。这里在产出消息时一次性归一化。
 *
 * 排序键（已用真实样本核实），优先级从高到低：
 * 1) `teamRank` 升序（团队排名）—— 团队 PK 时把同一团队的选手聚在一起；
 *    非团队 PK 时 teamRank 全为空，所有选手落入同一组，自然回落到第 2 键。
 * 2) `battleRank` 升序（个人名次，`rank` 与个人分数单调对应：rank 相同 ⇒ 分数并列；
 *    分数相同时服务端按团队表现做 tiebreak，rank 仍唯一确定）。
 * 3) 兜底 `uid` 升序：rank 重复（如多人并列垫底）时保证稳定、可复现的次序。
 *
 * 仅做展示层归一化，不改任何语义；缺字段（理论不会发生）视为垫底。
 */
export function sortPkPlayers<T extends { uid: string; rank?: string; teamRank?: string }>(
  players: T[],
): T[] {
  return [...players].sort((a, b) => {
    // 1) 团队排名升序；无团队（teamRank 为空）视为同一组，跳到第 2 键
    const tra = a.teamRank === undefined || a.teamRank === "" ? Infinity : Number(a.teamRank);
    const trb = b.teamRank === undefined || b.teamRank === "" ? Infinity : Number(b.teamRank);
    if (tra !== trb) return tra - trb;
    // 2) 个人名次升序
    const ra = a.rank === undefined || a.rank === "" ? Infinity : Number(a.rank);
    const rb = b.rank === undefined || b.rank === "" ? Infinity : Number(b.rank);
    if (ra !== rb) return ra - rb;
    // 3) uid 兜底
    return a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0;
  });
}
