import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import Config, { AppConfig } from "../src/config.js";
import log from "../src/utils/log.js";

describe("Config", () => {
  let tempDir: string;
  let configPath: string;

  beforeEach(() => {
    // 当前 Vitest 下模块级 vi.mock() 不稳定；直接替换生产代码持有的日志对象方法。
    vi.spyOn(log, "error").mockImplementation(() => undefined);
    vi.spyOn(log, "warn").mockImplementation(() => undefined);
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "shared-config-test-"));
    configPath = path.join(tempDir, "config.json");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("初始化新文件时会写入默认配置", () => {
    const config = new Config();

    config.init(configPath, { foo: "bar", count: 1 });

    expect(fs.existsSync(configPath)).toBe(true);
    expect(JSON.parse(fs.readFileSync(configPath, "utf-8"))).toEqual({
      foo: "bar",
      count: 1,
    });
  });

  it("get、set、setAll、clear 会同步文件并触发 update 事件", () => {
    const config = new Config();
    const onUpdate = vi.fn();

    config.init(configPath, { count: 1 });
    config.on("update", onUpdate);

    expect(config.get("count")).toBe(1);

    config.set("count", 2);
    expect(config.get("count")).toBe(2);
    expect(onUpdate).toHaveBeenNthCalledWith(1, { count: 2 }, { count: 1 }, "count");
    expect(JSON.parse(fs.readFileSync(configPath, "utf-8"))).toEqual({ count: 2 });

    config.setAll({ enabled: true });
    expect(onUpdate).toHaveBeenNthCalledWith(2, { enabled: true }, { count: 2 }, null);
    expect(JSON.parse(fs.readFileSync(configPath, "utf-8"))).toEqual({ enabled: true });

    config.clear();
    expect(JSON.parse(fs.readFileSync(configPath, "utf-8"))).toEqual({});
  });

  it("get 和 set 支持使用点路径读写嵌套字段", () => {
    const config = new Config();
    const onUpdate = vi.fn();

    config.init(configPath, {
      nested: {
        value: 1,
      },
    });
    config.on("update", onUpdate);

    expect(config.get("nested.value")).toBe(1);
    expect(config.get("nested.missing")).toBeUndefined();

    config.set("nested.value", 2);
    config.set("nested.extra.label", "ok");

    expect(config.get("nested.value")).toBe(2);
    expect(config.get("nested.extra.label")).toBe("ok");
    expect(onUpdate).toHaveBeenNthCalledWith(
      1,
      {
        nested: {
          value: 2,
        },
      },
      {
        nested: {
          value: 1,
        },
      },
      "nested.value",
    );
    expect(onUpdate).toHaveBeenNthCalledWith(
      2,
      {
        nested: {
          value: 2,
          extra: {
            label: "ok",
          },
        },
      },
      {
        nested: {
          value: 2,
        },
      },
      "nested.extra.label",
    );
    expect(JSON.parse(fs.readFileSync(configPath, "utf-8"))).toEqual({
      nested: {
        value: 2,
        extra: {
          label: "ok",
        },
      },
    });
  });

  it("已有配置文件时会与初始化默认值深度合并", () => {
    fs.writeFileSync(configPath, JSON.stringify({ nested: { keep: true }, count: 2 }));

    const config = new Config();
    config.init(configPath, {
      nested: { keep: false, append: "value" },
      extra: "default",
    });

    expect(config.read()).toEqual({
      nested: { keep: true, append: "value" },
      count: 2,
      extra: "default",
    });
  });

  it("配置文件损坏时会回退到初始化数据", () => {
    fs.writeFileSync(configPath, "{broken-json");

    const config = new Config();
    config.init(configPath, { recovered: true });

    expect(config.read()).toEqual({ recovered: true });
  });

  it("保存时保留上一版 .bak，主文件始终是完整 JSON", () => {
    const config = new Config();
    config.init(configPath, { count: 1 });
    config.set("count", 2);

    expect(JSON.parse(fs.readFileSync(configPath, "utf-8"))).toEqual({ count: 2 });
    expect(JSON.parse(fs.readFileSync(`${configPath}.bak`, "utf-8"))).toEqual({ count: 1 });
  });

  it("替换主文件失败时，原文件保持不变且临时文件被清理", () => {
    const config = new Config();
    config.init(configPath, { count: 1 });

    const originalRename = fs.renameSync;
    const spy = vi.spyOn(fs, "renameSync").mockImplementation(((
      from: fs.PathLike,
      to: fs.PathLike,
    ) => {
      if (to === configPath) throw new Error("模拟 ENOSPC");
      return originalRename(from, to);
    }) as typeof fs.renameSync);

    try {
      expect(() => config.set("count", 2)).toThrow("模拟 ENOSPC");
    } finally {
      spy.mockRestore();
    }

    expect(JSON.parse(fs.readFileSync(configPath, "utf-8"))).toEqual({ count: 1 });
    expect(fs.readdirSync(tempDir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("主文件损坏、.bak 有效时会从 .bak 恢复，并保留 .corrupt 备份", () => {
    const config = new Config();
    config.init(configPath, { count: 1 });
    config.set("count", 2); // .bak = { count: 1 }

    fs.writeFileSync(configPath, "{broken-json");
    const recovered = new Config();
    recovered.init(configPath, { default: true });

    expect(recovered.read()).toEqual({ count: 1, default: true });
    expect(JSON.parse(fs.readFileSync(configPath, "utf-8"))).toEqual({
      count: 1,
      default: true,
    });

    const corruptFiles = fs.readdirSync(tempDir).filter((name) => name.includes(".corrupt-"));
    expect(corruptFiles).toHaveLength(1);
    expect(fs.readFileSync(path.join(tempDir, corruptFiles[0]), "utf-8")).toBe("{broken-json");
  });

  it("主文件与 .bak 都损坏时使用默认配置，并保留损坏文件", () => {
    fs.writeFileSync(configPath, "not-json");
    fs.writeFileSync(`${configPath}.bak`, "also-not-json");

    const config = new Config();
    config.init(configPath, { recovered: true });

    expect(config.read()).toEqual({ recovered: true });
    expect(JSON.parse(fs.readFileSync(configPath, "utf-8"))).toEqual({ recovered: true });
    expect(fs.readdirSync(tempDir).filter((name) => name.includes(".corrupt-"))).toHaveLength(1);
  });

  it("空文件视为损坏，不会让应用启动失败", () => {
    fs.writeFileSync(configPath, "");

    const config = new Config();
    config.init(configPath, { ok: true });

    expect(config.read()).toEqual({ ok: true });
  });

  it("首次初始化后即存在可回退的 .bak", () => {
    const config = new Config();
    config.init(configPath, { count: 1 });

    expect(JSON.parse(fs.readFileSync(`${configPath}.bak`, "utf-8"))).toEqual({ count: 1 });
  });

  it("read 回退到 .bak 时不改写主文件，也不留临时文件", () => {
    const config = new Config();
    config.init(configPath, { count: 1 });
    config.set("count", 2); // .bak = { count: 1 }

    fs.writeFileSync(configPath, "{broken-json");

    expect(config.read()).toEqual({ count: 1 });
    // 读路径不允许有写副作用：主文件保持损坏状态，修复只发生在 init
    expect(fs.readFileSync(configPath, "utf-8")).toBe("{broken-json");
    expect(fs.readdirSync(tempDir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("init 修复主文件失败时不留临时文件", () => {
    const config = new Config();
    config.init(configPath, { count: 1 });
    config.set("count", 2); // .bak = { count: 1 }

    fs.writeFileSync(configPath, "{broken-json");

    const originalRename = fs.renameSync;
    const spy = vi.spyOn(fs, "renameSync").mockImplementation(((
      from: fs.PathLike,
      to: fs.PathLike,
    ) => {
      if (to === configPath) throw new Error("模拟 EPERM");
      return originalRename(from, to);
    }) as typeof fs.renameSync);

    try {
      const recovered = new Config();
      recovered.init(configPath, { default: true });
      expect(recovered.read()).toEqual({ count: 1 });
    } finally {
      spy.mockRestore();
    }

    expect(fs.readdirSync(tempDir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("保存失败时 .bak 保持上一版，不被压成与主文件同版", () => {
    const config = new Config();
    config.init(configPath, { count: 1 });
    config.set("count", 2); // .bak = { count: 1 }

    const originalRename = fs.renameSync;
    const spy = vi.spyOn(fs, "renameSync").mockImplementation(((
      from: fs.PathLike,
      to: fs.PathLike,
    ) => {
      if (to === configPath) throw new Error("模拟 ENOSPC");
      return originalRename(from, to);
    }) as typeof fs.renameSync);

    try {
      expect(() => config.set("count", 3)).toThrow("模拟 ENOSPC");
    } finally {
      spy.mockRestore();
    }

    expect(JSON.parse(fs.readFileSync(configPath, "utf-8"))).toEqual({ count: 2 });
    expect(JSON.parse(fs.readFileSync(`${configPath}.bak`, "utf-8"))).toEqual({ count: 1 });
  });

  it("同一轮损坏只保留一份 .corrupt 副本", () => {
    fs.writeFileSync(configPath, "not-json");
    fs.writeFileSync(`${configPath}.bak`, "also-not-json");

    const originalRename = fs.renameSync;
    const spy = vi.spyOn(fs, "renameSync").mockImplementation(((
      from: fs.PathLike,
      to: fs.PathLike,
    ) => {
      if (to === configPath) throw new Error("模拟 ENOSPC");
      return originalRename(from, to);
    }) as typeof fs.renameSync);

    try {
      const config = new Config();
      config.init(configPath, { first: true });
      // 保存仍然失败，preservedCorruptPath 未被清空，第二次不应再生成副本
      config.init(configPath, { second: true });
    } finally {
      spy.mockRestore();
    }

    expect(fs.readdirSync(tempDir).filter((name) => name.includes(".corrupt-"))).toHaveLength(1);
  });

  it("主文件与 .bak 都损坏时，用重建后的配置补齐 .bak", () => {
    fs.writeFileSync(configPath, "not-json");
    fs.writeFileSync(`${configPath}.bak`, "also-not-json");

    const config = new Config();
    config.init(configPath, { recovered: true });

    expect(JSON.parse(fs.readFileSync(`${configPath}.bak`, "utf-8"))).toEqual({ recovered: true });
  });

  it("回退到 .bak 的告警只打一次，不会随 get 次数刷屏", () => {
    const config = new Config();
    config.init(configPath, { count: 1 });
    config.set("count", 2);

    fs.writeFileSync(configPath, "{broken-json");
    vi.mocked(log.warn).mockClear();

    config.get("count");
    config.get("count");
    config.get("count");

    const fallbackWarnings = vi
      .mocked(log.warn)
      .mock.calls.filter((call) => call[0] === "主配置文件无法解析，本次改用 .bak 内容");
    expect(fallbackWarnings).toHaveLength(1);
  });

  it("配置被截断时尽力恢复可解析的部分，而不是整份落回默认值", () => {
    // 复刻 2026-10-16 事故：写入被中断，尾部缺失，且当时没有 .bak 可回退
    fs.writeFileSync(
      configPath,
      '{"host":"0.0.0.0","port":18010,"recorder":{"savePath":"D:/records"},"webhook":{"list":',
    );

    const config = new Config();
    config.init(configPath, { port: 1, restored: false });

    expect(config.read()).toEqual({
      host: "0.0.0.0",
      port: 18010,
      recorder: { savePath: "D:/records" },
      restored: false,
    });
  });

  it("截断点落在完整值之后时能补回括号，数组也能一起恢复", () => {
    fs.writeFileSync(configPath, '{"list":[1,2,3');

    const config = new Config();
    config.init(configPath, {});

    expect(config.read()).toEqual({ list: [1, 2, 3] });
  });

  it("抢救成功后仍保留 .corrupt 原文，并留一条告警", () => {
    const truncated = '{"host":"0.0.0.0","port":18010,"extra":';
    fs.writeFileSync(configPath, truncated);
    vi.mocked(log.warn).mockClear();

    const config = new Config();
    config.init(configPath, { default: true });

    const corruptFiles = fs.readdirSync(tempDir).filter((name) => name.includes(".corrupt-"));
    expect(corruptFiles).toHaveLength(1);
    expect(fs.readFileSync(path.join(tempDir, corruptFiles[0]), "utf-8")).toBe(truncated);

    const salvageWarnings = vi
      .mocked(log.warn)
      .mock.calls.filter(
        (call) => call[0] === "配置文件损坏，已尽力恢复可解析部分，请检查设置是否完整",
      );
    expect(salvageWarnings).toHaveLength(1);
  });

  it("有可用的 .bak 时优先用 .bak，不去抢救半截的主文件", () => {
    const config = new Config();
    config.init(configPath, { count: 1 });
    config.set("count", 2); // .bak = { count: 1 }

    fs.writeFileSync(configPath, '{"count":99,"broken":');

    const recovered = new Config();
    recovered.init(configPath, {});

    expect(recovered.read()).toEqual({ count: 1 });
  });

  it.each([
    ["null", "null"],
    ["数组", "[]"],
    ["数字", "123"],
    ["字符串", '"abc"'],
  ])("主文件是 %s 时按损坏处理，不会让配置退化成非对象", (_label, content) => {
    fs.writeFileSync(configPath, content);

    const config = new Config();
    config.init(configPath, { ok: true });

    expect(config.read()).toEqual({ ok: true });
    expect(fs.readdirSync(tempDir).filter((name) => name.includes(".corrupt-"))).toHaveLength(1);
  });

  it("空对象是合法状态（clear 的产物），不会被当成损坏", () => {
    fs.writeFileSync(configPath, "{}");

    const config = new Config();
    config.init(configPath, {});

    expect(config.read()).toEqual({});
    expect(fs.readdirSync(tempDir).filter((name) => name.includes(".corrupt-"))).toHaveLength(0);
  });

  it("带 UTF-8 BOM 的配置按正常文件读取，不判为损坏", () => {
    // Windows 记事本另存为 UTF-8 会给 .json 加 BOM，JSON.parse 直接抛错
    fs.writeFileSync(configPath, `\uFEFF${JSON.stringify({ count: 1 })}`);

    const config = new Config();
    config.init(configPath, { default: true });

    expect(config.read()).toEqual({ count: 1, default: true });
    expect(fs.readdirSync(tempDir).filter((name) => name.includes(".corrupt-"))).toHaveLength(0);
  });

  it("保存失败时日志带上 error.code，便于区分磁盘满与权限问题", () => {
    const config = new Config();
    config.init(configPath, { count: 1 });
    vi.mocked(log.error).mockClear();

    const originalRename = fs.renameSync;
    const spy = vi.spyOn(fs, "renameSync").mockImplementation(((
      from: fs.PathLike,
      to: fs.PathLike,
    ) => {
      if (to === configPath) {
        throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
      }
      return originalRename(from, to);
    }) as typeof fs.renameSync);

    try {
      expect(() => config.set("count", 2)).toThrow("no space left on device");
    } finally {
      spy.mockRestore();
    }

    expect(log.error).toHaveBeenCalledWith(
      "保存配置文件失败",
      expect.objectContaining({ code: "ENOSPC" }),
    );
  });
});

describe("AppConfig", () => {
  let tempDir: string;
  let configPath: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "app-config-test-"));
    configPath = path.join(tempDir, "app-config.json");
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("会合并默认配置并保留传入覆盖值", () => {
    const config = new AppConfig();

    config.init(configPath, {
      host: "0.0.0.0",
      tool: {
        download: {
          savePath: "D:/records",
        },
      },
    });

    expect(config.get("host")).toBe("0.0.0.0");
    expect(config.get("port")).toBe(18010);
    expect(config.get("recorder.saveDanmaStats2DB")).toBe(false);
    expect(config.getDeep("tool.download.savePath")).toBe("D:/records");
    expect(config.getDeep("tool.download.override")).toBe(false);

    const persisted = JSON.parse(fs.readFileSync(configPath, "utf-8"));
    expect(persisted.host).toBe("0.0.0.0");
    expect(persisted.tool.download.savePath).toBe("D:/records");
    expect(persisted.port).toBe(18010);
  });

  it.each([undefined, true, false])("已有配置的弹幕统计入库选项为 %s 时会正确合并", (enabled) => {
    fs.writeFileSync(configPath, JSON.stringify({ recorder: { saveDanmaStats2DB: enabled } }));

    const config = new AppConfig(configPath);

    expect(config.get("recorder.saveDanmaStats2DB")).toBe(enabled ?? false);
  });

  it("支持通过点路径更新和读取嵌套配置", () => {
    const config = new AppConfig();

    config.init(configPath, {
      tool: {
        download: {
          savePath: "D:/records",
        },
      },
    });

    config.set("tool.download.override", true);

    expect(config.get("tool.download.override")).toBe(true);
    expect(config.get("tool.download.savePath")).toBe("D:/records");

    const persisted = JSON.parse(fs.readFileSync(configPath, "utf-8"));
    expect(persisted.tool.download.override).toBe(true);
  });

  it("withCache 为 true 时不读取文件，支持顶层字段和点路径", () => {
    const config = new AppConfig();
    config.init(configPath, { host: "cached-host" });
    const read = vi.spyOn(config, "read");

    const persisted = JSON.parse(fs.readFileSync(configPath, "utf-8"));
    persisted.host = "disk-host";
    persisted.tool.download.override = true;
    fs.writeFileSync(configPath, JSON.stringify(persisted));

    expect(config.get("host", true)).toBe("cached-host");
    expect(config.get("tool.download.override", true)).toBe(false);
    expect(config.get("tool.download.missing", true)).toBeUndefined();
    expect(read).not.toHaveBeenCalled();

    expect(config.get("tool.download.override", false)).toBe(true);
    expect(read).toHaveBeenCalledTimes(1);
    expect(config.get("host", true)).toBe("disk-host");
    expect(read).toHaveBeenCalledTimes(1);
  });

  it.each(["get", "getAll", "read"] as const)("%s 会读取外部修改并刷新缓存", (method) => {
    const config = new AppConfig();
    config.init(configPath, { host: "cached-host" });
    const persisted = JSON.parse(fs.readFileSync(configPath, "utf-8"));
    persisted.host = "disk-host";
    fs.writeFileSync(configPath, JSON.stringify(persisted));

    if (method === "get") {
      expect(config.get("host")).toBe("disk-host");
    } else {
      expect(config[method]().host).toBe("disk-host");
    }

    expect(config.get("host", true)).toBe("disk-host");
  });

  it("写入配置后缓存立即更新，update 监听器也能读到新值", () => {
    const config = new AppConfig();
    config.init(configPath, { host: "initial-host" });
    const updatedHosts: string[] = [];
    config.on("update", () => updatedHosts.push(config.get("host", true)));

    config.set("host", "updated-host");
    expect(config.get("host", true)).toBe("updated-host");

    config.set("tool.download.override", true);
    expect(config.get("tool.download.override", true)).toBe(true);

    config.setAll({ ...config.data, host: "replaced-host" });
    expect(config.get("host", true)).toBe("replaced-host");
    expect(updatedHosts).toEqual(["updated-host", "updated-host", "replaced-host"]);

    config.clear();
    expect(config.get("host", true)).toBeUndefined();
    expect(JSON.parse(fs.readFileSync(configPath, "utf-8"))).toEqual({});
  });
});
