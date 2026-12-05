import { describe, it, expect, vi } from "vitest";
import fs from "fs-extra";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import * as video from "../../src/task/video.js";
import * as utils from "../../src/utils/index.js";
import { taskQueue } from "../../src/task/task.js";
import { DANMU_DEAFULT_CONFIG } from "../../src/presets/danmuPreset.js";
import {
  processDanmuOffset,
  generateMergedXmlContent,
  processXmlItems,
  mergeXml,
  convertXml2Ass,
} from "../../src/task/danmu.js";
import { parseXmlExtras, parseXmlObj } from "../../src/danmu/index.js";

describe("processDanmuOffset", () => {
  // 测试普通弹幕(p属性)的时间偏移
  it("应正确处理普通弹幕的时间偏移", () => {
    const danmuItems = [
      {
        "@_p": "10.5,1,25,16777215,1745081775235,0,123456,123456,0",
        "@_user": "用户1",
        "#text": "测试弹幕1",
      },
      {
        "@_p": "20.8,4,25,16777215,1745081780123,0,234567,234567,0",
        "@_user": "用户2",
        "#text": "测试弹幕2",
      },
    ];
    const videoDuration = 30;
    const startOffset = 60;
    const isP = true;

    const result = processDanmuOffset(danmuItems, videoDuration, startOffset, isP);

    expect(result).toHaveLength(2);
    expect(result[0]["@_p"]).toMatch(/^70.500,/); // 10.5 + 60
    expect(result[1]["@_p"]).toMatch(/^80.800,/); // 20.8 + 60
  });

  // 测试其他类型弹幕(ts属性)的时间偏移
  it("应正确处理其他类型弹幕的时间偏移", () => {
    const items = [
      { "@_ts": "5.2", "@_user": "用户1" },
      { "@_ts": "15.7", "@_user": "用户2" },
    ];
    const videoDuration = 20;
    const startOffset = 30;

    const result = processDanmuOffset(items, videoDuration, startOffset);

    expect(result).toHaveLength(2);
    expect(result[0]["@_ts"]).toBe("35.200"); // 5.2 + 30
    expect(result[1]["@_ts"]).toBe("45.700"); // 15.7 + 30
  });

  // 测试过滤超出视频时长的弹幕
  it("应过滤掉超出视频时长的弹幕", () => {
    const danmuItems = [
      { "@_p": "10.5,1,25,16777215,1745081775235,0,123456,123456,0", "@_user": "用户1" },
      { "@_p": "25.8,4,25,16777215,1745081780123,0,234567,234567,0", "@_user": "用户2" },
      { "@_p": "35.2,1,25,16777215,1745081785456,0,345678,345678,0", "@_user": "用户3" }, // 超出时长
    ];
    const otherItems = [
      { "@_ts": "5.2", "@_user": "用户1" },
      { "@_ts": "15.7", "@_user": "用户2" },
      { "@_ts": "25.3", "@_user": "用户3" }, // 超出时长
    ];

    // 测试普通弹幕
    const resultDanmu = processDanmuOffset(danmuItems, 30, 0, true);
    expect(resultDanmu).toHaveLength(2);
    expect(resultDanmu.map((item) => item["@_user"])).toEqual(["用户1", "用户2"]);

    // 测试其他类型弹幕
    const resultOther = processDanmuOffset(otherItems, 20, 0);
    expect(resultOther).toHaveLength(2);
    expect(resultOther.map((item) => item["@_user"])).toEqual(["用户1", "用户2"]);
  });

  // 测试空数组输入
  it("应正确处理空数组输入", () => {
    const emptyArray = [];

    const resultDanmu = processDanmuOffset(emptyArray, 30, 10, true);
    const resultOther = processDanmuOffset(emptyArray, 30, 10);

    expect(resultDanmu).toHaveLength(0);
    expect(resultOther).toHaveLength(0);
  });

  // 测试正好在视频时长边界的弹幕
  it("应保留正好在视频时长边界的弹幕", () => {
    const danmuItems = [
      { "@_p": "30.0,1,25,16777215,1745081775235,0,123456,123456,0", "@_user": "用户1" },
    ];
    const otherItems = [{ "@_ts": "20.0", "@_user": "用户1" }];

    const resultDanmu = processDanmuOffset(danmuItems, 30, 5, true);
    const resultOther = processDanmuOffset(otherItems, 20, 10);

    expect(resultDanmu).toHaveLength(1);
    expect(resultDanmu[0]["@_p"]).toMatch(/^35.000,/); // 30.0 + 5

    expect(resultOther).toHaveLength(1);
    expect(resultOther[0]["@_ts"]).toBe("30.000"); // 20.0 + 10
  });

  // 测试p属性中的其他参数保持不变
  it("应保持p属性中的其他参数不变", () => {
    const original = {
      "@_p": "10.5,1,25,16777215,1745081775235,0,123456,123456,0",
      "@_user": "用户1",
    };
    const result = processDanmuOffset([original], 30, 5, true)[0];

    const originalParts = original["@_p"].split(",");
    const resultParts = result["@_p"].split(",");

    // 第一个参数是时间，应该被修改
    expect(resultParts[0]).toBe("15.500"); // 10.5 + 5

    // 其他参数应该保持不变
    for (let i = 1; i < originalParts.length; i++) {
      expect(resultParts[i]).toBe(originalParts[i]);
    }
  });
});

