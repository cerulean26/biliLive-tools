import fs from "fs-extra";
import readline from "node:readline";
import { XMLParser } from "fast-xml-parser";

import { parseMeta } from "../task/video.js";

import type { Danmu, SC, Gift, Guard } from "@biliLive-tools/types";

const traversalObject = (obj: any, callback: (key: string, value: any) => any) => {
  for (const key in obj) {
    if (typeof obj[key] === "object" && !Array.isArray(obj[key])) {
      traversalObject(obj[key], callback);
    } else {
      callback(key, obj[key]);
    }
  }
};

async function processRawStream(inputFilePath: string) {
  const readStream = fs.createReadStream(inputFilePath, { encoding: "utf8" });

  const rl = readline.createInterface({
    input: readStream,
    crlfDelay: Infinity,
  });

  let data = "";
  for await (const line of rl) {
    const newLine = line.replace(/raw=".*?"/, "");
    data += newLine + "\n";
  }
  return data;
}

/**
 * 处理xml文件
 */
export const parseXmlFile = async (input: string, parseRaw = false) => {
  let XMLdata: string;
  const stat = await fs.stat(input);

  // 如果文件大于400M，且未开启parseRaw，使用processRawStream
  if (stat.size > 400 * 1024 * 1024 && !parseRaw) {
    XMLdata = await processRawStream(input);
  } else {
    XMLdata = await fs.promises.readFile(input, "utf8");
    if (!parseRaw) {
      XMLdata = XMLdata.replace(/raw=".*?"/g, "");
    }
  }
  return parseXmlObj(XMLdata, parseRaw);
};

/**
 * 解析弹幕数据为对象
 */
const toArray = <T>(value: T | T[] | null | undefined): T[] => {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
};

/**
 * 从 XML 原文提取 `<!--pk_pending ...-->` 中的 uid。
 *
 * 待补清单位于 `</i>` 之后，fast-xml-parser 默认丢弃注释，因此必须在解析对象树前
 * 单独扫描原文。多个分段合并时由调用方取并集，最终只重建一个注释。
 */
export function parsePkPendingUids(xml: string): string[] {
  const uids: string[] = [];
  for (const match of xml.matchAll(/<!--\s*pk_pending\s+([\w,]+)\s*-->/g)) {
    uids.push(
      ...match[1]
        .split(",")
        .map((uid) => uid.trim())
        .filter(Boolean),
    );
  }
  return [...new Set(uids)];
}

/** 构建合并后唯一的 `pk_pending` 注释；空清单不输出。 */
export function buildPkPendingComment(uids: string[]): string {
  const clean = [...new Set(uids)].filter((uid) => uid && !uid.includes("-"));
  return clean.length > 0 ? `<!--pk_pending ${clean.join(",")}-->` : "";
}

/** 抖音新增节点（PK / 在线人数 / 贡献榜 / 礼物图标）的原始形态。 */
export interface XmlExtras {
  /** 内嵌样式表原文；源文件没有时是 `null`（调用方回退到内置旧版）。 */
  style: string | null;
  styleTag: "RecorderXmlStyle" | "BililiveRecorderXmlStyle" | null;
  gi: any[];
  room: any[];
  rank: any[];
  rankUsers: any[];
  pk: any[];
  /** PK 开局/收尾：与 <pk> 同为顶层节点，XSL 按 battle_id 反查（pkbByBattle / pkfByBattle）。 */
  pkb: any[];
  pkf: any[];
  pkUsers: any[];
  /** 文件闭合后仍缺昵称的 uid；合并时取并集并重建尾部注释。 */
  pkPending: string[];
}

/**
 * 取根节点下的新增节点（纯函数）。
 *
 * 只从 `<i>` 直接取，不复用 `traversalObject`：那会递归进 `<rank>`/`<pk>`，
 * 把子节点里的 `u`/`user` 也当成顶层结果，造成映射表串味。
 */
