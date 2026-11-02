import { inspect } from "node:util";

import { describe, expect, it } from "vitest";

import { sanitizeLogArgs } from "../../src/utils/log";

const SECRET = "sessionid=SECRET123456";

const createAxiosError = () => {
  const error: any = new Error("Request failed with status code 500");
  error.isAxiosError = true;
  error.code = "ERR_BAD_RESPONSE";
  error.config = {
    url: "https://live.douyin.com/webcast/room/web/enter/",
    headers: {
      cookie: SECRET,
      Cookie: SECRET,
      Authorization: "Bearer SECRET123456",
      "user-agent": "douyin",
    },
  };
  // Node 适配器把 http.ClientRequest 挂在 request 上，_header 是完整请求头字符串
  error.request = { _header: `GET / HTTP/1.1\r\nCookie: ${SECRET}\r\n` };
  error.response = {
    status: 500,
    data: "err",
    request: { _header: `GET / HTTP/1.1\r\nCookie: ${SECRET}\r\n` },
  };
  return error;
};

describe("sanitizeLogArgs", () => {
  it("axios 错误不残留 cookie 与原始请求头", () => {
    const [result] = sanitizeLogArgs([createAxiosError()]);
    const text = inspect(result, { depth: 6 });

    expect(text).not.toContain("SECRET123456");
    expect(inspect(result.config.headers)).not.toContain("SECRET123456");
    // 保留排障需要的信息
    expect(result.response.status).toBe(500);
    expect(result.config.url).toContain("/webcast/room/web/enter/");
    expect(result.response.request).toBeUndefined();
    expect(result.request).toBeUndefined();
  });

  it("嵌套结构里的 axios 错误同样被清理，且不改动调用方对象", () => {
    const recorder = { id: "r1", auth: SECRET, remarks: "主播" };
    const error = createAxiosError();

    const [result] = sanitizeLogArgs([{ recorder, error }]);
    const text = inspect(result, { depth: 6 });

    expect(text).not.toContain("SECRET123456");
    expect(result.recorder.id).toBe("r1");
    expect(result.recorder.remarks).toBe("主播");
    // 原对象不受影响
    expect(recorder.auth).toBe(SECRET);
    expect(error.request).toBeUndefined(); // 错误对象本身是被就地清理的
  });

  it("普通参数原样返回", () => {
    const result = sanitizeLogArgs(["recorder: text", 42, undefined, null]);
    expect(result).toEqual(["recorder: text", 42, undefined, null]);
  });

  it("循环引用不会死循环", () => {
    const obj: any = { id: "r1" };
    obj.self = obj;
    const [result] = sanitizeLogArgs([obj]);
    expect(result.id).toBe("r1");
    expect(result.self).toBe(result);
  });

  it("函数值只保留占位符，不打印源码", () => {
    const stop = async () => {};
    const cut = () => {};
    const [result] = sanitizeLogArgs([{ id: "r1", stop, cut }]);

    expect(result.id).toBe("r1");
    expect(result.stop).toBe("[Function: stop]");
    expect(result.cut).toBe("[Function: cut]");
    expect(JSON.stringify(result)).not.toContain("=>");
  });
});