describe("generateMergedXmlContent", () => {
  it("应正确生成合并的XML内容", () => {
    const danmuku = [
      {
        "@_p": "10.5,1,25,16777215,1745081775235,0,123456,123456,0",
        "@_user": "用户1",
        "#text": "弹幕1",
      },
    ];
    const gift = [{ "@_ts": "5.2", "@_user": "用户2", "@_giftname": "礼物1" }];
    const sc = [{ "@_ts": "15.7", "@_user": "用户3", "#text": "SC1" }];
    const guard = [{ "@_ts": "20.3", "@_user": "用户4", "@_level": "1" }];

    const result = generateMergedXmlContent(danmuku, gift, sc, guard);

    // 验证基本结构和内容
    expect(result).toContain('<?xml version="1.0" encoding="utf-8"?>');
    expect(result).toContain("<i>");
    expect(result).toContain(
      '<d p="10.5,1,25,16777215,1745081775235,0,123456,123456,0" user="用户1">弹幕1</d>',
    );
    expect(result).toContain('<gift ts="5.2" user="用户2" giftname="礼物1">');
    expect(result).toContain('<sc ts="15.7" user="用户3">SC1</sc>');
    expect(result).toContain('<guard ts="20.3" user="用户4" level="1">');
    expect(result).toContain("</i>");
  });

  it("徽章属性合并后只保留文档序首见，其余剥掉", () => {
    const danmuku = [
      {
        "@_p": "1,1,25,16777215,0,0,1001,1001,0",
        "@_user": "甲",
        "@_uid": "1001",
        "@_badges": "6=webcast/a.png",
        "@_starGuard": "只嘟儿",
        "#text": "首条",
      },
      {
        "@_p": "2,1,25,16777215,0,0,1001,1001,0",
        "@_user": "甲",
        "@_uid": "1001",
        "@_badges": "6=webcast/a.png",
        "@_starGuard": "只嘟儿",
        "#text": "第二条",
      },
      {
        "@_p": "3,1,25,16777215,0,0,111111,111111,0",
        "@_user": "匿名乙",
        "@_uid": "111111",
        "@_badges": "6=webcast/b.png",
        "#text": "另一身份",
      },
    ];

    const result = generateMergedXmlContent(danmuku, [], [], []);
    const rows = [...result.matchAll(/<d\s([^>]*)>/g)].map((m) => m[1]);

    expect(rows).toHaveLength(3);
    expect(rows[0]).toContain('badges="6=webcast/a.png"');
    expect(rows[0]).toContain('starGuard="只嘟儿"');
    expect(rows[1]).not.toContain("badges=");
    expect(rows[1]).not.toContain("starGuard=");
    // 匿名 uid 下不同昵称各写一次，不串徽章
    expect(rows[2]).toContain('badges="6=webcast/b.png"');
  });

  it("礼物徽章属性合并后只保留文档序首见", () => {
    const gift = () => ({
      "@_ts": "1.000",
      "@_uid": "2001",
      "@_user": "乙",
      "@_giftname": "棒棒糖",
      "@_giftcount": "1",
      "@_badges": "6=webcast/a.png",
      "@_starGuard": "只嘟儿",
    });
    const result = generateMergedXmlContent([], [gift(), gift()], [], []);
    const rows = [...result.matchAll(/<gift\s([^>]*)>/g)].map((m) => m[1]);

    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain('badges="6=webcast/a.png"');
    expect(rows[0]).toContain('starGuard="只嘟儿"');
    expect(rows[1]).not.toContain("badges=");
    expect(rows[1]).not.toContain("starGuard=");
  });

  it("旧 XML（无徽章属性）合并不新增徽章列", () => {
    const result = generateMergedXmlContent(
      [{ "@_p": "1,1,25,16777215,0,0,1001,1001,0", "@_user": "甲", "#text": "旧弹幕" }],
      [],
      [],
      [],
    );
    expect(result).not.toContain("badges=");
    expect(result).not.toContain("starGuard=");
  });

  it("应处理空数组输入", () => {
    const result = generateMergedXmlContent([], [], [], []);

    expect(result).toContain('<?xml version="1.0" encoding="utf-8"?>');
    expect(result).toContain("<i>");
    expect(result).toContain("</i>");
  });

  it.each([
    { name: "未传 metadata", metadata: undefined, styleTag: "RecorderXmlStyle" },
    { name: "metadata 为 null", metadata: null, styleTag: "RecorderXmlStyle" },
    { name: "metadata 为空对象", metadata: {}, styleTag: "RecorderXmlStyle" },
    {
      name: "普通录制文件",
      metadata: { user_name: "主播", room_id: "123" },
      styleTag: "RecorderXmlStyle",
    },
    {
      name: "metadata 包含录播姬版本",
      metadata: { BililiveRecorderVersion: "2.0.0", user_name: "主播", room_id: "123" },
      styleTag: "BililiveRecorderXmlStyle",
    },
  ])("$name 时应使用 $styleTag", ({ metadata, styleTag }) => {
    const result = generateMergedXmlContent([], [], [], [], metadata);
    const parsed = new XMLParser().parse(result);

    expect(parsed.i).toHaveProperty(styleTag);
    expect(parsed.i).not.toHaveProperty(
      styleTag === "RecorderXmlStyle" ? "BililiveRecorderXmlStyle" : "RecorderXmlStyle",
    );
  });

  it.each([
    { styleTag: "RecorderXmlStyle", metadata: { user_name: "主播<&>" } },
    {
      styleTag: "BililiveRecorderXmlStyle",
      metadata: { user_name: "主播<&>", BililiveRecorderVersion: "2.0.0" },
    },
  ])("$styleTag 应保留有效的样式、预览脚本和弹幕内容", ({ styleTag, metadata }) => {
    const danmu = {
      "@_p": "3661.125,1,25,16777215,0,0,123456,0",
      "@_user": '用户<&>"',
      "#text": '弹幕<&>"',
    };
    const result = generateMergedXmlContent([danmu], [], [], [], metadata);

    expect(XMLValidator.validate(result)).toBe(true);
    const parsed = new XMLParser({ ignoreAttributes: false, parseTagValue: false }).parse(result);
    const stylesheet = parsed.i[styleTag]["z:stylesheet"];
    expect(parsed["?xml-stylesheet"]).toMatchObject({
      "@_type": "text/xsl",
      "@_href": `#${stylesheet["@_id"]}`,
    });
    expect(stylesheet).toMatchObject({
      "@_version": "1.0",
      "@_id": "s",
      "@_xml:id": "s",
      "@_xmlns:z": "http://www.w3.org/1999/XSL/Transform",
      "z:output": { "@_method": "html" },
      "z:template": { "@_match": "/" },
    });
    for (const tag of ["d", "guard", "sc", "gift"]) {
      expect(result).toContain(`<z:for-each select="/i/${tag}">`);
    }
    expect(parsed.i.metadata).toEqual(metadata);
    expect(parsed.i.d).toEqual(danmu);

    // 执行预览脚本，验证时间格式化和用户 ID 的模板插值未被 XML 转义破坏。
    const cells = Array.from({ length: 5 }, () => ({ textContent: "", innerHTML: "" }));
    cells[4].textContent = danmu["@_p"];
    const preview = new Function("document", stylesheet["z:template"].html.script);
    preview({ querySelectorAll: () => [{}, { querySelectorAll: () => cells }] });

    expect(cells[1].textContent).toBe("01:01:01.125");
    expect(cells[2].innerHTML).toContain(">123456</a>");
  });
});

