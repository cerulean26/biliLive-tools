# 抖音礼物图标与头像

录制抖音直播时，礼物消息里的**礼物图标**与**送礼者头像**会随弹幕 XML 一并保存，可在浏览器预览里直接看到图片。

::: tip 适用范围
仅抖音支持。图标/头像只在有数据时才写入，其他平台不会留下空属性。
:::

## 开关

两项可分别关闭：**设置 → 录制配置 → 抖音 → 弹幕**；「添加直播间」弹窗里也有同样两项，可勾「全局」跟随设置。

| 开关                             | 关闭后                                          |
| -------------------------------- | ----------------------------------------------- |
| 礼物图片（`saveGiftIcon`）       | XML 不写 `<gift @icon>`，预览「图标」列整列消失 |
| 送礼用户头像（`saveGiftAvatar`） | 礼物行不带 `a` 属性，预览「头像」列整列消失     |

两者默认开启，但**依赖「弹幕录制」与「保存礼物」** —— 任一项没开时置灰。关闭后该列**连表头一起不渲染**（判据是 `/i/gift[@icon]` 与 `/i/gift[@a]`，两处 `<th>`/`<td>` 用同一条件，列数始终对齐）。实测 238 条礼物的产物：两项都关闭 46,193 B，开启 52,599 B，省 **12.2%**。

## 数据写在哪儿