export function parseXmlExtras(jObj: any, xmlData = ""): XmlExtras {
  const root = jObj?.i ?? jObj ?? {};
  const hasRecorder = root.RecorderXmlStyle != null;
  const hasBili = root.BililiveRecorderXmlStyle != null;
  const style = hasRecorder
    ? root.RecorderXmlStyle
    : hasBili
      ? root.BililiveRecorderXmlStyle
      : null;
  return {
    style: typeof style === "string" ? style : null,
    styleTag: hasRecorder ? "RecorderXmlStyle" : hasBili ? "BililiveRecorderXmlStyle" : null,
    gi: toArray(root.gi),
    room: toArray(root.room),
    // `<rank>` 里嵌 `<u>`、`<pk>` 里嵌 `<player>`：解析结果里子节点可能是单个对象，
    // 统一成数组，否则重建时 `<u>` 只有一条会被写成对象（属性错位）。
    rank: toArray(root.rank).map((item: any) => ({ ...item, u: toArray(item?.u) })),
    rankUsers: toArray(root.rank_users).flatMap((item: any) => toArray(item?.user)),
    pk: toArray(root.pk).map((item: any) => ({ ...item, player: toArray(item?.player) })),
    // <pkb> / <pkf> 同样内嵌 <player>：单条时解析成对象，统一成数组，
    // 否则重建 XML 会把昵称/头像/胜负这些就地属性错位写到兄弟节点上。
    pkb: toArray(root.pkb).map((item: any) => ({ ...item, player: toArray(item?.player) })),
    pkf: toArray(root.pkf).map((item: any) => ({ ...item, player: toArray(item?.player) })),
    pkUsers: toArray(root.pk_users).flatMap((item: any) => toArray(item?.user)),
    pkPending: parsePkPendingUids(xmlData),
  };
}

export const parseXmlObj = async (XMLdata: string, parseRaw: boolean = false) => {
  const parser = new XMLParser({
    ignoreAttributes: parseRaw ? false : ["raw"],
    parseTagValue: false,
    // 内嵌样式表必须原样保留：一旦被解析成对象树再重建，缩进与空标签形态都会变，
    // 合并产物就与录制器写出的不一致。与 `generateMergedXmlContent` 的 builder 端对应。
    stopNodes: ["i.RecorderXmlStyle", "i.BililiveRecorderXmlStyle"],
    isArray: (name) => {
      if (["d", "gift", "guard", "sc"].includes(name)) return true;
      // 抖音新增节点统一按数组返回，避免「只有 1 条时是对象、多条时是数组」两种形态
      if (["room", "rank", "pk", "u", "user", "player"].includes(name)) return true;
      return false;
    },
  });
  const jObj = parser.parse(XMLdata);

  let danmuku = [];
  let sc = [];
  let guard = [];
  let gift = [];

  traversalObject(jObj, (key, value) => {
    if (key === "d") {
      danmuku = value;
    } else if (key === "sc") {
      sc = value;
    } else if (key === "guard") {
      guard = value;
    } else if (key === "gift") {
      gift = value;
    }
  });

  return { jObj, danmuku, sc, guard, gift, extras: parseXmlExtras(jObj, XMLdata) };
};

export const parseMetadata = async (input: string) => {
  const data = await parseMeta({ danmaFilePath: input });
  const metadata = {
    streamer: data.username,
    room_id: data.roomId,
    live_title: data.title,
    video_start_time: data.startTimestamp,
    platform: undefined,
  };
  return metadata;
};

/**
 * 解析弹幕
 * @param input 弹幕文件路径
 * @param type 弹幕文件录制平台，解析会有所不同，如果不传则自动判断
 */
export const parseDanmu = async (input: string) => {
  const { danmuku, sc, gift, guard } = await parseXmlFile(input);
  const metadata = await parseMetadata(input);

  const parsedDanmuku = danmuku.map((item) => {
    const pArray = (item["@_p"] as string).split(",");
    const data: Danmu = {
      type: "text",

      text: item["#text"],
      user: item["@_user"],
      ts: Number(pArray[0]),
      timestamp: item["@_timestamp"] ? Number(item["@_timestamp"]) : Number(pArray[4]),
      p: item["@_p"],
    };
    return data;
  });

  const parsedSC = sc.map((item) => {
    const data: SC = {
      type: "sc",
      text: item["#text"],
      user: item["@_user"],
      ts: Number(item["@_ts"]),
      timestamp: item["@_timestamp"] ? Number(item["@_timestamp"]) : undefined,
      gift_count: 1,
      gift_price: item["@_price"],
    };
    return data;
  });

  const parsedGift = gift.map((item) => {
    const data: Gift = {
      type: "gift",
      text: "",
      user: item["@_user"],
      ts: Number(item["@_ts"]),
      timestamp: item["@_timestamp"] ? Number(item["@_timestamp"]) : undefined,
      gift_name: item["@_giftname"],
      gift_count: item["@_giftcount"],
      gift_price: item["@_price"],
    };
    return data;
  });

  const parsedGuard = guard.map((item) => {
    const data: Guard = {
      type: "guard",
      text: "",
      user: item["@_user"],
      ts: Number(item["@_ts"]),
      timestamp: item["@_timestamp"] ? Number(item["@_timestamp"]) : undefined,
      gift_name: item["@_giftname"],
      gift_count: item["@_giftcount"],
      gift_price: item["@_price"],
    };
    return data;
  });

  return { danmu: parsedDanmuku, sc: parsedSC, gift: parsedGift, guard: parsedGuard, metadata };
};