describe("mergeXml", () => {
  const recorderXml = `<i>
<BililiveRecorder version="2.0.0" />
<BililiveRecorderRecordInfo roomid="123" name="主播" title="直播标题" start_time="2024-08-20T09:48:07+08:00" />
<d p="1,1,25,16777215,0,0,123456,0" user="用户">测试弹幕</d>
</i>`;

  it.each([
    {
      name: "普通录制文件",
      xml: `<i>
<metadata>
<user_name>主播</user_name>
<room_id>123</room_id>
<room_title>直播标题</room_title>
<video_start_time>1724118487000</video_start_time>
<platform>bilibili</platform>
</metadata>
<d p="1,1,25,16777215,0,0,123456,0" user="用户">测试弹幕</d>
</i>`,
      saveMeta: true,
      styleTag: "RecorderXmlStyle",
    },
    {
      name: "录播姬文件",
      xml: recorderXml,
      saveMeta: true,
      styleTag: "BililiveRecorderXmlStyle",
    },
    {
      name: "未保留元数据的录播姬文件",
      xml: recorderXml,
      saveMeta: false,
      styleTag: "RecorderXmlStyle",
    },
  ])("$name 应正确处理 parseMeta 结果", async ({ xml, saveMeta, styleTag }) => {
    const directory = await fs.mkdtemp(join(tmpdir(), "bililive-merge-xml-"));
    const readVideoMeta = vi.spyOn(video, "readVideoMeta").mockResolvedValue({
      format: { duration: 10 },
    } as Awaited<ReturnType<typeof video.readVideoMeta>>);
    try {
      const danmakuPath = join(directory, "input.xml");
      const output = join(directory, "merged.xml");
      await fs.writeFile(danmakuPath, xml);

      await mergeXml([{ videoPath: join(directory, "input.mp4"), danmakuPath }], {
        output,
        saveMeta,
      });

      const parsed = new XMLParser({ ignoreAttributes: false, parseTagValue: false }).parse(
        await fs.readFile(output, "utf8"),
      );
      expect(parsed.i).toHaveProperty(styleTag);
      expect(parsed.i.d["#text"]).toBe("测试弹幕");
      if (saveMeta) {
        expect(parsed.i.metadata).toMatchObject({
          user_name: "主播",
          room_id: "123",
          room_title: "直播标题",
          video_start_time: "1724118487000",
        });
        if (styleTag === "BililiveRecorderXmlStyle") {
          expect(parsed.i.BililiveRecorderVersion).toBe("2.0.0");
        } else {
          expect(parsed.i.metadata.platform).toBe("bilibili");
        }
      } else {
        expect(parsed.i.metadata).toBe("");
      }
    } finally {
      readVideoMeta.mockRestore();
      await fs.remove(directory);
    }
  });
});

describe("genProcessedXml", () => {
  it.each([
    {
      name: "原始录播姬文件",
      metadataXml: `<BililiveRecorder version="2.0.0" />
<BililiveRecorderRecordInfo roomid="123" name="主播" title="直播标题" start_time="2024-08-20T09:48:07+08:00" />`,
    },
    {
      name: "已合并的录播姬文件",
      metadataXml: `<BililiveRecorderVersion>2.0.0</BililiveRecorderVersion>
<metadata>
<user_name>主播</user_name>
<room_id>123</room_id>
<room_title>直播标题</room_title>
<video_start_time>1724118487000</video_start_time>
</metadata>`,
    },
  ])("处理$name 时应保留录播姬字段和样式", async ({ metadataXml }) => {
    const directory = await fs.mkdtemp(join(tmpdir(), "bililive-processed-xml-"));
    const getTempPath = vi.spyOn(utils, "getTempPath").mockReturnValue(directory);
    const getBinPath = vi.spyOn(video, "getBinPath").mockReturnValue({
      ffmpegPath: "",
      ffprobePath: "",
      mesioPath: "",
      bililiveRecorderPath: "",
      audiowaveformPath: "",
      danmuFactoryPath: "",
    });
    // 只检查提交给转换任务的 XML，不启动外部转换程序。
    const addTask = vi.spyOn(taskQueue, "addTask").mockImplementation(() => {});
    try {
      const input = join(directory, "input.xml");
      await fs.writeFile(
        input,
        `<i>
${metadataXml}
<d p="1,1,25,16777215,0,0,123456,0" user="用户">保留弹幕</d>
<d p="2,1,25,16777215,0,0,123456,0" user="用户">过滤弹幕</d>
</i>`,
      );

      const task = await convertXml2Ass(
        { input, output: "processed" },
        {
          ...DANMU_DEAFULT_CONFIG,
          filterFunction: 'function filter(type, danmu) { return danmu["#text"] !== "过滤弹幕"; }',
        },
        { temp: true },
      );
      const xml = await fs.readFile(task.input, "utf8");
      expect(XMLValidator.validate(xml)).toBe(true);
      const parsed = new XMLParser({ ignoreAttributes: false, parseTagValue: false }).parse(xml);
      expect(parsed.i.metadata).toMatchObject({
        user_name: "主播",
        room_id: "123",
        room_title: "直播标题",
        video_start_time: "1724118487000",
      });
      expect(parsed.i.BililiveRecorderVersion).toBe("2.0.0");
      expect(parsed.i).toHaveProperty("BililiveRecorderXmlStyle");
      expect(parsed.i).not.toHaveProperty("RecorderXmlStyle");
      expect(parsed.i.d["#text"]).toBe("保留弹幕");
      expect(xml).not.toContain("过滤弹幕");
      expect(addTask).toHaveBeenCalledWith(task, true);
    } finally {
      addTask.mockRestore();
      getBinPath.mockRestore();
      getTempPath.mockRestore();
      await fs.remove(directory);
    }
  });
});