与弹幕同目录、同一个文件：`<视频文件名>.xml`。图片地址只存**相对路径**（如 `webcast/5ddf….png`），不存完整 URL —— CDN 域名与模板参数会轮换，存相对路径才不会随域名变更而失效。拼接规则见[「如何拼出完整 URL」](#如何拼出完整-url)。

### `<gift @icon>`：礼物图标首见内联

图标不单独建表，直接写在**该 `(giftId, 礼物名)` 首条带图标的礼物**上：

```xml
<!-- 同名不同 ID：两张图各不相同，必须分开 -->
<gift ts="0.5" giftname="点亮粉丝团" giftid="6937" icon="webcast/5ddf….png"
      giftcount="1" price="1000" user="甲" uid="334723570733996"/>
<gift ts="1.5" giftname="点亮粉丝团" giftid="6938" icon="webcast/d4006cb1….png"
      giftcount="1" price="1000" user="甲" uid="334723570733996"/>
<!-- 同 ID 不同名：也各自内联 -->
<gift ts="2.5" giftname="粉丝团灯牌" giftid="685" icon="webcast/3d2367ee….png"
      giftcount="1" price="100" user="甲" uid="334723570733996"/>
<!-- 同一键后续礼物不再重复 icon，靠 XSL key() 反查 -->
<gift ts="9.2" giftname="点亮粉丝团" giftid="6937"
      giftcount="1" price="1000" user="甲" uid="334723570733996"/>
```

**键是 `(giftid, giftname)`，两个都不能少**：实测「点亮粉丝团」对应 `6937` / `6938` / `6939` 三张各不相同的图标，`685` 对应粉丝团灯牌 / 点点星光 / 闪烁星河三个名字。只用任一个都会取到首见图、显示错。`giftId` 是纯数字，不含分隔符 `|`，拼接无歧义。

XSL 侧用「带图标的礼物」建同键索引：

```xml
<z:key name="giftIconByGift" match="gift[@icon]" use="concat(@giftid,'|',@giftname)"/>
```

::: warning key 的定义与查询必须同步改
任一侧退回单键，`key()` 就返回空集，**图标会全部消失且不报错**。护栏见 `packages/liveManager/test/xml_stream_controller_gift_icons.test.ts` 的「key 定义与查询都用复合键」用例。
:::

**特例：消息根本没下发 `giftId`** → 不写 `giftid` 属性（省字节），XPath 中不存在的属性按空串参与 `concat`，键变成 `|礼物名`，仍与首见的 `@icon` 对得上。这是**降级不是等价**：这份产物在该礼物名上失去同名区分能力（见已知限制第 6 条），但图标列不会因此消失。

### `<gift>` 上的 `a`：送礼者头像

头像同样**内联在首条礼物上**，没有单独映射表；键是 **`(uid, 昵称)`**，不是 `uid` 单独一个：

```xml
<!-- 该 (uid, 昵称) 第一次送礼：多一个 a -->
<gift ts="0.5" giftname="点亮粉丝团" giftid="6937" giftcount="1" price="1000" user="甲" uid="334723570733996" a="100x100/aweme-avatar/tos-cn-abc"/>
<!-- 同一用户之后送礼：不再重复写 a -->
<gift ts="9.2" giftname="小心心" giftid="463" giftcount="1" price="100" user="甲" uid="334723570733996"/>
```

```xml
<z:key name="giftAvatarByUser" match="gift[@a]" use="concat(@uid,'|',@user)"/>
<z:variable name="av" select="key('giftAvatarByUser',concat(@uid,'|',@user))[1]/@a"/>
```

`[1]` 取文档序首见，结果与批次顺序无关。

::: danger 为什么不能用 `uid` 作键（实测反例）
抖音有**匿名占位 uid `111111`**，多个互不相干的身份共用它：一份 6 分钟产物里 `dou7702128` / `神秘人397543` / `dou1669765` 三个昵称都用它。按 `uid` 去重时只有首个昵称能写 `a`，后两个头像被**静默丢弃**；渲染时它们反查到首条那个人的头像 ⇒ 不同的人显示同一张图。注意多数「神秘人」其实有独立 uid，反例只为说明 **uid 不保证唯一**，故键必须并入昵称。
:::

::: warning 写入侧去重键、XSL key 定义与查询三处必须同步
`avatarKey(uid, name)`、`<z:key use=…>`、`key(...)` 查询参数任一处退回单键，头像都会**静默全部消失或串号**。护栏见上述测试文件的「匿名占位 uid 下的不同昵称各写一次头像」用例。
:::

<details>
<summary>为什么是「首见内联」而不是独立表或逐条写</summary>

早期用 `<ui i="" p=""></ui>` 表，实测是**负收益**：表项要把 19 位 uid 与标签骨架再写一遍（约 39 B/行），而 uid 在这条礼物上本来就有。真实产物（2175 条礼物 / 1791 个用户）改为内联后省 **49.5 KB（-3.6%）**。旧版独立声明表的称重：A 场 1017 条逐条写 +141.5 KB（+97%）、独立表 +46.7 KB（+32%）；B 场 71 条逐条写 +9.7 KB（+61%）、独立表 +3.6 KB（+22%）。若某天要重建表，先量「礼物条数 / 头像用户数」，低于 **1.235** 建表就是亏的。

属性写在**该礼物/用户第一次出现的那批消息里**（就地），而不是像 `<pk_users>` 那样集中到文件末尾：体积相同，但录制异常中断时已写入的部分不会丢，流式解析也不需要读完整文件。分段录制时每个分段各内联一次；合并分段只保留文档顺序首见。

</details>

::: tip 旧文件兼容
旧版 `<gi>` 产物仍按自己的内嵌样式表正常预览。合并旧、新分段时优先采用新样式表，并把旧图标声明折叠为首见 `<gift @icon>`；全旧格式合并仍保留旧结构。
:::

## 网页预览

用 Chrome / Edge / Firefox 直接打开 XML（文件内嵌 XSL 样式）。礼物表列为：

头像 / 用户名 / 用户ID / 图标 / 礼物名 / 礼物数量 / 出现时间 / 等级 / 粉丝团

其中「等级」「粉丝团」分别读 `@level` / `@club_level` 属性，**缺失时留空**，整场都没有该属性时整列隐藏（见 [用户徽章与等级](/features/douyin/badges)）。

查不到图片时该单元格为空，**不会拼出无效地址**；地址拼对了但图片本身取不到（CDN 换图、403/404、断网）时，`<img>` 上的 `onerror` 会移除自己 —— 留空但不留破图，`<td>` 仍在，列宽与对齐不受影响。图片统一带 `loading="lazy" decoding="async" onerror="this.remove()"`（源码 `GIFT_IMG_ATTRS` 常量，5 个图片分支共用）。一份 19 分钟产物（2175 条礼物）有 4350 个 `<img>`、1802 个唯一 URL；headless Chrome 实测 2000 个唯一 URL 不加 lazy 全部请求，加 lazy 只请求 **67** 个（-96.7%），滚动到哪补到哪。

### 如何拼出完整 URL

抖音图片有三类前缀，规则不同：

| 相对路径前缀                | 头像（`<gift a>`）                                           | 图标（`<gift icon>`）                                    |
| --------------------------- | ------------------------------------------------------------ | -------------------------------------------------------- |
| `webcast/`                  | `https://p11.douyinpic.com/aweme/100x100/<u>`（自带 `.png`） | `https://p3-webcast.douyinpic.com/img/<u>~tplv-obj.webp` |
| `aweme-avatar/`（缺尺寸段） | `https://p11.douyinpic.com/aweme/100x100/<u>.jpeg`           | 不出现                                                   |
| 其他（含 `100x100/…`）      | `https://p11.douyinpic.com/aweme/<u>.jpeg`                   | `https://p11.douyinpic.com/aweme/<u>.jpeg`               |

礼物图标实测全是 `webcast/` 开头。头像多数是 `100x100/aweme-avatar/…`（走 p11），偶尔 `webcast/`；**匿名头像还会缺尺寸段**，直接下发 `aweme-avatar/mosaic-legacy_…`，按「其他」拼成 `…/aweme/aweme-avatar/…jpeg` 会返回 **400 `{"code":2004}`**，必须补 `100x100/` 段才 200。注意 `webcast/` 的 uri 自带 `.png`，**不要再补 `.jpeg`**；`aweme-avatar/` 的 uri 没有扩展名，必须补 `.jpeg`。

<details>
<summary>为什么头像和图标要走不同 CDN —— 透明通道</summary>

礼物图标源图 **20/20 是 RGBA**（透明像素占 37%–80%）。p11 的 `100x100` 会把其中 **15 个转成 JPEG**（无 alpha），透明区被填成纯黑方块；p3 的 `~tplv-obj.webp` 实测 **20/20 保留 alpha**。头像源图无 `tRNS`，用 p11 只要 3,483 B，换 webp 反而 12,666 B。

| 20 个礼物图标合计      | 字节          | 透明                     |
| ---------------------- | ------------- | ------------------------ |
| 原图 `~tplv-obj.image` | 1,008,999 B   | 20/20（但 168–280 px）   |
| p11 `aweme/100x100/`   | **116,254 B** | **仅 5/20**（15 个黑底） |
| p3 `~tplv-obj.webp`    | 174,252 B     | **20/20** ✅             |

组合方案（头像 p11 + 图标 webp）真实产物 322 img / 127 唯一 URL：**原图 1,347,289 B → 512,542 B（-62%）**。⚠️ `~tplv-obj.<ext>` 只决定**输出格式**，**不缩放**：`.png` 与 `.image` 字节完全相同，`.webp` / `.jpeg` 也只换编码。真正能缩图的只有路径里的尺寸段（`100x100` / `200x200`；`48x48` 会 400）。

</details>

XSL 写法（已实测）：

**头像**（`$av`，三分支）：

```xml
<z:variable name="av" select="key('giftAvatarByUser',concat(@uid,'|',@user))[1]/@a"/>
<z:if test="string($av)">
  <z:choose>
    <z:when test="starts-with($av,'webcast/')">
      <img height="24" loading="lazy" decoding="async" onerror="this.remove()" src="https://p11.douyinpic.com/aweme/100x100/{$av}"/>
    </z:when>
    <!-- 必须在 otherwise 之前：缺尺寸段时按 otherwise 拼是 400 -->
    <z:when test="starts-with($av,'aweme-avatar/')">
      <img height="24" loading="lazy" decoding="async" onerror="this.remove()" src="https://p11.douyinpic.com/aweme/100x100/{$av}.jpeg"/>
    </z:when>
    <z:otherwise>
      <img height="24" loading="lazy" decoding="async" onerror="this.remove()" src="https://p11.douyinpic.com/aweme/{$av}.jpeg"/>
    </z:otherwise>
  </z:choose>
</z:if>
```

**图标**（`$gu`，两分支 —— 走 webp 而不是 p11，为了保住透明）：

```xml
<z:variable name="gu" select="key('giftIconByGift',concat(@giftid,'|',@giftname))/@icon"/>
<z:if test="string($gu)">
  <z:choose>
    <z:when test="starts-with($gu,'webcast/')">
      <img height="24" loading="lazy" decoding="async" onerror="this.remove()" src="https://p3-webcast.douyinpic.com/img/{$gu}~tplv-obj.webp"/>
    </z:when>
    <z:otherwise>
      <img height="24" loading="lazy" decoding="async" onerror="this.remove()" src="https://p11.douyinpic.com/aweme/{$gu}.jpeg"/>
    </z:otherwise>
  </z:choose>
</z:if>
```

::: warning `test="string($gu)"` 不能写成 `test="$gu"`
首见礼物可能带空属性（`icon=""`）。`<z:if test="$gu">` 对**空的节点集**为 false，但对**值为空的字符串**为 true，会走进 `otherwise` 拼出 `…/aweme/.jpeg` 这样的无效地址。用 `string($gu)` 取字符串值后再判断才正确。
:::

## 已知限制

1. **同名同 ID 换图**：同一个 `(giftId, 礼物名)` 中途换了图标时仍取首见那张 —— 键相同就只能存一张图，双键解决不了。实测未出现。
2. **图标可能跨场变化**：同一 `giftId` 的图标 uri 在两次录制之间可能不同（实测「私人飞机」换过图）。图标随文件自带，单文件内不受影响；外部程序按 `giftId` 做**跨文件**缓存会显示旧图。
3. **匿名身份**：占位 uid `111111` 被多个昵称共用，且各自下发的头像 uri 形态不统一。键已用 `(uid, 昵称)` 区分、三类前缀都已兜底，但仍是「首见即定」—— 同一昵称中途换头像不会更新。
4. **头像只有送礼者才有**：头像数据只在礼物消息里下发，没送过礼物的用户不会有 `a` 属性。
5. **同一 `giftId` 的多个名字只有首见那个有图**：实测 `685` 同时下发 粉丝团灯牌 / 点点星光 / 闪烁星河，但产物与原始转储里只记录到 粉丝团灯牌 的 `image.uri`；另外两个名字显示为空，**三者图标是否真的相同尚未证实**。取证方式：设 `BILILIVE_TOOLS_GIFT_RAW_LOG=1` 录一场，抓 `gift.image.uri` 再比对。
6. **`giftId` 缺失时无法区分同名礼物**：键退化成 `|礼物名`，同名不同 id 的礼物会共用首见图。实测 4 份产物（34/161/187/238 条礼物）**0 命中** —— 抖音正常都带该字段，此路只在字段缺失时兜底。
7. **`onerror` 只覆盖「取不到」**：HTTP 200 但内容是 CDN 默认占位图不会触发 `onerror`，仍会显示。另外样式表内嵌在 XML 里，**只有新录制的文件带 `onerror`**，旧产物要修只能重新生成样式表。

## 调试

排查礼物图标或头像字段时可开礼物原始报文转储：**默认关闭**，产物 `<视频名>_gift_raw.jsonl`，每行带 `gift.image.uri` 等原始字段。开关位置、体量与清理方式见[抖音原始报文转储](/features/douyin/debug)。
