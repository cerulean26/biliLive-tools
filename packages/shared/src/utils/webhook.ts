import ejs from "ejs";
import log from "./log.js";
import type { PartTitleFormatOptions } from "@biliLive-tools/types";
import {
  UPLOAD_DESC_VARS,
  UPLOAD_PART_TITLE_VARS,
  UPLOAD_TITLE_VARS,
  findUnknownTemplateVars,
} from "../nameRule.js";

/**
 * 模板里的占位符拼错时不会报错：`{{key}}` 是逐个已知键替换，未知键原样留下；
 * `<%= ... %>` 会被 ejs 抛错后原文留下。两者都会把字面量带进最终标题/简介，
 * 所以这里补一条日志留痕（用户可见的提示在设置页）。
 */
function warnUnknownTemplateVars(rendered: string, allowed: string[], kind: string): void {
  const unknown = findUnknownTemplateVars(rendered, allowed, "double-brace");
  if (unknown.length > 0) {
    log.warn(`${kind}里有未知变量：${unknown.join("、")}（原文：${rendered}）`);
  }
}

/**
 * 支持{{title}},{{user}},{{now}}等占位符，会覆盖预设中的标题，如【{{user}}】{{title}}-{{now}}<br/>
 * 直播标题：{{title}}<br/>
 * 主播名：{{user}}<br/>
 * 备注名：{{remarks}}<br/>
 * 房间号：{{roomId}}<br/>
 * 当前时间（快速）：{{now}}，示例：2024.01.24<br/>
 * 年：{{yyyy}}<br/>
 * 月（补零）：{{MM}}<br/>
 * 日（补零）：{{dd}}<br/>
 * 时（补零）：{{HH}}<br/>
 * 分（补零）：{{mm}}<br/>
 * 秒（补零）：{{ss}}<br/>
 * 文件名：{{filename}}<br/>
 *
 * @param {object} options 格式化参数
 * @param {string} options.title 直播标题
 * @param {string} options.username 主播名
 * @param {string} options.remarks 备注名，为空时回退到主播名
 * @param {string} options.time 直播时间
 * @param {number} options.roomId 房间号
 * @param {string} options.filename 文件名
 * @param {string} template 格式化模板
 */
export function formatTitle(
  options: {
    title: string;
    username: string;
    time: string;
    roomId: string | number;
    filename: string;
    remarks?: string;
    mediaTitle?: string;
  },
  template: string,
) {
  const { year, month, day, hours, minutes, seconds, now } = formatTime(options.time);
  const remarks = options.remarks?.trim() || options.username;
  let renderText = template;
  try {
    const renderOptions = {
      title: options.title,
      user: options.username,
      remarks: remarks,
      time: new Date(options.time),
      roomId: options.roomId,
      filename: options.filename,
      mediaTitle: options.mediaTitle,
    };
    renderText = ejs.render(template, renderOptions);
  } catch (error) {
    log.error("模板解析错误", error);
  }

  const title = renderText
    .replaceAll("{{title}}", options.title)
    .replaceAll("{{user}}", options.username)
    .replaceAll("{{remarks}}", remarks)
    .replaceAll("{{roomId}}", String(options.roomId))
    .replaceAll("{{now}}", now)
    .replaceAll("{{yyyy}}", year)
    .replaceAll("{{MM}}", month)
    .replaceAll("{{dd}}", day)
    .replaceAll("{{HH}}", hours)
    .replaceAll("{{mm}}", minutes)
    .replaceAll("{{ss}}", seconds)
    .replaceAll("{{filename}}", options.filename)
    .replaceAll("{{mediaTitle}}", () => options.mediaTitle ?? "{{mediaTitle}}")
    .trim()
    .slice(0, 80);

  warnUnknownTemplateVars(renderText, UPLOAD_TITLE_VARS, "标题模板");

  return title;
}