describe("processXmlItems", () => {
  it("应支持将 danmu 转换为 gift 并重新分桶", () => {
    const result = processXmlItems(
      [
        {
          sourceType: "danmu",
          item: {
            "@_p": "10.5,1,25,16777215,1745081775235,0,123456,123456,0",
            "@_user": "用户1",
            "#text": "弹幕1",
          },
        },
      ],
      `
      function transform(type, data) {
        if (type !== "danmu") return data;
        return {
          type: "gift",
          "@_ts": "10.5",
          "@_user": data["@_user"],
          "@_giftname": data["#text"],
          "@_giftcount": "1",
        };
      }
      `,
    );

    expect(result.danmu).toHaveLength(0);
    expect(result.gift).toHaveLength(1);
    expect(result.gift[0]["@_giftname"]).toBe("弹幕1");
    expect(result.gift[0]["@_user"]).toBe("用户1");
  });

  it("应在 filter 后再执行 transform", () => {
    const result = processXmlItems(
      [
        {
          sourceType: "danmu",
          item: {
            "@_p": "10.5,1,25,16777215,1745081775235,0,123456,123456,0",
            "@_user": "保留用户",
            "#text": "保留弹幕",
          },
        },
        {
          sourceType: "danmu",
          item: {
            "@_p": "11.5,1,25,16777215,1745081775235,0,123456,123456,0",
            "@_user": "过滤用户",
            "#text": "过滤弹幕",
          },
        },
      ],
      `
      function filter(type, data) {
        return data["@_user"] !== "过滤用户";
      }
      function transform(type, data) {
        return {
          type: "gift",
          "@_ts": "20.0",
          "@_user": data["@_user"],
          "@_giftname": data["#text"],
        };
      }
      `,
    );

    expect(result.gift).toHaveLength(1);
    expect(result.gift[0]["@_user"]).toBe("保留用户");
  });

  it("目标类型缺少必需字段时应丢弃该条数据", () => {
    const result = processXmlItems(
      [
        {
          sourceType: "danmu",
          item: {
            "@_p": "10.5,1,25,16777215,1745081775235,0,123456,123456,0",
            "@_user": "用户1",
            "#text": "弹幕1",
          },
        },
      ],
      `
      function transform(type, data) {
        return {
          type: "gift",
          "@_user": data["@_user"],
          "@_giftname": data["#text"],
        };
      }
      `,
    );

    expect(result.danmu).toHaveLength(0);
    expect(result.gift).toHaveLength(0);
    expect(result.sc).toHaveLength(0);
    expect(result.guard).toHaveLength(0);
  });
});

describe("parseXmlExtras", () => {
  const xml = `<i>
<metadata><room_id>1</room_id></metadata>
<RecorderXmlStyle><z:stylesheet version="1.0"><z:template match="/"/></z:stylesheet></RecorderXmlStyle>
<gi i="6937" n="点亮粉丝团" u="a.png"></gi>
<room ts="1.5" online="5712"></room>
<rank ts="0"><u uid="u1" nick="A"></u></rank>
<rank_users><user uid="u1" nick="A" a="100x100/x"></user></rank_users>
<pkb ts="1" battle_id="B1" start="1792161250000" dur="300"><player uid="u1" nick="开赛名" a="a.png"></player></pkb>
<pk ts="3" battle_id="B1"><player uid="u1" score="10" rank="1"></player></pk>
<pkf ts="5" battle_id="B1" end="1792161550000"><player uid="u1" result="1" score="99"></player></pkf>
<pk_users><user uid="u1" nick="甲"></user></pk_users>
</i>`;

  it("应从根节点取新增节点，且嵌套子节点也统一成数组", async () => {
    const { extras } = await parseXmlObj(xml, true);
    expect(extras.gi).toHaveLength(1);
    expect(extras.room[0]).toMatchObject({ "@_ts": "1.5", "@_online": "5712" });
    // 单条时必须也是数组：若是对象，重建 XML 会把它写成属性错位的兄弟节点
    expect(Array.isArray(extras.rank[0].u)).toBe(true);
    expect(extras.rank[0].u[0]).toMatchObject({ "@_uid": "u1", "@_nick": "A" });
    expect(Array.isArray(extras.pk[0].player)).toBe(true);
    expect(extras.rankUsers[0]).toMatchObject({ "@_uid": "u1", "@_a": "100x100/x" });
    expect(extras.pkUsers).toHaveLength(1);
    expect(extras.styleTag).toBe("RecorderXmlStyle");
    expect(extras.style).toContain("z:stylesheet");
    // PK 开赛/收尾是顶层独立节点，同样要把内嵌 <player> 统一成数组
    expect(extras.pkb).toHaveLength(1);
    expect(extras.pkf).toHaveLength(1);
    expect(Array.isArray(extras.pkb[0].player)).toBe(true);
    expect(extras.pkb[0].player[0]).toMatchObject({ "@_uid": "u1", "@_nick": "开赛名" });
    expect(extras.pkf[0].player[0]).toMatchObject({ "@_result": "1", "@_score": "99" });
  });

  it("忽略旧产物根元素后的 pk_pending 注释", async () => {
    const { extras } = await parseXmlObj(`${xml}\n<!--pk_pending 123,456,123-->`, true);
    expect(extras).not.toHaveProperty("pkPending");
  });

  it("重建 XML 时 <pkb>/<pkf> 不丢（过滤/转换路径用的是同一个纯函数）", async () => {
    const { extras } = await parseXmlObj(xml, true);
    const rebuilt = generateMergedXmlContent([], [], [], [], null, extras);
    expect(rebuilt).toContain("<pkb");
    expect(rebuilt).toContain("<pkf");
    expect(rebuilt).toContain('nick="开赛名"');
    expect(rebuilt).toContain('result="1"');
  });

  it("没有内嵌样式表时 style 为 null，调用方回退内置旧版", async () => {
    const { extras } = await parseXmlObj(`<i><d p="1">hi</d></i>`, true);
    expect(extras.style).toBeNull();
    expect(extras.styleTag).toBeNull();
    expect(extras.gi).toEqual([]);
    expect(extras.pk).toEqual([]);
  });
});

