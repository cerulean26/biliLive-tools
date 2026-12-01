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

/** 上传预设与目录结构模板使用 `{{var}}` 语法 */
export type TemplateSyntax = "double-brace";

/**
 * 找出规则里写错的变量名，按出现顺序去重返回。
 *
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

  void syntax;
  // 占位符语法：{{var}}
  for (const match of rule.matchAll(/\{\{([A-Za-z_][A-Za-z0-9_]*)\}\}/g)) {
    push(match[1]);
  }

  // ejs 输出语法：<%= var %>，两种模板都支持，只认纯标识符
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
function suggestTemplateVar(name: string, allowed: string[]): string | null {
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
      const suggestion = suggestTemplateVar(name, allowed);
      return suggestion ? `${name}（是不是想写 ${suggestion}？）` : name;
    })
    .join("、");

  return `未知变量：${detail}。可用的变量见下方，点击即可插入`;
}
