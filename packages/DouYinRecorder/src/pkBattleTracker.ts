/**
 * PK 场次判定、`user_infos` 键归一化与场次去重追踪器。
 *
 * 这些逻辑原先散在 `index.ts` 的闭包里，无法被测试直接引用；抽成模块后由
 * `tests/pkBattleTracker.test.ts` 直接 import 生产代码做护栏（不手抄实现）。
 *
 * ⚠️ 本模块**不缓存选手档案**：昵称与头像在录制期由 battle / battleFinish 的
 * `user_infos` 就地写进 `<pkb>` / `<pkf>`；整场只有分数快照、拿不到就地档案的 uid，
 * 由 XML 闭合后的 `pk_nickname_backfill` 按场次差集查接口补进 `<pk_users>`。
 * 这里只回答「这条消息属于哪一场、这一场是否已处理过」。
 */

/**
 * 场次键：`battleId` —— 单场 PK 的唯一标识；取不到时返回 `null`（**不做去重**）。
 *
 * **为什么不用 `channelId`**（2026-10-14 实测）：它只表示「同一次开播」。样本：
 * 桃子🍑 一次录制含 3 场 PK（battleId 各异），channelId 全程恒为
 * 7696377304752362496 —— 拿它作键会把第 2、3 场判为「已处理过」而漏写 `<pkb>`。
 *
 * **为什么不用 uid 集合兜底**（同日实测）：同一份样本里 3 场 PK 的选手**完全相同**
 * （连续的对手就是同一批人），uid 集合也完全相同 ⇒ 同样会误合并。
 * 「连打同一对手」是常态，所以这个兜底不可靠。
 *
 * **判不了就不去重**：重复写一条 `<pkb>` / `<pkf>` 无害，而错误去重会
 * **静默丢掉整场档案**。故取不到 battleId 时返回 `null`，由调用方直接放行。
 *
 * @returns 场次键；无 `battleId` 时为 `null`
 */
export function buildBattleKey(battleSettings: { battleId?: string } | undefined): string | null {
  const battleId = battleSettings?.battleId;
  return battleId ? `b:${battleId}` : null;
}

/**
 * 把 `userInfos` 的键从 protobufjs 的 int64 哈希串（乱码）归一化为真实 uid 字符串。
 *
 * 背景：`user_infos` 在 proto 里是 `map<int64, BattleUserInfo>`。protobufjs 解码 int64 类型的
 * map key 时，在 decode 阶段用 `$util.longToHash(key)` 把 Long 键转成 8 字节哈希串当对象键，
 * 该串 JSON 序列化后表现为乱码。`toObject({ longs: String })` 只作用于【值】的长整型字段、
 * 不影响【键】，所以键永远是那串不可读的哈希（实测 `LinkMicBattleFinish.userInfos` 的键为
 * `èP&£\\x0e...` 之类的乱码，而值里的 `user.nickName` 完全正常）。
 *
 * 每个 value 内部本来就带 `user.user_id_str`（未舍入的字符串 uid，19 位也能保真），
 * 用它对键重排即可让数据可读、消除乱码。下游一律只读 `Object.values`，重排键不影响任何逻辑；
 * 反过来若不重排，未来若有人用 `userInfos[uid]` 按 uid 反查会静默失败（键是哈希）。
 *
 * 无 uid（罕见）或 uid 碰撞时保留原哈希键，避免丢数据。
 */
export function normalizeUserInfosKeys<
  T extends { user?: { userId?: string; userIdStr?: string; nickName?: string } },
>(userInfos: Record<string, T>): Record<string, T>;
export function normalizeUserInfosKeys(userInfos: undefined): undefined;
export function normalizeUserInfosKeys<
  T extends { user?: { userId?: string; userIdStr?: string; nickName?: string } },
>(userInfos: Record<string, T> | undefined): Record<string, T> | undefined {
  if (!userInfos) return userInfos;
  // 用**无原型对象**聚合：新键来自 `user.userIdStr`（服务端可控的字符串）。
  // 若它是 `__proto__`，在普通对象字面量上 `out["__proto__"] = info` 会触发原型 setter
  // —— 不会污染 `Object.prototype`，但该键**不会成为自有属性**，导致这条记录被静默丢弃。
  // `Object.create(null)` 让所有键都走普通属性赋值；下游只读 `Object.values`，不受影响。
  const out: Record<string, T> = Object.create(null);
  for (const [hashKey, info] of Object.entries(userInfos)) {
    const uid = info?.user?.userIdStr || info?.user?.userId;
    const key = uid && !Object.prototype.hasOwnProperty.call(out, uid) ? uid : hashKey;
    out[key] = info;
  }
  return out;
}

/**
 * 场次去重追踪器：同一场次键只放行第一次，与消息来源无关。
 *
 * ⚠️ `acceptBattle` 与 `acceptBattleFinish` 共用同一个判定集合，所以调用方必须
 * **各建一个实例**；若共用一个，先到的开始事件会把同场的结束事件一起拦掉，
 * 「先收到 battle 的场次」就永远写不出 `<pkf>`。
 *
 * 场次键为 `null`（无法判定场次）时一律放行且不记录 —— 宁可重复也不误合并。
 *
 * **已处理场次不设容量上限**：调用方在每次录制会话各建两个实例（`index.ts`），
 * 随会话销毁、不跨录制累积，一段录制的 PK 场次数远小于千级。刻意不淘汰最旧记录：
 * 否则满额后旧场次的重复消息（结束消息实测成对到达）会被当成新场次再写一份 `<pkf>`。
 * 若将来把追踪器提成模块级/跨会话单例，必须重新加有界保护。
 */
export function createPkChannelTracker() {
  const handled = new Set<string>();

  const accept = (key: string | null): boolean => {
    if (!key) return true; // 无法判定场次 => 不去重，不阻断
    if (handled.has(key)) return false; // 同一场只放行第一次
    handled.add(key);
    return true;
  };

  return {
    /** @returns true = 应处理该场的开始事件；false = 应跳过 */
    acceptBattle(key: string | null): boolean {
      return accept(key);
    },
    /** @returns true = 应处理该场的结束事件；false = 应跳过 */
    acceptBattleFinish(key: string | null): boolean {
      return accept(key);
    },
    /** 已记录的场次数（录制收尾的场次日志与测试用，见 index.ts） */
    get size(): number {
      return handled.size;
    },
  };
}