describe("mergeXml 保留抖音新增节点", () => {
  const styleMarker = "MERGED-STYLE-MARKER";
  const style = `<z:stylesheet version="1.0" id="s"><z:output method="html"/><z:template match="/"><html><h1>${styleMarker}</h1></html></z:template></z:stylesheet>`;

  const buildXml = (
    battleId: string,
    ts: string,
    online: string,
    legacyPending: string[] = [],
  ) => `<i>
<metadata><user_name>主播</user_name><room_id>1</room_id></metadata>
<RecorderXmlStyle>${style}</RecorderXmlStyle>
<gi i="6937" n="点亮粉丝团" u="a.png"></gi>
<room ts="${ts}" online="${online}"></room>
<rank ts="${ts}"><u uid="u1" nick="A"></u></rank>
<rank_users><user uid="u1" nick="A" a="100x100/x"></user></rank_users>
<pk timestamp="1000" ts="${ts}" battle_id="${battleId}"><player uid="u1" score="10" rank="1"></player></pk>
<pk_users><user uid="u1" nick="甲"></user></pk_users>
</i>${legacyPending.length ? `\n<!--pk_pending ${legacyPending.join(",")}-->` : ""}`;

  it("两份输入：节点相加、ts 偏移、映射表去重、样式表沿用源文件", async () => {
    const directory = await fs.mkdtemp(join(tmpdir(), "bililive-merge-extras-"));
    const readVideoMeta = vi.spyOn(video, "readVideoMeta").mockResolvedValue({
      format: { duration: 10 },
    } as Awaited<ReturnType<typeof video.readVideoMeta>>);
    try {
      const a = join(directory, "a.xml");
      const b = join(directory, "b.xml");
      const output = join(directory, "merged.xml");
      await fs.writeFile(a, buildXml("B1", "1.5", "5712"));
      await fs.writeFile(b, buildXml("B2", "0.5", "5700"));

      await mergeXml(
        [
          { videoPath: join(directory, "a.mp4"), danmakuPath: a },
          { videoPath: join(directory, "b.mp4"), danmakuPath: b },
        ],
        { output, saveMeta: true },
      );

      const raw = await fs.readFile(output, "utf8");
      // 样式表跟着源文件走：内置旧版没有这个标记，出现即证明没被回退
      expect(raw).toContain(styleMarker);

      const parsed = new XMLParser({
        ignoreAttributes: false,
        parseTagValue: false,
        isArray: (name) => ["gi", "room", "rank", "pk", "u", "user", "player"].includes(name),
      }).parse(raw);

      expect(parsed.i.pk).toHaveLength(2);
      expect(parsed.i.pk[0]["@_battle_id"]).toBe("B1");
      expect(parsed.i.pk[1]["@_battle_id"]).toBe("B2");
      // 第二份 ts=0.5 加上第一份时长 10s
      expect(parsed.i.pk[0]["@_ts"]).toBe("1.500");
      expect(parsed.i.pk[1]["@_ts"]).toBe("10.500");
      expect(parsed.i.pk[1]["@_timestamp"]).toBe("1000");

      expect(parsed.i.room).toHaveLength(2);
      expect(parsed.i.room[1]["@_online"]).toBe("5700");

      // 映射表按主键去重：两份输入内容相同，合并后各只剩 1 条
      expect(parsed.i.gi).toHaveLength(1);
      expect(parsed.i.rank_users.user).toHaveLength(1);
      expect(parsed.i.pk_users.user).toHaveLength(1);
    } finally {
      readVideoMeta.mockRestore();
      await fs.remove(directory);
    }
  });

  it("合并旧产物时不保留已废弃的 pk_pending 注释", async () => {
    const directory = await fs.mkdtemp(join(tmpdir(), "bililive-merge-legacy-pk-pending-"));
    const readVideoMeta = vi.spyOn(video, "readVideoMeta").mockResolvedValue({
      format: { duration: 10 },
    } as Awaited<ReturnType<typeof video.readVideoMeta>>);
    try {
      const a = join(directory, "a.xml");
      const b = join(directory, "b.xml");
      const output = join(directory, "merged.xml");
      await fs.writeFile(a, buildXml("B1", "1.5", "5712", ["123", "456"]));
      await fs.writeFile(b, buildXml("B2", "0.5", "5700", ["456", "789"]));

      await mergeXml(
        [
          { videoPath: join(directory, "a.mp4"), danmakuPath: a },
          { videoPath: join(directory, "b.mp4"), danmakuPath: b },
        ],
        { output, saveMeta: true },
      );

      const raw = await fs.readFile(output, "utf8");
      expect(XMLValidator.validate(raw)).toBe(true);
      expect(raw).not.toContain("pk_pending");
    } finally {
      readVideoMeta.mockRestore();
      await fs.remove(directory);
    }
  });
});

