/// <reference types="node" />

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { describeCookie } from "../src/apiErrors";

/**
 * 回归护栏：抖音接口错误消息**不得输出完整 cookie**。
 *
 * 背景：上游 `assert(..., "..., cookies: ${cookies}")` 会把整串凭据写进 `main.log`
 * 与录制时间线。当前实现遵循上游，只保留前 30 字符；这里锁住不回退到完整 cookie。
 */
const COOKIE =
  "ttwid=1%7Cabcdefghijklmnop; sessionid=deadbeefdeadbeefdeadbeefdeadbeef; odin_tt=secret-odin";

describe("describeCookie：只输出指纹", () => {
  it("包含长度、ttwid 标记与 sha256 前 8 位", () => {
    const text = describeCookie(COOKIE);
    expect(text).toMatch(/^cookieLen=\d+ hasTtwid=true fp=[0-9a-f]{8}$/);
    expect(text).toContain(`cookieLen=${COOKIE.length}`);
  });

  it("不包含 cookie 的任何值片段", () => {
    const text = describeCookie(COOKIE);
    expect(text).not.toContain("deadbeef");
    expect(text).not.toContain("secret-odin");
    expect(text).not.toContain("1%7Cabcdefghijklmnop");
  });

  it("同一份 cookie 指纹稳定，不同 cookie 指纹不同", () => {
    const fp = (s: string) => describeCookie(s).split("fp=")[1];
    expect(fp(COOKIE)).toBe(fp(COOKIE));
    expect(fp(COOKIE)).not.toBe(fp(`${COOKIE}; x=1`));
  });

  it("无 cookie 时明确标注 none；不含 ttwid 时 hasTtwid=false", () => {
    expect(describeCookie(undefined)).toBe("cookie=none");
    expect(describeCookie("sessionid=abc")).toContain("hasTtwid=false");
  });
});

describe("调用点：错误消息不输出完整 cookie", () => {
  it("douyin_api.ts 遵循上游只保留 cookie 前 30 字符", () => {
    const source = readFileSync(new URL("../src/douyin_api.ts", import.meta.url), "utf8");
    expect(source).not.toContain("cookies: ${cookies}");
    expect(source).toContain("cookies.slice(0, 30)");
  });
});
