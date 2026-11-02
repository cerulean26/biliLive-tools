import { describe, it, expect, vi } from "vitest";

import {
  formatDesc,
  formatPartTitle,
  formatSeasonTitle,
  formatTime,
  formatTitle,
  resolveWebhookUsername,
  toTrimmedText,
} from "../../src/utils/webhook";
import log from "../../src/utils/log";

describe("formatSeasonTitle", () => {
  it("默认模板保留视频标题中的特殊字符和占位符文本", () => {
    const mediaTitle = "视频 $& {{title}}";
    expect(formatSeasonTitle({ mediaTitle })).toBe(mediaTitle);
  });

  it("自定义合集标题去除首尾空白并限制80字", () => {
    expect(formatSeasonTitle({ mediaTitle: "视频标题" }, `  ${"合".repeat(90)}  `)).toBe(
      "合".repeat(80),
    );
  });
});

describe("formatTime", () => {
  it("should format the time correctly", () => {
    const time = "2022-01-01T12:34:56.789Z";
    const result = formatTime(time);
    expect(result).toEqual({
      year: "2022",
      month: "01",
      day: "01",
      hours: "20",
      minutes: "34",
      now: "2022.01.01",
      seconds: "56",
    });
  });
});

describe("formatTitle", () => {
  it("should format the title correctly", () => {
    const options = {
      title: "My Title",
      username: "Jo",
      time: "2022-01-01T12:34:56.789Z",
      roomId: 123456,
      filename: "MyFile",
    };
    const template =
      "Title:{{title}},User:{{user}},Date:{{now}},yyyy:{{yyyy}},MM:{{MM}},dd:{{dd}},hours:{{HH}},m:{{mm}},s:{{ss}}";
    const result = formatTitle(options, template);
    expect(result).toBe(
      "Title:My Title,User:Jo,Date:2022.01.01,yyyy:2022,MM:01,dd:01,hours:20,m:34,s:56",
    );
  });
  it("should format the roomId correctly", () => {
    const options = {
      title: "My Title",
      username: "Jo",
      time: "2022-01-01T12:34:56.789Z",
      roomId: 123456,
      filename: "MyFile",
    };
    const template = "{{roomId}}";
    const result = formatTitle(options, template);
    expect(result).toBe("123456");
  });
  it("should format the filename correctly", () => {
    const options = {
      title: "My Title",
      username: "Jo",
      time: "2022-01-01T12:34:56.789Z",
      roomId: 123456,
      filename: "MyFile",
    };
    const template = "{{filename}}";
    const result = formatTitle(options, template);
    expect(result).toBe("MyFile");
  });
  it("should format the title correctly with ejs", () => {
    const options = {
      title: "My Title",
      username: "Jo",
      time: "2022-01-01T12:34:56.789Z",
      roomId: 123456,
      filename: "MyFile",
    };
    const template = `Title:{{title}}<%= user %>-<%= time.getFullYear() %><%= String(time.getMonth() + 1).padStart(2, "0") %>直播录像`;
    const result = formatTitle(options, template);
    expect(result).toBe("Title:My TitleJo-202201直播录像");
  });

  // it("should format the title correctly with ejs parse error", () => {
  //   const options = {
  //     title: "My Title",
  //     username: "Jo",
  //     time: "2022-01-01T12:34:56.789Z",
  //     roomId: 123456,
  //   };
  //   const template = `Title:{{title}}<%= username %>-<%= time.getFullYear() %><%= String(time.getMonth() + 1).padStart(2, "0") %>直播录像`;
  //   const result = formatTitle(options, template);
  //   expect(result).toBe(
  //     `Title:My Title<%= user %>-<%= time.getFullYear() %><%= String(time.getMonth(`,
  //   );
  // });

  it("should trim the title to 80 characters", () => {
    process.env.TZ = "Europe/London";
    const options = {
      title: "This is a very long title that exceeds 80 characters",
      username: "John Doe",
      time: "2022-01-01T12:34:56.789Z",
      roomId: 123456,
      filename: "MyFile",
    };
    const template = "Title: {{title}}, User: {{user}}, Date: {{now}}";
    const result = formatTitle(options, template);
    expect(result.length).toBe(80);
  });
});