const groupBy = (arr, func) => {
  const map = new Map();
  arr.forEach((item) => {
    const key = func(item);
    if (!map.has(key)) {
      map.set(key, []);
    }
    map.get(key).push(item);
  });
  return map;
};

const uniqBy = (arr, predicate) => {
  const cb = typeof predicate === "function" ? predicate : (o) => o[predicate];

  return [
    ...arr
      .reduce((map, item) => {
        const key = item === null || item === undefined ? item : cb(item);

        map.has(key) || map.set(key, item);

        return map;
      }, new Map())
      .values(),
  ];
};

// 礼物价格计算，最后返回的是人民币价格，单位元
// <gift>，分别金瓜子和银瓜子礼物，银瓜子礼物不算入收入。金瓜子现在又成为金仓鼠，1000金仓鼠可兑换1元人民币，@_raw.total_coin 为这条总金瓜子数量
// @_raw.coin_type === "silver" 银瓜子礼物
// @_raw.coin_type === "gold" 金瓜子礼物
// <sc> @_price 为这条sc的人民币价格，换算成金瓜子需要乘1000
// <guard> @_raw.price*@_raw.num，单位金瓜子
// const calculateGiftPrice = ({ gift, sc, guard }) => {
//   const giftPrice = gift.reduce((acc, cur) => {
//     const raw = JSON.parse(cur["@_raw"]);
//     if (raw.coin_type === "gold") {
//       return acc + raw.total_coin;
//     }
//     return acc;
//   }, 0);

//   const scPrice = sc.reduce((acc, cur) => {
//     return acc + cur["@_price"] * 1000;
//   }, 0);

//   const guardPrice = guard.reduce((acc, cur) => {
//     const raw = JSON.parse(cur["@_raw"]);
//     return acc + raw.price * raw.num;
//   }, 0);

//   return (giftPrice + scPrice + guardPrice) / 1000;
// };

// 生成弹幕报告
export const danmaReport = async (
  input: string,
  options: {
    top: number;
  } = {
    top: 5,
  },
) => {
  // 读取Ass文件
  const { danmuku, sc, guard, gift } = await parseXmlFile(input, true);

  const danmukuLength = danmuku.length;
  const scLength = sc.length;
  const guardLength = guard.length;

  const uniqMember = uniqBy([...danmuku, ...sc, ...gift, ...guard], "@_user").length;

  // danmuku根据@_user进行groupby并统计数量，并取前5名
  const danmukuGroupByUser = Array.from(groupBy(danmuku, (item) => item["@_user"])).map(
    ([key, items]) => {
      return {
        user: key,
        value: items.length,
      };
    },
  );
  danmukuGroupByUser.sort((a, b) => b.value - a.value);
  danmukuGroupByUser.splice(options.top);

  // 礼物价格根据@_user进行groupby并统计数量，并取前5名
  // const priceDanmu = [
  //   ...sc.map((item: any) => ({ ...item, type: "sc" })),
  //   ...guard.map((item: any) => ({ ...item, type: "guard" })),
  //   ...gift.map((item: any) => ({ ...item, type: "gift" })),
  // ];
  // const giftGroupByUser = Array.from(groupBy(priceDanmu, (item) => item["@_user"])).map(
  //   ([key, items]) => {
  //     return {
  //       user: key,
  //       value: calculateGiftPrice({
  //         gift: items.filter((item: any) => item.type === "gift"),
  //         sc: items.filter((item: any) => item.type === "sc"),
  //         guard: items.filter((item: any) => item.type === "guard"),
  //       }),
  //     };
  //   },
  // );
  // giftGroupByUser.sort((a, b) => b.value - a.value);
  // giftGroupByUser.splice(options.top);

  // 总流水计算
  // const giftPrice = calculateGiftPrice({ sc, guard, gift });

  //   const report = `弹幕总数：${danmukuLength}
  // 互动人数：${uniqMember}
  // sc总数：${scLength}
  // 上船总数：${guardLength}
  // 流水：${giftPrice}元

  // 富哥V我50：
  // ${giftGroupByUser.map((item) => `用户：${item.user}，流水：${item.value}元`).join("\n")}

  // 谁是大水王：
  // ${danmukuGroupByUser.map((item) => `用户：${item.user}，弹幕数量：${item.value}`).join("\n")}
  // `;

  return {
    danmaNum: danmukuLength,
    uniqMember,
    scNum: scLength,
    guardNum: guardLength,
    // giftPrice,
  };
};
