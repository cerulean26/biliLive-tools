import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  FOLDER_STRUCTURE_VARS,
  UPLOAD_DESC_VARS,
  UPLOAD_PART_TITLE_VARS,
  UPLOAD_TITLE_VARS,
  describeUnknownTemplateVars,
  findUnknownTemplateVars,
} from "../src/nameRule";

describe("上传预设模板（{{var}} 语法）", () => {
  it("拼错的占位符能被找出来", () => {
    expect(
      findUnknownTemplateVars("【{{user}}】{{titel}}", UPLOAD_TITLE_VARS, "double-brace"),
    ).toEqual(["titel"]);
  });

  it("单花括号在上传模板里是普通文本，不算变量", () => {
    expect(findUnknownTemplateVars("{title}", UPLOAD_TITLE_VARS, "double-brace")).toEqual([]);
  });

  it("合法占位符不报错", () => {
    expect(
      findUnknownTemplateVars("【{{user}}】{{title}}-{{now}}", UPLOAD_TITLE_VARS, "double-brace"),
    ).toEqual([]);
  });

  it("简介里不支持 mediaTitle，能被指出来", () => {
    expect(findUnknownTemplateVars("{{mediaTitle}}", UPLOAD_DESC_VARS, "double-brace")).toEqual([
      "mediaTitle",
    ]);
  });

  it("分P标题里不支持 now，能被指出来", () => {
    expect(findUnknownTemplateVars("{{now}}", UPLOAD_PART_TITLE_VARS, "double-brace")).toEqual([
      "now",
    ]);
  });

  it("ejs 语法同样校验", () => {
    expect(
      findUnknownTemplateVars("<%= user %>-<%= titel %>", UPLOAD_TITLE_VARS, "double-brace"),
    ).toEqual(["titel"]);
  });

  it("提示文案带出建议写法", () => {
    const tip = describeUnknownTemplateVars("{{titel}}", UPLOAD_TITLE_VARS, "double-brace");

    expect(tip).toContain("titel");
    expect(tip).toContain("是不是想写 title？");
  });

  it("三处模板函数的白名单都覆盖各自实现的占位符", () => {
    // 直接读实现源码取键名：以后某个函数新增占位符而白名单没跟上，这条会红
    const source = readFileSync(
      fileURLToPath(new URL("../src/utils/webhook.ts", import.meta.url)),
      "utf8",
    );
    const keysOf = (fnName: string) => {
      const start = source.indexOf(`export function ${fnName}`);
      expect(start).toBeGreaterThan(-1);
      const next = source.indexOf("export function", start + 10);
      const segment = source.slice(start, next === -1 ? source.length : next);
      return [...segment.matchAll(/replaceAll\("\{\{(\w+)\}\}"/g)].map((match) => match[1]);
    };

    const titleKeys = keysOf("formatTitle");
    const descKeys = keysOf("formatDesc");
    const partKeys = keysOf("formatPartTitle");

    expect(titleKeys.length).toBeGreaterThan(0);
    expect(descKeys.length).toBeGreaterThan(0);
    expect(partKeys.length).toBeGreaterThan(0);

    for (const key of titleKeys) expect(UPLOAD_TITLE_VARS).toContain(key);
    for (const key of descKeys) expect(UPLOAD_DESC_VARS).toContain(key);
    for (const key of partKeys) expect(UPLOAD_PART_TITLE_VARS).toContain(key);
  });
});

describe("目录结构模板（{{var}} 语法）", () => {
  it("默认目录结构不报错", () => {
    expect(
      findUnknownTemplateVars(
        "/录播/{{user}}/{{yyyy}}-{{MM}}",
        FOLDER_STRUCTURE_VARS,
        "double-brace",
      ),
    ).toEqual([]);
  });

  it("拼错的变量能被找出来", () => {
    expect(
      findUnknownTemplateVars("/录播/{{usr}}/{{MM}}", FOLDER_STRUCTURE_VARS, "double-brace"),
    ).toEqual(["usr"]);
  });
});