describe("formatPartTitle", () => {
  it("should format part title with index and danma status", () => {
    const options = {
      title: "Live Title",
      username: "Streamer",
      time: "2022-01-01T12:34:56.789Z",
      roomId: 123456,
      filename: "MyFile-弹幕版",
      index: 2,
    };
    const template = "{{filename}}-{{title}}-{{user}}-{{roomId}}-{{index}}-{{hasDanmaStr}}";
    const result = formatPartTitle(options, template);
    expect(result).toBe("MyFile-弹幕版-Live Title-Streamer-123456-2-弹幕版");
  });

  it("should support ejs variables for danma flags", () => {
    const options = {
      title: "Live Title",
      username: "Streamer",
      time: "2022-01-01T12:34:56.789Z",
      roomId: 123456,
      filename: "MyFile",
      index: 1,
    };
    const template = "EJS:<%= isDanmaFile %>-<%= hasDanmaStr %>";
    const result = formatPartTitle(options, template);
    expect(result).toBe("EJS:false-纯享版");
  });

  it("should support ejs variables for index", () => {
    const options = {
      title: "Live Title",
      username: "Streamer",
      time: "2022-01-01T12:34:56.789Z",
      roomId: 123456,
      filename: "MyFile",
      index: 7,
    };
    const template = "P<%= index %>-<%= filename %>";
    const result = formatPartTitle(options, template);
    expect(result).toBe("P7-MyFile");
  });
});

/**
 * 回归护栏：webhook 的 username 不能为空。
 *
 * 背景：抖音偶发只返回 sec_uid、nickname 为空 => owner 为空串 =>
 * /webhook/custom 500 "username is required" => FileOpening/FileClosed 全丢，
 * 录制完成后永远不触发上传（2026-10-26 实测）。
 */
describe("resolveWebhookUsername", () => {
  it("优先使用主播昵称", () => {
    expect(resolveWebhookUsername("主播A", "备注B", 123)).toBe("主播A");
  });

  it("昵称为空时回退到备注名", () => {
    expect(resolveWebhookUsername("", "备注B", 123)).toBe("备注B");
    expect(resolveWebhookUsername(undefined, "备注B", 123)).toBe("备注B");
    expect(resolveWebhookUsername(null, "备注B", 123)).toBe("备注B");
  });

  it("昵称与备注都为空时回退到房间号", () => {
    expect(resolveWebhookUsername("", "", 123)).toBe("123");
    expect(resolveWebhookUsername(undefined, undefined, 123)).toBe("123");
    expect(resolveWebhookUsername("   ", "   ", "room-x")).toBe("room-x");
  });

  it("去除首尾空白", () => {
    expect(resolveWebhookUsername("  主播A  ", "", 1)).toBe("主播A");
    expect(resolveWebhookUsername("", "  备注B  ", 1)).toBe("备注B");
  });
});

/**
 * 入参来自第三方构造的 JSON，类型断言只在编译期有效。
 * `{"username":"","remarks":123}` 曾在 `remarks?.trim()` 处抛 TypeError（500）。
 */
describe("resolveWebhookUsername 对非字符串入参不抛错", () => {
  it("remarks 是数字时按字符串使用", () => {
    expect(resolveWebhookUsername("", 123, 1)).toBe("123");
    // 0 转成 "0" 是有效字符串，不再回退到房间号
    expect(resolveWebhookUsername(undefined, 0, 1)).toBe("0");
  });

  it("对象/布尔/数组视为空，回退到房间号", () => {
    expect(resolveWebhookUsername("", {}, 42)).toBe("42");
    expect(resolveWebhookUsername({}, [], 42)).toBe("42");
    expect(resolveWebhookUsername(true, false, 42)).toBe("42");
  });

  it("全部无法解析时返回空串而不是抛错", () => {
    expect(resolveWebhookUsername({}, [], {})).toBe("");
  });
});

describe("toTrimmedText", () => {
  it("字符串去首尾空白", () => {
    expect(toTrimmedText("  主播A  ")).toBe("主播A");
    expect(toTrimmedText("   ")).toBe("");
  });

  it("有限数值转字符串，NaN/Infinity 视为空", () => {
    expect(toTrimmedText(123)).toBe("123");
    expect(toTrimmedText(0)).toBe("0");
    expect(toTrimmedText(Number.NaN)).toBe("");
    expect(toTrimmedText(Number.POSITIVE_INFINITY)).toBe("");
  });

  it("非字符串非数值一律视为空", () => {
    for (const value of [null, undefined, {}, [], true, () => 1, Symbol("x")]) {
      expect(toTrimmedText(value)).toBe("");
    }
  });
});

describe("模板里的未知变量会留痕", () => {
  const options = {
    title: "直播标题",
    username: "主播A",
    time: "2026-11-03T00:00:00.000Z",
    roomId: "12345",
    filename: "2026-11-03 录像",
  };

  it("标题模板拼错时输出一条日志", () => {
    const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined);
    try {
      const out = formatTitle(options, "【{{user}}】{{titel}}");

      expect(out).toContain("{{titel}}");
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("未知变量"));
    } finally {
      warn.mockRestore();
    }
  });

  it("简介模板里不支持 mediaTitle 时也会提示", () => {
    const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined);
    try {
      formatDesc(options, "{{mediaTitle}}");

      expect(warn).toHaveBeenCalledWith(expect.stringContaining("mediaTitle"));
    } finally {
      warn.mockRestore();
    }
  });

  it("合法模板不输出日志", () => {
    const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined);
    try {
      formatTitle(options, "【{{user}}】{{title}}-{{now}}");

      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});
