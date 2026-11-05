/**
 * PK 选手的确定性排序（产出 `pk_score` 消息时用）。
 *
 * 本文件只做排序，不缓存任何选手档案：昵称与头像在录制期随 `<pkb>` / `<pkf>` 就地写进
 * XML（来自 battle / battleFinish 的 `user_infos`）；整场只有分数快照、拿不到就地档案的
 * uid，由文件闭合后的 `pk_nickname_backfill` 按场次差集查接口补进 `<pk_users>`。
 *
 * ⚠️ 与 `pkBattleTracker.ts` 分工不同：那边是 `user_infos` 键归一化 + 场次去重追踪器，
 * 与排序无关。
 */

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
