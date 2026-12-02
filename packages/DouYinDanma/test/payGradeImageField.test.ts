import { describe, expect, it } from "vitest";
import { douyin } from "../src/proto";
// 导入即执行 index.ts 顶层的 Long 注入（util.Long = Long; configure()）
import "../src/index";

/** protobuf varint 编码 */
function varint(n: bigint): number[] {
  const out: number[] = [];
  let v = n;
  while (v > 127n) {
    out.push(Number(v & 127n) | 128);
    v >>= 7n;
  }
  out.push(Number(v));
  return out;
}

/** tag = (fieldNo << 3) | wireType */
function lenDelim(fieldNo: number, body: number[]): number[] {
  return [...varint(BigInt((fieldNo << 3) | 2)), ...varint(BigInt(body.length)), ...body];
}

/**
 * 来自真实 RoomRankMessage wire 样本的 PayGrade.new_im_icon_with_level(19)。
 * Image 内含两个 urlListList(1)、uri(2)、height(3)、width(4)、imageType(6)。
 * 样本文件：.workbuddy/tmp/rank-wire-raw.jsonl（12 条消息、36 个用户均携带 19:2）。
 */
const REAL_IMAGE_BASE64 =
  "CltodHRwczovL3AxMS13ZWJjYXN0LmRvdXlpbnBpYy5jb20vaW1nL3dlYmNhc3QvbmV3X3VzZXJfZ3JhZGVfbGV2ZWxfdjFfNTQucG5nfnRwbHYtb2JqLmltYWdlClpodHRwczovL3AzLXdlYmNhc3QuZG91eWlucGljLmNvbS9pbWcvd2ViY2FzdC9uZXdfdXNlcl9ncmFkZV9sZXZlbF92MV81NC5wbmd+dHBsdi1vYmouaW1hZ2USJndlYmNhc3QvbmV3X3VzZXJfZ3JhZGVfbGV2ZWxfdjFfNTQucG5nGBAgIDAB";
const REAL_IMAGE_URI = "webcast/new_user_grade_level_v1_54.png";
const REAL_IMAGE_URLS = [
  "https://p11-webcast.douyinpic.com/img/webcast/new_user_grade_level_v1_54.png~tplv-obj.image",
  "https://p3-webcast.douyinpic.com/img/webcast/new_user_grade_level_v1_54.png~tplv-obj.image",
];

function realImage(): number[] {
  return [...Buffer.from(REAL_IMAGE_BASE64, "base64")];
}

describe("Image 图片地址字段", () => {
  it("urlListList(1) 保留真实样本中的完整 CDN URL", () => {
    const bytes = Uint8Array.from(realImage());
    const json = douyin.Image.decode(bytes).toJSON() as { urlListList?: string[] };

    expect(json.urlListList).toEqual(REAL_IMAGE_URLS);
  });
});

describe("PayGrade 消费等级图片字段", () => {
  it("正例：字段 19 解码到 newImIconWithLevel，并保留真实 uri 与尺寸", () => {
    const bytes = Uint8Array.from(lenDelim(19, realImage()));
    const json = douyin.PayGrade.decode(bytes).toJSON() as {
      newImIconWithLevel?: {
        urlListList?: string[];
        uri?: string;
        height?: string;
        width?: string;
        imageType?: number;
      };
    };

    expect(json.newImIconWithLevel).toMatchObject({
      urlListList: REAL_IMAGE_URLS,
      uri: REAL_IMAGE_URI,
      height: "16",
      width: "32",
      imageType: 1,
    });
  });

  it("User.PayGrade(23) 嵌套路径也能读到图片", () => {
    const payGrade = lenDelim(19, realImage());
    const bytes = Uint8Array.from(lenDelim(23, payGrade));
    const json = douyin.User.decode(bytes).toJSON() as {
      PayGrade?: { newImIconWithLevel?: { uri?: string } };
    };

    expect(json.PayGrade?.newImIconWithLevel?.uri).toBe(REAL_IMAGE_URI);
  });

  it("负例：字段 18 不会被误解析成 newImIconWithLevel", () => {
    const bytes = Uint8Array.from(lenDelim(18, realImage()));
    const json = douyin.PayGrade.decode(bytes).toJSON() as {
      newImIconWithLevel?: unknown;
    };

    expect(json.newImIconWithLevel).toBeUndefined();
  });
});
