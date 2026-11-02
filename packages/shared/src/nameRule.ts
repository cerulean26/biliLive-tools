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
 * 上传预设模板的可用变量。
 *
 * 三处模板函数的可用占位符并不相同（各自由 shared/src/utils/webhook.ts 的
 * formatTitle / formatDesc / formatPartTitle 决定），所以按字段分别给名单，
 * 不能合并成一个大集合 —— 否则「简介里写 {{mediaTitle}}」这种真会原样留下的拼写
 * 反而检测不出来。
 *
 * 名单同时包含 `{{key}}` 占位符与 ejs 上下文的变量名。
 */

/** 视频标题 / 合集标题（formatTitle） */
export const UPLOAD_TITLE_VARS: string[] = [
  // {{key}} 占位符
  "title",
  "user",
  "remarks",
  "roomId",
  "now",
  "yyyy",
  "MM",
  "dd",
  "HH",
  "mm",
  "ss",
  "filename",
  "mediaTitle",
  // ejs 上下文
  "time",
];

/** 视频简介（formatDesc）—— 没有 mediaTitle */
export const UPLOAD_DESC_VARS: string[] = [
  "title",
  "user",
  "remarks",
  "roomId",
  "now",
  "yyyy",
  "MM",
  "dd",
  "HH",
  "mm",
  "ss",
  "filename",
  "time",
];

/** 分P标题（formatPartTitle）—— 没有 now，多了 index / hasDanmaStr */
export const UPLOAD_PART_TITLE_VARS: string[] = [
  "title",
  "user",
  "remarks",
  "roomId",
  "yyyy",
  "MM",
  "dd",
  "HH",
  "mm",
  "ss",
  "filename",
  "index",
  "hasDanmaStr",
  "time",
  "isDanmaFile",
];

/**
 * 文件同步「目录结构」模板的可用变量。
 * 对应 `http/src/services/webhook/PathResolver.ts` 的 formatFolderStructure。
 */
export const FOLDER_STRUCTURE_VARS: string[] = [
  "platform",
  "user",
  "software",
  "year",
  "month",
  "date",
  "yyyy",
  "MM",
  "dd",
  "HH",
  "mm",
  "ss",
  "now",
];

/** 模板语法：`{var}` 是录制保存路径用的，`{{var}}` 是上传预设/目录结构用的 */
export type TemplateSyntax = "brace" | "double-brace";

/**
 * 找出规则里写错的变量名，按出现顺序去重返回。
 *
 * `{{title}}` 在命名规则里是字面量转义（输出 `{title}` 本身），所以 brace 语法要跳过它；
 * `<%= ... %>` 里只有「纯标识符」才当作变量，带括号/运算符的表达式跳过。
 */
export function findUnknownTemplateVars(
  rule: string,
  allowed: string[],
  syntax: TemplateSyntax,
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

  if (syntax === "brace") {
    // 占位符语法：{var}，跳过 {{var}}
    for (const match of rule.matchAll(/(?<!\{)\{([A-Za-z_][A-Za-z0-9_]*)\}(?!\})/g)) {
      push(match[1]);
    }
  } else {
    // 占位符语法：{{var}}
    for (const match of rule.matchAll(/\{\{([A-Za-z_][A-Za-z0-9_]*)\}\}/g)) {
      push(match[1]);
    }
  }

  // ejs 输出语法：<%= var %>，两种模板都支持，只认纯标识符
  for (const match of rule.matchAll(/<%=\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*%>/g)) {
    push(match[1]);
  }

  return unknown;
}

/** 命名规则（`{var}` 语法）的未知变量 */
export function findUnknownNameRuleVars(
  rule: string,
  allowed: string[] = NAME_RULE_VARS,
): string[] {
  return findUnknownTemplateVars(rule, allowed, "brace");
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
export function describeUnknownTemplateVars(
  rule: string,
  allowed: string[],
  syntax: TemplateSyntax,
): string {
  const unknown = findUnknownTemplateVars(rule, allowed, syntax);
  if (unknown.length === 0) return "";

  const detail = unknown
    .map((name) => {
      const suggestion = suggestNameRuleVar(name, allowed);
      return suggestion ? `${name}（是不是想写 ${suggestion}？）` : name;
    })
    .join("、");

  return `未知变量：${detail}。可用的变量见下方，点击即可插入`;
}

/** 命名规则（`{var}` 语法）的提示文案 */
export function describeUnknownNameRuleVars(
  rule: string,
  allowed: string[] = NAME_RULE_VARS,
): string {
  return describeUnknownTemplateVars(rule, allowed, "brace");
}