/** 合集中稿件的标题，mediaTitle 为最终的视频标题 */
export function formatSeasonTitle(
  options: Partial<Parameters<typeof formatTitle>[0]> & { mediaTitle: string },
  template = "{{mediaTitle}}",
) {
  return (
    formatTitle(
      {
        title: "",
        username: "",
        roomId: "",
        filename: "",
        time: "",
        ...options,
      },
      template.trim() || "{{mediaTitle}}",
    ) || options.mediaTitle
  );
}

/**
 * 把外部 JSON 里的任意值转成去空白的字符串；非字符串、非有限数值一律视为空。
 *
 * `/webhook/custom` 的 body 由第三方构造，类型断言只在编译期有效：
 * 直接 `value.trim()` 遇到 `{"remarks": 123}` 会抛 TypeError，
 * 让请求以 500 结束，比原来的必填校验更难排查。
 */
export function toTrimmedText(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

/**
 * webhook 事件里的 `username` 兜底：主播昵称 → 备注名 → 房间号。
 *
 * 抖音 `webcast/room/web/enter` 偶发只返回 `sec_uid`、不返回 `nickname`，
 * 而 `/webhook/custom` 会拒绝空 username（500），
 * 导致录制完成后 FileOpening/FileClosed 全被丢弃、文件永远不上传。
 * 该函数只用于事件标识，不参与业务展示。
 *
 * 参数声明为 `unknown` 是刻意的：入参来自未经校验的请求体。
 */
export function resolveWebhookUsername(
  username: unknown,
  remarks: unknown,
  roomId: unknown,
): string {
  return toTrimmedText(username) || toTrimmedText(remarks) || toTrimmedText(roomId);
}

/**
 * 简介格式化，支持{{title}},{{user}},{{now}}等占位符
 * 直播标题：{{title}}<br/>
 * 主播名：{{user}}<br/>
 * 备注名：{{remarks}}<br/>
 * 房间号：{{roomId}}<br/>
 * 当前时间（快速）：{{now}}，示例：2024.01.24<br/>
 * 年：{{yyyy}}<br/>
 * 月（补零）：{{MM}}<br/>
 * 日（补零）：{{dd}}<br/>
 * 时（补零）：{{HH}}<br/>
 * 分（补零）：{{mm}}<br/>
 * 秒（补零）：{{ss}}<br/>
 * 文件名：{{filename}}<br/>
 *
 * @param {object} options 格式化参数
 * @param {string} options.title 直播标题
 * @param {string} options.username 主播名
 * @param {string} options.remarks 备注名，为空时回退到主播名
 * @param {string} options.time 直播时间
 * @param {number} options.roomId 房间号
 * @param {string} options.filename 文件名
 * @param {string} template 格式化模板
 */
export function formatDesc(
  options: {
    title: string;
    username: string;
    time: string;
    roomId: string | number;
    filename: string;
    remarks?: string;
  },
  template: string,
) {
  const { year, month, day, hours, minutes, seconds, now } = formatTime(options.time);
  const remarks = options.remarks?.trim() || options.username;
  let renderText = template;
  try {
    const renderOptions = {
      title: options.title,
      user: options.username,
      remarks: remarks,
      time: new Date(options.time),
      roomId: options.roomId,
      filename: options.filename,
    };
    renderText = ejs.render(template, renderOptions);
  } catch (error) {
    log.error("模板解析错误", error);
  }

  const desc = renderText
    .replaceAll("{{title}}", options.title)
    .replaceAll("{{user}}", options.username)
    .replaceAll("{{remarks}}", remarks)
    .replaceAll("{{roomId}}", String(options.roomId))
    .replaceAll("{{now}}", now)
    .replaceAll("{{yyyy}}", year)
    .replaceAll("{{MM}}", month)
    .replaceAll("{{dd}}", day)
    .replaceAll("{{HH}}", hours)
    .replaceAll("{{mm}}", minutes)
    .replaceAll("{{ss}}", seconds)
    .replaceAll("{{filename}}", options.filename)
    .trim()
    .slice(0, 2000);

  warnUnknownTemplateVars(renderText, UPLOAD_DESC_VARS, "简介模板");

  return desc;
}

/**
 * 分P标题格式化
 * 直播标题：{{title}}<br/>
 * 主播名：{{user}}<br/>
 * 备注名：{{remarks}}<br/>
 * 房间号：{{roomId}}<br/>
 * 当前时间（快速）：{{now}}，示例：2024.01.24<br/>
 * 年：{{yyyy}}<br/>
 * 月（补零）：{{MM}}<br/>
 * 日（补零）：{{dd}}<br/>
 * 时（补零）：{{HH}}<br/>
 * 分（补零）：{{mm}}<br/>
 * 秒（补零）：{{ss}}<br/>
 * 文件名：{{filename}}<br/>
 *
 * @param {object} options 格式化参数
 * @param {string} options.title 直播标题
 * @param {string} options.username 主播名
 * @param {string} options.remarks 备注名，为空时回退到主播名
 * @param {string} options.time 直播时间
 * @param {number} options.roomId 房间号
 * @param {string} options.filename 文件名
 * @param {string} template 格式化模板
 */
export function formatPartTitle(options: PartTitleFormatOptions, template: string) {
  const { year, month, day, hours, minutes, seconds } = formatTime(options.time);
  const remarks = options.remarks?.trim() || options.username;
  let renderText = template;
  const isDanmaFile = options.filename.includes("-弹幕版");
  const hasDanmaStr = isDanmaFile ? "弹幕版" : "纯享版";
  try {
    const renderOptions = {
      title: options.title,
      user: options.username,
      remarks: remarks,
      time: new Date(options.time),
      roomId: options.roomId,
      filename: options.filename,
      index: options.index,
      isDanmaFile,
      hasDanmaStr,
    };
    renderText = ejs.render(template, renderOptions);
  } catch (error) {
    log.error("模板解析错误", error);
  }

  const title = renderText
    .replaceAll("{{title}}", options.title)
    .replaceAll("{{user}}", options.username)
    .replaceAll("{{remarks}}", remarks)
    .replaceAll("{{roomId}}", String(options.roomId))
    .replaceAll("{{yyyy}}", year)
    .replaceAll("{{MM}}", month)
    .replaceAll("{{dd}}", day)
    .replaceAll("{{HH}}", hours)
    .replaceAll("{{mm}}", minutes)
    .replaceAll("{{ss}}", seconds)
    .replaceAll("{{filename}}", options.filename)
    .replaceAll("{{index}}", String(options.index))
    .replaceAll("{{hasDanmaStr}}", hasDanmaStr)
    .trim()
    .slice(0, 80);

  warnUnknownTemplateVars(renderText, UPLOAD_PART_TITLE_VARS, "分P标题模板");

  return title;
}

/**
 * 根据平台和房间号构建直播间链接
 * @param platform 平台名称
 * @param roomId 房间号
 * @returns 直播间链接或 null
 */
export function buildRoomLink(platform: string, roomId: string): string | null {
  const platformLower = platform.toLowerCase();
  const platformRoomLinkMap: Record<string, (roomId: string) => string> = {
    bilibili: (id: string) => `https://live.bilibili.com/${id}`,
    huya: (id: string) => `https://www.huya.com/${id}`,
    douyu: (id: string) => `https://www.douyu.com/${id}`,
    douyin: (id: string) => `https://live.douyin.com/${id}`,
  };
  const link = platformRoomLinkMap[platformLower]?.(roomId);
  return link ?? null;
}

export function formatTime(time: string) {
  // 创建一个Date对象
  const timestamp = new Date(time);

  // 提取年、月、日部分
  const year = timestamp.getFullYear();
  const month = String(timestamp.getMonth() + 1).padStart(2, "0");
  const day = String(timestamp.getDate()).padStart(2, "0");
  const hours = String(timestamp.getHours()).padStart(2, "0");
  const minutes = String(timestamp.getMinutes()).padStart(2, "0");
  const seconds = String(timestamp.getSeconds()).padStart(2, "0");

  // 格式化为"YYYY.MM.DD"的形式
  const formattedDate = `${year}.${month}.${day}`;
  return {
    year: String(year),
    month,
    day,
    hours,
    minutes,
    seconds,
    now: formattedDate,
  };
}
