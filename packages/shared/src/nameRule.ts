/**
 * 「文件命名规则」（`config.recorder.nameRule`）的变量校验。
 *
 * 这个字段同时支持两种语法：
 * - `{title}`      由 liveManager 的 `formatTemplate` 替换
 * - `<%= title %>` 由 ejs 渲染（因此也能写 `replaceFourByteUnicode(...)` 之类的调用）
 *
 * 两种语法拼错都不会当场报错：前者原样落进目录名（`{titel}` 变成文件夹名的一部分），
 * 后者抛 ReferenceError 后被 catch 掉、原文同样进文件名。所以校验只能放在「输入时」做。
 */

/** 设置页输入框下方可点击插入的变量（对应 RecordSetting.vue 的 titleList） */
export const NAME_RULE_UI_VARS = [
  "platform",
  "channelId",
  "remarks",
  "owner",
  "title",
  "year",
  "month",
  "date",
  "hour",
  "min",
  "sec",
  "ms",
] as const;

/** 未在设置页露出、但仍可用于规则的变量（见 genSavePathFromRule 的 params） */
export const NAME_RULE_HIDDEN_VARS = [
  "startTime",
  "liveStartTime",
  "recordStartTime",
  "replaceFourByteUnicode",
] as const;

export const NAME_RULE_VARS: string[] = [...NAME_RULE_UI_VARS, ...NAME_RULE_HIDDEN_VARS];

/**
 * 找出规则里写错的变量名，按出现顺序去重返回。
 *
 * `{{title}}` 是 formatTemplate 的字面量转义（输出 `{title}` 本身），不算变量；
 * `<%= ... %>` 里只有「纯标识符」才当作变量，带括号/运算符的表达式跳过。
 */
export function findUnknownNameRuleVars(
  rule: string,
  allowed: string[] = NAME_RULE_VARS,
): string[] {
  if (!rule) return [];
  const allowedSet = new Set(allowed);
  const unknown: string[] = [];
  const seen = new Set<string>();

  const push = (name: string) => {
    if (allowedSet.has(name) || seen.has(name)) return;
    seen.add(name);
    unknown.push(name);
  };

  // 占位符语法：{var}，跳过 {{var}}
  for (const match of rule.matchAll(/(?<!\{)\{([A-Za-z_][A-Za-z0-9_]*)\}(?!\})/g)) {
    push(match[1]);
  }

  // ejs 输出语法：<%= var %>，只认纯标识符
  for (const match of rule.matchAll(/<%=\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*%>/g)) {
    push(match[1]);
  }

  return unknown;
}

/** 编辑距离（只用于给「是不是想写 X」的建议，不需要性能优化） */
function editDistance(a: string, b: string): number {
  const prev = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;

  for (let i = 1; i <= a.length; i++) {
    let diagonal = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const temp = prev[j];
      prev[j] = Math.min(
        prev[j] + 1, // 删除
        prev[j - 1] + 1, // 插入
        diagonal + (a[i - 1] === b[j - 1] ? 0 : 1), // 替换
      );
      diagonal = temp;
    }
  }
  return prev[b.length];
}

/**
 * 给拼错的变量名找一个最接近的合法变量。
 * 距离超过 2 就返回 null —— `{foo}` 不该被建议成 `{ms}`。
 */
export function suggestNameRuleVar(
  name: string,
  allowed: string[] = NAME_RULE_VARS,
): string | null {
  let best: string | null = null;
  let bestDistance = Infinity;

  for (const candidate of allowed) {
    const distance = editDistance(name.toLowerCase(), candidate.toLowerCase());
    if (distance < bestDistance) {
      bestDistance = distance;
      best = candidate;
    }
  }

  return bestDistance <= 2 ? best : null;
}

/** 生成给用户看的一句话提示；没有未知变量时返回空串 */
export function describeUnknownNameRuleVars(
  rule: string,
  allowed: string[] = NAME_RULE_VARS,
): string {
  const unknown = findUnknownNameRuleVars(rule, allowed);
  if (unknown.length === 0) return "";

  const detail = unknown
    .map((name) => {
      const suggestion = suggestNameRuleVar(name, allowed);
      return suggestion ? `${name}（是不是想写 ${suggestion}？）` : name;
    })
    .join("、");

  return `未知变量：${detail}。可用的变量见下方，点击即可插入`;
}
