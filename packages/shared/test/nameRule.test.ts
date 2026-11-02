import { describe, expect, it } from "vitest";

import {
  NAME_RULE_HIDDEN_VARS,
  NAME_RULE_UI_VARS,
  describeUnknownNameRuleVars,
  findUnknownNameRuleVars,
  suggestNameRuleVar,
} from "../src/nameRule";
import { APP_DEFAULT_CONFIG } from "../src/enum";

describe("findUnknownNameRuleVars", () => {
  it("合法变量不报错", () => {
    const rule = "{platform}/{owner}/{year}-{month}-{date} {hour}-{min}-{sec}_{ms}";

    expect(findUnknownNameRuleVars(rule)).toEqual([]);
  });

  it("设置页未露出但仍可用的变量不报错", () => {
    expect(findUnknownNameRuleVars(NAME_RULE_HIDDEN_VARS.map((v) => `{${v}}`).join("/"))).toEqual(
      [],
    );
  });

  it("拼错的占位符能被找出来", () => {
    expect(findUnknownNameRuleVars("{platform}/{owner}/{titel}")).toEqual(["titel"]);
  });

  it("同一处错误出现多次只报一次", () => {
    expect(findUnknownNameRuleVars("{titel}/{titel}-{titel}")).toEqual(["titel"]);
  });

  it("多个不同的错误按出现顺序返回", () => {
    expect(findUnknownNameRuleVars("{platfrom}/{owner}/{titel}")).toEqual(["platfrom", "titel"]);
  });

  it("{{title}} 是字面量转义，不算变量", () => {
    expect(findUnknownNameRuleVars("{{title}}/{owner}")).toEqual([]);
  });

  it("{{titel}} 是字面量转义，也不该被当成拼错的变量", () => {
    // 这条能把「漏掉 lookbehind/lookahead」的实现打红：那种实现会把 {{titel}} 里的
    // {titel} 当成未知名报出来。
    expect(findUnknownNameRuleVars("{{titel}}")).toEqual([]);
  });

  it("ejs 输出语法里的纯标识符同样校验", () => {
    expect(findUnknownNameRuleVars("<%= owner %>/<%= titel %>")).toEqual(["titel"]);
  });

  it("ejs 表达式（带调用/运算）不当作变量", () => {
    expect(findUnknownNameRuleVars("<%= replaceFourByteUnicode(owner) %>-<%= year %>")).toEqual([]);
  });

  it("空规则不报错", () => {
    expect(findUnknownNameRuleVars("")).toEqual([]);
  });

  it("可传入自定义白名单", () => {
    expect(findUnknownNameRuleVars("{title}", ["platform"])).toEqual(["title"]);
  });

  it("默认命名规则里的变量全部合法（白名单漏项会让新用户一打开设置页就报错）", () => {
    expect(findUnknownNameRuleVars(APP_DEFAULT_CONFIG.recorder.nameRule)).toEqual([]);
  });

  it("白名单覆盖设置页与隐藏变量两组的并集", () => {
    expect([...NAME_RULE_UI_VARS, ...NAME_RULE_HIDDEN_VARS]).toEqual(
      expect.arrayContaining(["title", "remarks", "replaceFourByteUnicode"]),
    );
  });
});

describe("suggestNameRuleVar", () => {
  it("少写一个字母时给出建议", () => {
    expect(suggestNameRuleVar("titel")).toBe("title");
  });

  it("少写 s 的 remarks 也能命中", () => {
    expect(suggestNameRuleVar("remark")).toBe("remarks");
  });

  it("字母顺序颠倒时给出建议", () => {
    expect(suggestNameRuleVar("platfrom")).toBe("platform");
  });

  it("差距过大时不猜", () => {
    expect(suggestNameRuleVar("foo")).toBeNull();
  });
});

describe("describeUnknownNameRuleVars", () => {
  it("提示里带出建议写法与插入指引", () => {
    const tip = describeUnknownNameRuleVars("{platform}/{titel}");

    expect(tip).toContain("titel");
    expect(tip).toContain("是不是想写 title？");
    expect(tip).toContain("点击即可插入");
  });

  it("没有未知变量时返回空串", () => {
    expect(describeUnknownNameRuleVars("{platform}/{owner}")).toBe("");
  });

  it("毫无头绪的错误只报名字、不硬凑建议", () => {
    const tip = describeUnknownNameRuleVars("{zzz}");

    expect(tip).toContain("zzz");
    expect(tip).not.toContain("是不是想写");
  });
});