describe("mergeXml 映射表键与 PK 开赛/收尾", () => {
  const style = `<z:stylesheet version="1.0" id="s"><z:template match="/"/></z:stylesheet>`;
  const wrap = (body: string) => `<i>
<metadata><user_name>主播</user_name><room_id>1</room_id></metadata>
<RecorderXmlStyle>${style}</RecorderXmlStyle>
${body}
</i>`;

  /** 合并两份 XML 并回读根节点；键的口径与浏览器 XSL 的 concat(@i,'|',@n) 一致。 */
  const mergeTwo = async (a: string, b: string) => {
    const directory = await fs.mkdtemp(join(tmpdir(), "bililive-merge-keys-"));
    const readVideoMeta = vi.spyOn(video, "readVideoMeta").mockResolvedValue({
      format: { duration: 10 },
    } as Awaited<ReturnType<typeof video.readVideoMeta>>);
    try {
      const aPath = join(directory, "a.xml");
      const bPath = join(directory, "b.xml");
      const output = join(directory, "merged.xml");
      await fs.writeFile(aPath, wrap(a));
      await fs.writeFile(bPath, wrap(b));
      await mergeXml(
        [
          { videoPath: join(directory, "a.mp4"), danmakuPath: aPath },
          { videoPath: join(directory, "b.mp4"), danmakuPath: bPath },
        ],
        { output, saveMeta: true },
      );
      const raw = await fs.readFile(output, "utf8");
      return new XMLParser({
        ignoreAttributes: false,
        parseTagValue: false,
        isArray: (name) =>
          ["gi", "gift", "rank_users", "pk_users", "user", "pk", "pkb", "pkf", "player"].includes(
            name,
          ),
      }).parse(raw).i;
    } finally {
      readVideoMeta.mockRestore();
      await fs.remove(directory);
    }
  };

  const giKeys = (root: any): string[] =>
    (root.gi ?? []).map((item: any) => `${item["@_i"] ?? ""}|${item["@_n"] ?? ""}`);

  it("同一 giftId 的不同礼物名各留一行，每条礼物都能查回图标", async () => {
    const root = await mergeTwo(
      `<gi i="685" n="粉丝团灯牌" u="a.png"></gi>
<gi i="685" n="点点星光" u="b.png"></gi>
<gi i="6937" n="点亮粉丝团" u="c.png"></gi>
<gift ts="1.0" giftname="点点星光" giftid="685"></gift>
<rank_users><user uid="111111" nick="神秘人A" a="x.png"></user></rank_users>
<pk_users><user uid="u1" nick="甲"></user></pk_users>`,
      `<gi i="685" n="粉丝团灯牌" u="a.png"></gi>
<gi i="685" n="闪烁星河" u="d.png"></gi>
<gi i="6938" n="点亮粉丝团" u="e.png"></gi>
<gift ts="1.0" giftname="闪烁星河" giftid="685"></gift>
<rank_users><user uid="111111" nick="神秘人B" a="y.png"></user></rank_users>
<pk_users><user uid="u1" nick="乙"></user></pk_users>`,
    );

    // 完全重复的 (i,n) 合并成 1 条；同 id 不同名、同名不同 id 都必须保留
    expect(giKeys(root).sort()).toEqual(
      [
        "685|粉丝团灯牌",
        "685|点点星光",
        "685|闪烁星河",
        "6937|点亮粉丝团",
        "6938|点亮粉丝团",
      ].sort(),
    );
    // XSL 用 key('giById',concat(@giftid,'|',@giftname)) 取 @u：每条礼物都要命中声明行
    const giftKeys = (root.gift ?? []).map(
      (g: any) => `${g["@_giftid"] ?? ""}|${g["@_giftname"] ?? ""}`,
    );
    for (const key of giftKeys) expect(giKeys(root)).toContain(key);

    // rankUser 同样是 (uid,nick) 复合键：匿名 uid 下两个昵称不能串成一个人
    const rankUsers = root.rank_users[0].user;
    expect(rankUsers).toHaveLength(2);
    expect(rankUsers.map((u: any) => `${u["@_uid"]}|${u["@_nick"]}`).sort()).toEqual(
      ["111111|神秘人A", "111111|神秘人B"].sort(),
    );
    expect(rankUsers.map((u: any) => u["@_a"]).sort()).toEqual(["x.png", "y.png"].sort());

    // pk_users 在 XSL 里按 uid 线性查找，仍按 uid 去重、保留首见
    expect(root.pk_users[0].user).toHaveLength(1);
    expect(root.pk_users[0].user[0]["@_nick"]).toBe("甲");
  });

  it("giftId 缺失时按「空串|礼物名」去重，不误删不同礼物名", async () => {
    const root = await mergeTwo(
      `<gi i="" n="小心心" u="f.png"></gi>
<gi i="" n="小心心" u="f.png"></gi>`,
      `<gi i="" n="小心心" u="f.png"></gi>
<gi i="" n="棒棒糖" u="g.png"></gi>`,
    );
    expect(giKeys(root).sort()).toEqual(["|小心心", "|棒棒糖"].sort());
  });

  it("合并保留 <pkb>/<pkf>：@ts 按分段偏移，绝对时间与就地档案不动", async () => {
    const root = await mergeTwo(
      `<pkb ts="1.000" battle_id="B1" start="1792161250000" dur="300"><player uid="u1" nick="甲开赛" a="a.png"></player></pkb>
<pk ts="2.000" battle_id="B1"><player uid="u1" score="10"></player></pk>
<pkf ts="9.000" battle_id="B1" end="1792161550000"><player uid="u1" result="1" score="99"></player></pkf>`,
      `<pkb ts="0.500" battle_id="B2" start="1792161350000" dur="300"><player uid="u2" nick="乙开赛" a="b.png"></player></pkb>
<pk ts="1.500" battle_id="B2"><player uid="u2" score="20"></player></pk>
<pkf ts="8.000" battle_id="B2" end="1792161650000"><player uid="u2" result="2" score="88"></player></pkf>`,
    );

    // XSL 的 pkByBattle / pkbByBattle / pkfByBattle 都按 battle_id 反查：三类节点必须同在
    expect(root.pkb).toHaveLength(2);
    expect(root.pk).toHaveLength(2);
    expect(root.pkf).toHaveLength(2);
    const battleIds = root.pk.map((item: any) => item["@_battle_id"]);
    expect(battleIds).toEqual(["B1", "B2"]);
    for (const bid of battleIds) {
      expect(root.pkb.map((item: any) => item["@_battle_id"])).toContain(bid);
      expect(root.pkf.map((item: any) => item["@_battle_id"])).toContain(bid);
    }

    // @ts 是相对秒：第二段整体 +10（第一段视频 10s）；@start / @end 是绝对毫秒，不能动
    expect(root.pkb.map((item: any) => item["@_ts"])).toEqual(["1.000", "10.500"]);
    expect(root.pk.map((item: any) => item["@_ts"])).toEqual(["2.000", "11.500"]);
    expect(root.pkf.map((item: any) => item["@_ts"])).toEqual(["9.000", "18.000"]);
    expect(root.pkb.map((item: any) => item["@_start"])).toEqual([
      "1792161250000",
      "1792161350000",
    ]);
    expect(root.pkf.map((item: any) => item["@_end"])).toEqual(["1792161550000", "1792161650000"]);
    expect(root.pkb.map((item: any) => item["@_dur"])).toEqual(["300", "300"]);

    // 就地档案：单条 <player> 也必须是数组，昵称/头像/胜负/终局分数不能丢
    expect(root.pkb[0].player[0]).toMatchObject({
      "@_uid": "u1",
      "@_nick": "甲开赛",
      "@_a": "a.png",
    });
    expect(root.pkf[1].player[0]).toMatchObject({
      "@_uid": "u2",
      "@_result": "2",
      "@_score": "88",
    });
  });
});

describe("mergeXml 礼物图标与贡献榜头像的新旧格式", () => {
  const legacyStyle = `<z:stylesheet version="1.0" id="s"><z:key name="giById" match="gi" use="concat(@i,'|',@n)"/><z:key name="rankUser" match="rank_users/user" use="concat(@uid,'|',@nick)"/><z:template match="/"><html><body>LEGACY-ASSET-STYLE</body></html></z:template></z:stylesheet>`;
  const inlineStyle = `<z:stylesheet version="1.0" id="s"><z:key name="giftIconByGift" match="gift[@icon]" use="concat(@giftid,'|',@giftname)"/><z:key name="giftAvatarByUser" match="gift[@a]" use="concat(@uid,'|',@user)"/><z:key name="rankAvatarByUser" match="rank/u[@a]" use="concat(@uid,'|',@nick)"/><z:template match="/"><html><body>INLINE-ASSET-STYLE</body></html></z:template></z:stylesheet>`;
  const wrap = (style: string, body: string) => `<i>
<metadata><user_name>主播</user_name><room_id>1</room_id></metadata>
<RecorderXmlStyle>${style}</RecorderXmlStyle>
${body}
</i>`;

  const mergeTwo = async (a: string, b: string) => {
    const directory = await fs.mkdtemp(join(tmpdir(), "bililive-merge-inline-assets-"));
    const readVideoMeta = vi.spyOn(video, "readVideoMeta").mockResolvedValue({
      format: { duration: 10 },
    } as Awaited<ReturnType<typeof video.readVideoMeta>>);
    try {
      const aPath = join(directory, "a.xml");
      const bPath = join(directory, "b.xml");
      const output = join(directory, "merged.xml");
      await fs.writeFile(aPath, a);
      await fs.writeFile(bPath, b);
      await mergeXml(
        [
          { videoPath: join(directory, "a.mp4"), danmakuPath: aPath },
          { videoPath: join(directory, "b.mp4"), danmakuPath: bPath },
        ],
        { output, saveMeta: true },
      );
      const raw = await fs.readFile(output, "utf8");
      expect(XMLValidator.validate(raw)).toBe(true);
      const root = new XMLParser({
        ignoreAttributes: false,
        parseTagValue: false,
        isArray: (name) => ["gi", "gift", "rank", "rank_users", "user", "u"].includes(name),
      }).parse(raw).i;
      return { raw, root };
    } finally {
      readVideoMeta.mockRestore();
      await fs.remove(directory);
    }
  };

  it("两份新格式合并后保留首见内联属性，不生成旧声明表", async () => {
    const first = wrap(
      inlineStyle,
      `<gift ts="1.000" giftid="685" giftname="点点星光" icon="first.png" user="甲" uid="1"/>
<gift ts="2.000" giftid="685" giftname="点点星光" user="甲" uid="1"/>
<rank ts="1.000"><u uid="111111" nick="A" a="first-a.png"/><u uid="111111" nick="B"/></rank>
<rank ts="2.000"><u uid="111111" nick="A"/><u uid="111111" nick="B" a="first-b.png"/></rank>`,
    );
    const second = wrap(
      inlineStyle,
      `<gift ts="0.500" giftid="685" giftname="点点星光" icon="second.png" user="甲" uid="1"/>
<rank ts="0.500"><u uid="111111" nick="A" a="second-a.png"/><u uid="111111" nick="B" a="second-b.png"/></rank>`,
    );

    const { raw, root } = await mergeTwo(first, second);
    expect(raw).toContain("INLINE-ASSET-STYLE");
    expect(raw).not.toMatch(/<gi(?:\s|>)/);
    expect(raw).not.toContain("<rank_users>");
    expect(root.gift).toHaveLength(3);
    expect(root.gift.filter((item: any) => item["@_icon"])).toEqual([
      expect.objectContaining({ "@_ts": "1.000", "@_icon": "first.png" }),
    ]);
    expect(root.rank).toHaveLength(3);
    const avatars = root.rank
      .flatMap((snapshot: any) => snapshot.u)
      .filter((user: any) => user["@_a"]);
    expect(avatars).toEqual([
      expect.objectContaining({ "@_uid": "111111", "@_nick": "A", "@_a": "first-a.png" }),
      expect.objectContaining({ "@_uid": "111111", "@_nick": "B", "@_a": "first-b.png" }),
    ]);
  });

  it("头像框与头像各自首见折叠：首条有头像无框、后续有框时框不能被吃掉", async () => {
    const first = wrap(
      inlineStyle,
      `<rank ts="1.000"><u uid="111111" nick="A" a="a.png"/><u uid="111111" nick="B" a="b.png"/></rank>`,
    );
    const second = wrap(
      inlineStyle,
      `<rank ts="2.000"><u uid="111111" nick="A" frame="f-a.png"/><u uid="111111" nick="B" frame="f-b.png"/></rank>
<rank ts="3.000"><u uid="111111" nick="A" frame="dup.png"/></rank>`,
    );

    const { root } = await mergeTwo(first, second);
    const frames = root.rank
      .flatMap((snapshot: any) => snapshot.u)
      .filter((user: any) => user["@_frame"]);
    expect(frames).toEqual([
      expect.objectContaining({ "@_uid": "111111", "@_nick": "A", "@_frame": "f-a.png" }),
      expect.objectContaining({ "@_uid": "111111", "@_nick": "B", "@_frame": "f-b.png" }),
    ]);
    // 头像仍只保留首见的两条，不因框的加入而重复
    expect(
      root.rank.flatMap((snapshot: any) => snapshot.u).filter((user: any) => user["@_a"]),
    ).toHaveLength(2);
  });

  it.each(["旧→新", "新→旧"])("%s 混用时应选新样式，并把旧声明折叠为首见内联", async (order) => {
    const legacy = wrap(
      legacyStyle,
      `<gi i="685" n="点点星光" u="legacy.png"/>
<gift ts="1.000" giftid="685" giftname="点点星光" user="甲" uid="1"/>
<rank ts="1.000"><u uid="111111" nick="A"/></rank>
<rank_users><user uid="111111" nick="A" a="legacy-a.png"/></rank_users>`,
    );
    const inline = wrap(
      inlineStyle,
      `<gift ts="0.500" giftid="685" giftname="点点星光" icon="inline.png" user="甲" uid="1"/>
<rank ts="0.500"><u uid="111111" nick="A" a="inline-a.png"/></rank>`,
    );
    const legacyFirst = order === "旧→新";
    const { raw, root } = await mergeTwo(
      legacyFirst ? legacy : inline,
      legacyFirst ? inline : legacy,
    );

    expect(raw).toContain("INLINE-ASSET-STYLE");
    expect(raw).not.toContain("LEGACY-ASSET-STYLE");
    expect(raw).not.toMatch(/<gi(?:\s|>)/);
    expect(raw).not.toContain("<rank_users>");
    const icons = root.gift.filter((item: any) => item["@_icon"]);
    const avatars = root.rank
      .flatMap((snapshot: any) => snapshot.u)
      .filter((user: any) => user["@_a"]);
    expect(icons).toHaveLength(1);
    expect(avatars).toHaveLength(1);
    expect(icons[0]["@_icon"]).toBe(legacyFirst ? "legacy.png" : "inline.png");
    expect(avatars[0]["@_a"]).toBe(legacyFirst ? "legacy-a.png" : "inline-a.png");
  });

  it("旧表转内联时保留复合键：同 ID 不同名、匿名 uid 不同昵称与缺 giftId", async () => {
    const legacy = wrap(
      legacyStyle,
      `<gi i="685" n="粉丝团灯牌" u="lamp.png"/>
<gi i="685" n="点点星光" u="star.png"/>
<gi i="" n="小心心" u="noid.png"/>
<gift ts="1.000" giftid="685" giftname="粉丝团灯牌"/>
<gift ts="2.000" giftid="685" giftname="点点星光"/>
<gift ts="3.000" giftname="小心心"/>
<rank ts="1.000"><u uid="111111" nick="A"/><u uid="111111" nick="B"/></rank>
<rank_users><user uid="111111" nick="A" a="a.png"/><user uid="111111" nick="B" a="b.png"/></rank_users>`,
    );
    const { raw, root } = await mergeTwo(wrap(inlineStyle, ""), legacy);

    expect(raw).not.toMatch(/<gi(?:\s|>)/);
    expect(raw).not.toContain("<rank_users>");
    expect(
      root.gift.map((item: any) => [item["@_giftid"] ?? "", item["@_giftname"], item["@_icon"]]),
    ).toEqual([
      ["685", "粉丝团灯牌", "lamp.png"],
      ["685", "点点星光", "star.png"],
      ["", "小心心", "noid.png"],
    ]);
    expect(root.rank[0].u).toEqual([
      expect.objectContaining({ "@_uid": "111111", "@_nick": "A", "@_a": "a.png" }),
      expect.objectContaining({ "@_uid": "111111", "@_nick": "B", "@_a": "b.png" }),
    ]);
  });
});
