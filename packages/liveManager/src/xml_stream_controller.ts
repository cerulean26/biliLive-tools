/**
 * XML流式写入控制器，用于实时写入弹幕、礼物等信息到XML文件
 * 相比原有的json方案，这个实现每隔10秒就会写入数据，减少内存占用和数据丢失风险
 */
import fs from "node:fs";
import { XMLBuilder } from "fast-xml-parser";
import { pick } from "lodash-es";

import { Message } from "./common.js";
import { buildPkUserMapXml, mergePkUserProfiles, type PkUserProfile } from "./pk_nickname_xml.js";

const METADATA_PLACEHOLDER = "<!--METADATA_PLACEHOLDER-->";
/**
 * 唯一拥有「抖音专属列」的平台 id（`provider.id`）。
 * 徽章/等级/粉丝团/礼物头像/礼物图标五项只来自抖音（`PublicAreaBadgeInfo`、相对 uri 的
 * `sender.avatar`），B站 avatar 是绝对 URL 且无等级，斗鱼/虎牙只有昵称头像。
 * ⇒ 非抖音一律按上游 `renmu123` 的 5 列渲染，多出来的列就是「遗留的抖音字段」。
 * ⚠️ 缺省按抖音处理：漏传最多多几列空值，而不是把抖音已有数据藏起来。
 */
const DOUYIN_PLATFORM = "DouYin";
/** 平台是否启用抖音专属列与属性 */
const isDouyinTemplate = (platform?: string) => platform == null || platform === DOUYIN_PLATFORM;
// 礼物表 5 个 <img> 与贡献榜首列头像共用的属性（贡献榜复用它，保持表内图标等高）。
// onerror 只移除自身：单元格仍在（列不会错位），但不留破图，也不会重复发请求。
// 这是整份模板里**唯一**的内联脚本（弹幕表的 `<script>` 后处理已于 2026-11-05 移除，
// 见下方「时间与用户ID」一段）；若哪天被 CSP 拦掉，表现为图片破图残留，不影响表格结构。
// 必须用反引号：prettier 的 singleQuote:false 会把单引号改写成双引号，属性里的引号就要转义。
const GIFT_IMG_ATTRS = `height="24" loading="lazy" decoding="async" onerror="this.remove()"`;
// 礼物表的「头像」「图标」两列按文档内容条件渲染：判据 `/i/gift[@a]` / `/i/gift[@icon]`；
// 开关关掉时对应属性整场不存在，两列随之消失，而不是留两列空格子。
// ⚠️ 每个 `<th>` 与对应 `<td>` 必须用**同一个**判据，否则表头列数与行不一致、整表错位。
// ⚠️ 判据要提成 `$hasAv` / `$hasGi` 变量：写在 `<z:for-each>` 内会让每行重扫全文（O(n²)，
// 实测 3000 条礼物 11.7 s vs 4.1 s）。文档级路径对完整文档求值，与批次顺序无关。
//
// 图片两套 CDN，判据是**有没有 alpha**；显示区只有 24 px，原图几十到上百 KB 不必带。
// - 头像（不透明）→ p11 `aweme/100x100/`，CDN 转 JPEG（约 3.4 KB vs 原图 38.9 KB）；
// - 图标/徽章/头像框（源图多 RGBA）→ p3 `~tplv-obj.webp`，否则透明区被填成纯黑。
// ⚠️ 已带尺寸段的 uri（`100x100/…`）不能补前缀，走 otherwise 分支；`~tplv-obj.<ext>`
// 只换编码不缩放，真正缩图的是路径里的尺寸段。体积明细见 .workbuddy/reports/2026-12-13-xml-template-comment-evidence.md。
// 贡献榜固定 4 列（变化时间 + 第 1/2/3 名），每行**无条件**输出 3 个 `<td>`、缺名次留空：
// 按 `for-each u` 渲染会让不足 3 人的快照列数少于表头、整表错位。
// 条数上限只按字段 2（`ranks`，当前唯一数据源，恒 3 条，`RANK_TOP_N` 再截一次）；
// 字段 3（`audience_ranks`，带 score）按需求放弃金额后不再读取，与 3 列上限无关。
//
// —— 时间与用户ID（2026-11-05 统一）——
// 含时间的 7 张表只走 `fmtTs`，输出 `HH:MM:SS.mmm`。此前礼物/上船/SC 写 `@ts` 裸值、弹幕靠内联
// `<script>` 换算；弹幕入参 `@p` 首段与 `@ts` 同基准，结果与旧脚本逐字相同。
// ⚠️ `p` 首段可能为 0（早于录制起点时被 clamp），`00:00:00.000` 是数据性质；
// 别改回 `@timestamp` 做减法。用户ID 统一为纯文本 `@uid`：三种旧写法都产不出可用链接
// （抖音无稳定主页、B站空间页要按 `<platform>` 另开分支）。
//
// 样式表正文紧贴一行、**不放 `<!-- -->`**：模板会逐份内嵌进产物，换行与注释都是纯体积
// （XSLT 会剥掉样式表里的纯空白文本节点）。以下是从样式表移出的警告：
// ⚠️ `pkByBattle` 的 `use` 必须 `string()`：空节点集不进索引，缺 `battle_id` 的场次会整场消失。
// ⚠️ 团队列由**整组**决定：th/td 同源，否则首帧有、后续没有时多 2 个 td，整行右移。
// ⚠️ 不渲染胜负/结果摘要：`pkf @reason`、`player @result` 只保真写入，模板不比较其取值。
// ⚠️ 结算行取 `pkf`（可能晚于最后快照，实测 0.6~1.4 s）；无分数整段不输出。
// ⚠️ `pkPlayer` 的昵称/头像按 pkb → pkf → pk_users → uid 兜底：第三级是收尾前先写、闭合后
// 补缺口的全局表，排在就地数据之后 ⇒ 不覆盖录制期档案。
// API 的 `avatar_thumb.uri` 无 `100x100/` 前缀走 `starts-with`，就地 `@a` 带前缀走 `otherwise`，
// 两者拼出的 URL 逐字相同。
// —— 模板片段 ——
// 顺序即输出顺序，`buildXmlHeader` 只做顺序拼接、不做任何重排：重排会改变产物字节，
// 让「全量输出与原常量逐字节相同」这条护栏失效（测试里钉了 sha256）。
// 每个片段都是**紧贴的单行**，理由见上方「样式表正文紧贴一行」一段。
/** XML 声明 + `<i>` + metadata 占位 + `<z:stylesheet>` 开标签（含 id="s"，被 xml-stylesheet 的 href="#s" 引用） */
const XML_HEAD = `<?xml version="1.0" encoding="utf-8"?>\n<?xml-stylesheet type="text/xsl" href="#s"?>\n<i>\n${METADATA_PLACEHOLDER}\n<RecorderXmlStyle><z:stylesheet version="1.0" id="s" xml:id="s" xmlns:z="http://www.w3.org/1999/XSL/Transform"><z:output method="html"/>`;
/** `<details>` 默认展开的阈值，只被在线人数/贡献榜用 */
const XML_VAR_EXPAND = `<z:variable name="expandLimit" select="50"/>`;
/** PK 分组、开赛/收尾反查与选手档案 key */
const XML_KEY_PK = `<z:key name="pkByBattle" match="pk" use="string(@battle_id)"/><z:key name="pkbByBattle" match="pkb" use="string(@battle_id)"/><z:key name="pkfByBattle" match="pkf" use="string(@battle_id)"/><z:key name="pkUserByUid" match="pk_users/user" use="@uid"/>`;
/** 礼物图标反查 key（saveGiftIcon 关闭时不输出） */
const XML_KEY_GIFT_ICON = `<z:key name="giftIconByGift" match="gift[@icon]" use="concat(@giftid,'|',@giftname)"/>`;
/** 送礼用户头像反查 key（saveGiftAvatar 关闭时不输出） */
const XML_KEY_GIFT_AVATAR = `<z:key name="giftAvatarByUser" match="gift[@a]" use="concat(@uid,'|',@user)"/>`;
/** 贡献榜头像/头像框反查 key：两者都内联在首见 `<rank>/<u>` 上，`@a` 与 `@frame` 各自独立首见 */
const XML_KEY_RANK = `<z:key name="rankAvatarByUser" match="rank/u[@a or @frame]" use="concat(@uid,'|',@nick)"/>`;
/** 弹幕徽章反查 key：徽章地址内联在首见 `<d @badges>` 上，按 (uid,昵称) 反查 */
const XML_KEY_BADGE = `<z:key name="badgeByUser" match="d[@badges] | gift[@badges]" use="concat(@uid,'|',@user)"/>`;
/** 主模板开头 */
const XML_TPL_OPEN = `<z:template match="/">`;
/** 礼物表是否写过头像（文档级判据，提成变量避免 O(n²)） */
const XML_VAR_AV = `<z:variable name="hasAv" select="count(/i/gift[@a]) &gt; 0"/>`;
/** 礼物表是否写过图标（首见礼物内联 `@icon`） */
const XML_VAR_GI = `<z:variable name="hasGi" select="count(/i/gift[@icon]) &gt; 0"/>`;
/** 弹幕表是否写过徽章（首见 `<d>` 内联 `@badges`），弹幕段恒在故无条件输出 */
const XML_VAR_BADGE = `<z:variable name="hasBadges" select="count(/i/d[@badges] | /i/gift[@badges]) &gt; 0"/>`;
/** 是否写过用户等级：`saveBadge` 关闭后整场没有 `@level`，两列随之隐藏 */
const XML_VAR_LEVEL = `<z:variable name="hasLevel" select="count(/i/d[@level] | /i/gift[@level]) &gt; 0"/>`;
/**
 * 是否写过粉丝团等级。
 *
 * 灰态粉丝团（写法 B）也会写 `@club_level`（取自 `FansClub.data.level`）并附 `@club_state`，
 * 所以判据只看 `@club_level` 即可覆盖「公开 + 灰态」；无粉丝团两者都不写，列照常隐藏。
 */
const XML_VAR_CLUB = `<z:variable name="hasClub" select="count(/i/d[@club_level] | /i/gift[@club_level]) &gt; 0"/>`;
/** html 骨架：title / style / 说明文案 + 信息表（房间号、主播名、弹幕） */
const XML_SKELETON = `<html><meta name="viewport" content="width=device-width"/><title>弹幕文件 <z:value-of select="/i/metadata/user_name/text()"/></title><style>body{margin:0}h1,h2,p,table{margin-left:5px}table{border-spacing:0}td,th{border:1px solid grey;padding:1px 5px}th{position:sticky;top:0;background:#4098de}summary{cursor:pointer;font-weight:bold}tr:hover{background:#d9f4ff}div{overflow:auto;max-height:80vh;max-width:100vw;width:fit-content}tr.cur td{background:#fff8e1}</style><h1>弹幕XML文件</h1><p>本文件不支持在 IE 浏览器里预览，请使用 Chrome Firefox Edge 等浏览器。</p><p>文件用法参考文档 <a href="https://rec.danmuji.org/user/danmaku/">https://rec.danmuji.org/user/danmaku/</a></p><table><tr><td>房间号</td><td><z:value-of select="/i/metadata/room_id/text()"/></td></tr><tr><td>主播名</td><td><z:value-of select="/i/metadata/user_name/text()"/></td></tr><tr><td><a href="#d">弹幕</a></td><td>共<z:value-of select="count(/i/d)"/>条记录</td></tr>`;
/** 导航：上船 */
const XML_NAV_GUARD = `<z:if test="/i/guard"><tr><td><a href="#guard">上船</a></td><td>共<z:value-of select="count(/i/guard)"/>条记录</td></tr></z:if>`;
/** 导航：SC */
const XML_NAV_SC = `<z:if test="/i/sc"><tr><td><a href="#sc">SC</a></td><td>共<z:value-of select="count(/i/sc)"/>条记录</td></tr></z:if>`;
/** 导航：礼物 */
const XML_NAV_GIFT = `<z:if test="/i/gift"><tr><td><a href="#gift">礼物</a></td><td>共<z:value-of select="count(/i/gift)"/>条记录</td></tr></z:if>`;
/** 导航：在线人数 */
const XML_NAV_ROOM = `<z:if test="/i/room"><tr><td><a href="#room">在线人数</a></td><td>共<z:value-of select="count(/i/room)"/>次变化</td></tr></z:if>`;
/** 导航：贡献榜 */
const XML_NAV_RANK = `<z:if test="/i/rank"><tr><td><a href="#rank">贡献榜</a></td><td>共<z:value-of select="count(/i/rank)"/>次变化</td></tr></z:if>`;
/** 导航：PK */
const XML_NAV_PK = `<z:if test="/i/pk"><tr><td><a href="#pk">PK</a></td><td>共<z:value-of select="count(/i/pk)"/>条记录</td></tr></z:if>`;
/**
 * 弹幕段（常驻）：导航表 + 弹幕表。抖音版最多 8 列（徽章/等级/粉丝团按属性存在性显示），
 * 非抖音版 5 列，与上游逐列一致。
 * ⚠️ `douyin=false` 时 `$hasBadges`/`$hasLevel`/`$hasClub`/`badgeImages` 从头部移除，
 * 这里必须同步不引用 —— 只引用不声明是 XSLT **编译期硬失败**，整页报错而非静默降级。
 */
const xmlBodyD = (douyin: boolean, showBadge: boolean) => {
  const badgeHead = douyin && showBadge ? `<z:if test="$hasBadges"><th>徽章</th></z:if>` : "";
  const levelClubHead =
    douyin && showBadge
      ? `<z:if test="$hasLevel"><th>等级</th></z:if><z:if test="$hasClub"><th>粉丝团</th></z:if>`
      : "";
  const badgeCell =
    douyin && showBadge
      ? `<z:if test="$hasBadges"><td><z:variable name="bgFirst" select="key('badgeByUser',concat(@uid,'|',@user))[1]"/><z:if test="string($bgFirst/@badges)"><z:call-template name="badgeImages"><z:with-param name="raw" select="$bgFirst/@badges"/><z:with-param name="starGuard" select="$bgFirst/@starGuard"/></z:call-template></z:if></td></z:if>`
      : "";
  const levelClubCell =
    douyin && showBadge
      ? `<z:if test="$hasLevel"><td><z:value-of select="@level"/></td></z:if><z:if test="$hasClub"><td><z:choose><z:when test="@club_state='gray'"><span style="color:#999"><z:value-of select="@club_level"/></span></z:when><z:otherwise><z:value-of select="@club_level"/></z:otherwise></z:choose></td></z:if>`
      : "";
  return `</table><h2 id="d">弹幕</h2><div><table><tr><th>用户名</th>${badgeHead}<th>出现时间</th><th>用户ID</th><th>弹幕</th>${levelClubHead}<th>参数</th></tr><z:for-each select="/i/d"><tr><td><z:value-of select="@user"/></td>${badgeCell}<td><z:call-template name="fmtTs"><z:with-param name="ts" select="substring-before(@p,',')"/></z:call-template></td><td><z:value-of select="@uid"/></td><td><z:value-of select="."/></td>${levelClubCell}<td><z:value-of select="@p"/></td></tr></z:for-each></table></div>`;
};
/** 段落：上船 */
const XML_SEC_GUARD = `<z:if test="/i/guard"><h2 id="guard">舰长购买</h2><div><table><tr><th>用户名</th><th>用户ID</th><th>舰长等级</th><th>购买数量</th><th>出现时间</th></tr><z:for-each select="/i/guard"><tr><td><z:value-of select="@user"/></td><td><z:value-of select="@uid"/></td><td><z:value-of select="@level"/></td><td><z:value-of select="@count"/></td><td><z:call-template name="fmtTs"><z:with-param name="ts" select="@ts"/></z:call-template></td></tr></z:for-each></table></div></z:if>`;
/** 段落：SC */
const XML_SEC_SC = `<z:if test="/i/sc"><h2 id="sc">SuperChat 醒目留言</h2><div><table><tr><th>用户名</th><th>用户ID</th><th>内容</th><th>显示时长</th><th>价格</th><th>出现时间</th></tr><z:for-each select="/i/sc"><tr><td><z:value-of select="@user"/></td><td><z:value-of select="@uid"/></td><td><z:value-of select="."/></td><td><z:value-of select="@time"/></td><td><z:value-of select="@price"/></td><td><z:call-template name="fmtTs"><z:with-param name="ts" select="@ts"/></z:call-template></td></tr></z:for-each></table></div></z:if>`;
/** 段落：礼物 */
const xmlSecGift = (
  showBadge: boolean,
  showGiftIcon: boolean,
  showGiftAvatar: boolean,
) => {
  const avatarHead = showGiftAvatar ? `<z:if test="$hasAv"><th>头像</th></z:if>` : "";
  const badgeHead = showBadge ? `<z:if test="$hasBadges"><th>徽章</th></z:if>` : "";
  const iconHead = showGiftIcon ? `<z:if test="$hasGi"><th>图标</th></z:if>` : "";
  const levelHead = showBadge ? `<z:if test="$hasLevel"><th>等级</th></z:if>` : "";
  const clubHead = showBadge ? `<z:if test="$hasClub"><th>粉丝团</th></z:if>` : "";
  const avatarCell = showGiftAvatar
    ? `<z:if test="$hasAv"><td><z:variable name="av" select="key('giftAvatarByUser',concat(@uid,'|',@user))[1]/@a"/><z:if test="string($av)"><z:choose><z:when test="starts-with($av,'webcast/')"><img ${GIFT_IMG_ATTRS} src="https://p11.douyinpic.com/aweme/100x100/{$av}"/></z:when><z:when test="starts-with($av,'aweme-avatar/')"><img ${GIFT_IMG_ATTRS} src="https://p11.douyinpic.com/aweme/100x100/{$av}.jpeg"/></z:when><z:otherwise><img ${GIFT_IMG_ATTRS} src="https://p11.douyinpic.com/aweme/{$av}.jpeg"/></z:otherwise></z:choose></z:if></td></z:if>`
    : "";
  const badgeCell = showBadge
    ? `<z:if test="$hasBadges"><td><z:variable name="bgFirst" select="key('badgeByUser',concat(@uid,'|',@user))[1]"/><z:if test="string($bgFirst/@badges)"><z:call-template name="badgeImages"><z:with-param name="raw" select="$bgFirst/@badges"/><z:with-param name="starGuard" select="$bgFirst/@starGuard"/></z:call-template></z:if></td></z:if>`
    : "";
  const iconCell = showGiftIcon
    ? `<z:if test="$hasGi"><td><z:variable name="gu" select="key('giftIconByGift',concat(@giftid,'|',@giftname))/@icon"/><z:if test="string($gu)"><z:choose><z:when test="starts-with($gu,'webcast/')"><img ${GIFT_IMG_ATTRS} src="https://p3-webcast.douyinpic.com/img/{$gu}~tplv-obj.webp"/></z:when><z:otherwise><img ${GIFT_IMG_ATTRS} src="https://p11.douyinpic.com/aweme/{$gu}.jpeg"/></z:otherwise></z:choose></z:if></td></z:if>`
    : "";
  const levelCell = showBadge
    ? `<z:if test="$hasLevel"><td><z:value-of select="@level"/></td></z:if>`
    : "";
  const clubCell = showBadge
    ? `<z:if test="$hasClub"><td><z:choose><z:when test="@club_state='gray'"><span style="color:#999"><z:value-of select="@club_level"/></span></z:when><z:otherwise><z:value-of select="@club_level"/></z:otherwise></z:choose></td></z:if>`
    : "";
  return `<z:if test="/i/gift"><h2 id="gift">礼物</h2><div><table><tr>${avatarHead}<th>用户名</th>${badgeHead}<th>用户ID</th>${iconHead}<th>礼物名</th><th>礼物数量</th><th>出现时间</th>${levelHead}${clubHead}</tr><z:for-each select="/i/gift"><tr>${avatarCell}<td><z:value-of select="@user"/></td>${badgeCell}<td><z:value-of select="@uid"/></td>${iconCell}<td><z:value-of select="@giftname"/></td><td><z:value-of select="@giftcount"/></td><td><z:call-template name="fmtTs"><z:with-param name="ts" select="@ts"/></z:call-template></td>${levelCell}${clubCell}</tr></z:for-each></table></div></z:if>`;
};
/**
 * 段落：礼物（非抖音平台）。
 * 逐列对齐上游 `renmu123`：用户名/用户ID/礼物名/礼物数量/出现时间。
 * 头像、图标、徽章、等级、粉丝团依赖抖音字段（相对 uri、`PublicAreaBadgeInfo`），
 * 其他平台不渲染也不写入（见 `generateXmlContent` 的 `douyin` 分支）。
 */
const XML_SEC_GIFT_BASE = `<z:if test="/i/gift"><h2 id="gift">礼物</h2><div><table><tr><th>用户名</th><th>用户ID</th><th>礼物名</th><th>礼物数量</th><th>出现时间</th></tr><z:for-each select="/i/gift"><tr><td><z:value-of select="@user"/></td><td><z:value-of select="@uid"/></td><td><z:value-of select="@giftname"/></td><td><z:value-of select="@giftcount"/></td><td><z:call-template name="fmtTs"><z:with-param name="ts" select="@ts"/></z:call-template></td></tr></z:for-each></table></div></z:if>`;
/** 段落：在线人数 */
const XML_SEC_ROOM = `<z:if test="/i/room"><h2 id="room">在线人数</h2><div><details><z:if test="count(/i/room) &lt;= $expandLimit"><z:attribute name="open">open</z:attribute></z:if><summary>变化明细（<z:value-of select="count(/i/room)"/> 次，只记人数变化）</summary><table><tr><th>变化时间</th><th>在线人数</th></tr><z:for-each select="/i/room"><tr><td><z:call-template name="fmtTs"><z:with-param name="ts" select="@ts"/></z:call-template></td><td><z:value-of select="@online"/></td></tr></z:for-each></table></details></div></z:if>`;
/** 段落：贡献榜 */
const XML_SEC_RANK = `<z:if test="/i/rank"><h2 id="rank">贡献榜</h2><div><details><z:if test="count(/i/rank) &lt;= $expandLimit"><z:attribute name="open">open</z:attribute></z:if><summary>变化明细（<z:value-of select="count(/i/rank)"/> 次，成员、名次、昵称或头像框有变化才写入，末行即当前榜）</summary><table><tr><th>变化时间</th><th>第 1 名</th><th>第 2 名</th><th>第 3 名</th></tr><z:for-each select="/i/rank"><tr><z:if test="position() = last()"><z:attribute name="class">cur</z:attribute></z:if><td><z:call-template name="fmtTs"><z:with-param name="ts" select="@ts"/></z:call-template></td><z:variable name="u1" select="u[1]"/><z:variable name="u2" select="u[2]"/><z:variable name="u3" select="u[3]"/><td><z:if test="\$u1"><z:call-template name="rankAvatar"><z:with-param name="uid" select="\$u1/@uid"/><z:with-param name="nick" select="\$u1/@nick"/></z:call-template><z:call-template name="rankNick"><z:with-param name="uid" select="\$u1/@uid"/><z:with-param name="nick" select="\$u1/@nick"/></z:call-template></z:if></td><td><z:if test="\$u2"><z:call-template name="rankAvatar"><z:with-param name="uid" select="\$u2/@uid"/><z:with-param name="nick" select="\$u2/@nick"/></z:call-template><z:call-template name="rankNick"><z:with-param name="uid" select="\$u2/@uid"/><z:with-param name="nick" select="\$u2/@nick"/></z:call-template></z:if></td><td><z:if test="\$u3"><z:call-template name="rankAvatar"><z:with-param name="uid" select="\$u3/@uid"/><z:with-param name="nick" select="\$u3/@nick"/></z:call-template><z:call-template name="rankNick"><z:with-param name="uid" select="\$u3/@uid"/><z:with-param name="nick" select="\$u3/@nick"/></z:call-template></z:if></td></tr></z:for-each></table></details></div></z:if>`;
/** 段落：PK */
const XML_SEC_PK = `<z:if test="/i/pk"><h2 id="pk">PK分数</h2><z:for-each select="/i/pk[generate-id()=generate-id(key('pkByBattle',string(@battle_id))[1])]"><z:variable name="pkRows" select="key('pkByBattle',string(@battle_id))"/><z:variable name="pkBid" select="string(@battle_id)"/><z:variable name="pkMeta" select="key('pkbByBattle',$pkBid)"/><z:variable name="pkFin" select="key('pkfByBattle',$pkBid)"/><z:variable name="hasTeam" select="$pkRows/player/@team_rank | $pkRows/player/@team_score | $pkFin/player/@team | $pkFin/player/@team_rank | $pkFin/player/@team_score"/><details><summary><z:if test="@battle_id"><z:attribute name="title">battle_id <z:value-of select="@battle_id"/></z:attribute></z:if>PK 场次 <z:value-of select="position()"/><z:if test="not(@battle_id)"><z:text>（未识别场次：缺 battle_id，按时间顺序合并显示）</z:text></z:if><z:if test="$pkMeta/@ts"><z:text> · 开始 </z:text><z:call-template name="fmtTs"><z:with-param name="ts" select="$pkMeta/@ts"/></z:call-template></z:if><z:if test="$pkMeta/@dur"><z:text> · 时长 </z:text><z:value-of select="$pkMeta/@dur"/><z:text> 秒</z:text></z:if></summary><div><table><tr><th>PK时间</th><th>主播</th><th>主播ID</th><th>分数</th><th>排名</th><z:if test="$hasTeam"><th>团队分数</th><th>团队排名</th></z:if></tr><z:for-each select="$pkRows"><z:for-each select="player"><tr><td><z:if test="position()=1"><z:call-template name="fmtTs"><z:with-param name="ts" select="../@ts"/></z:call-template></z:if></td><td><z:call-template name="pkPlayer"><z:with-param name="bid" select="$pkBid"/><z:with-param name="uid" select="@uid"/></z:call-template></td><td><z:value-of select="@uid"/></td><td><z:call-template name="pkScore"><z:with-param name="row" select="."/><z:with-param name="fin" select="$pkFin"/></z:call-template></td><td><z:value-of select="@rank"/></td><z:if test="$hasTeam"><td><z:call-template name="pkTeamScore"><z:with-param name="row" select="."/><z:with-param name="fin" select="$pkFin"/></z:call-template></td><td><z:call-template name="pkTeamRank"><z:with-param name="row" select="."/><z:with-param name="fin" select="$pkFin"/></z:call-template></td></z:if></tr></z:for-each></z:for-each><z:if test="$pkFin/player[@score or @rank or @team or @team_score or @team_rank]"><z:for-each select="$pkFin/player"><tr><td><z:if test="position()=1"><z:text>结束</z:text></z:if></td><td><z:call-template name="pkPlayer"><z:with-param name="bid" select="$pkBid"/><z:with-param name="uid" select="@uid"/></z:call-template></td><td><z:value-of select="@uid"/></td><td><z:call-template name="pkScore"><z:with-param name="row" select="."/><z:with-param name="fin" select="$pkFin"/></z:call-template></td><td><z:value-of select="@rank"/></td><z:if test="$hasTeam"><td><z:call-template name="pkTeamScore"><z:with-param name="row" select="."/><z:with-param name="fin" select="$pkFin"/></z:call-template></td><td><z:call-template name="pkTeamRank"><z:with-param name="row" select="."/><z:with-param name="fin" select="$pkFin"/></z:call-template></td></z:if></tr></z:for-each></z:if></table></div></details></z:for-each></z:if>`;
/** 主模板收尾 */
const XML_MAIN_CLOSE = `</html></z:template>`;
/** 具名模板 fmtTs：唯一的秒数→`HH:MM:SS.mmm` 实现（弹幕段也用，故恒在） */
const XML_FMTTS = `<z:template name="fmtTs"><z:param name="ts"/><z:value-of select="format-number(floor($ts div 3600),'00')"/><z:text>:</z:text><z:value-of select="format-number(floor(($ts mod 3600) div 60),'00')"/><z:text>:</z:text><z:value-of select="format-number($ts mod 60,'00.000')"/></z:template>`;
/**
 * 徽章图标递归模板：XSLT 1.0 没有 split()，靠 `substring-before/after` 拆 `键=uri|…`。
 * - `concat($raw,'|')` 让最后一段也能被 `substring-before` 取到；
 * - `substring-after` 无 `|` 时返回空串，正好作为递归终止条件；
 * - 徽章 uri 统一 `webcast/` 前缀，走 p3 `~tplv-obj.webp`（保 alpha），不补后缀；
 * - 键 12 且带 `@starGuard` 时只给该枚加 `title`：星守护图 90×48，白字长名字会溢出压列。
 */
const XML_BADGE_IMAGES = `<z:template name="badgeImages"><z:param name="raw"/><z:param name="starGuard"/><z:if test="string($raw)"><z:variable name="entry" select="substring-before(concat($raw,'|'),'|')"/><z:variable name="rest" select="substring-after($raw,'|')"/><z:variable name="bk" select="substring-before($entry,'=')"/><z:variable name="uri" select="substring-after($entry,'=')"/><z:choose><z:when test="$bk='12' and string($starGuard)"><img ${GIFT_IMG_ATTRS} style="vertical-align:middle;margin-right:2px" title="{$starGuard}" src="https://p3-webcast.douyinpic.com/img/{$uri}~tplv-obj.webp"/></z:when><z:otherwise><img ${GIFT_IMG_ATTRS} style="vertical-align:middle;margin-right:2px" src="https://p3-webcast.douyinpic.com/img/{$uri}~tplv-obj.webp"/></z:otherwise></z:choose><z:call-template name="badgeImages"><z:with-param name="raw" select="$rest"/><z:with-param name="starGuard" select="$starGuard"/></z:call-template></z:if></z:template>`;
/** 具名模板 rankAvatar */
const XML_RANK_AVATAR = `<z:template name="rankAvatar"><z:param name="uid"/><z:param name="nick"/><z:variable name="rh" select="key('rankAvatarByUser',concat($uid,'|',$nick))[1]"/><z:variable name="ra" select="$rh/@a"/><z:variable name="rf" select="$rh/@frame"/><z:if test="string($ra) or string($rf)"><span style="position:relative;display:inline-block;vertical-align:middle;margin-right:4px"><z:if test="string($ra)"><z:choose><z:when test="starts-with($ra,'webcast/')"><img ${GIFT_IMG_ATTRS} src="https://p11.douyinpic.com/aweme/100x100/{$ra}"/></z:when><z:when test="starts-with($ra,'aweme-avatar/')"><img ${GIFT_IMG_ATTRS} src="https://p11.douyinpic.com/aweme/100x100/{$ra}.jpeg"/></z:when><z:otherwise><img ${GIFT_IMG_ATTRS} src="https://p11.douyinpic.com/aweme/{$ra}.jpeg"/></z:otherwise></z:choose></z:if><z:if test="string($rf)"><img ${GIFT_IMG_ATTRS} style="position:absolute;left:0;top:0" src="https://p3-webcast.douyinpic.com/img/{$rf}~tplv-obj.webp"/></z:if></span></z:if></z:template>`;
/** 具名模板 pkPlayer */
const XML_PK_PLAYER = `<z:template name="pkPlayer"><z:param name="bid"/><z:param name="uid"/><z:variable name="p1" select="key('pkbByBattle',$bid)/player[@uid=$uid]"/><z:variable name="p2" select="key('pkfByBattle',$bid)/player[@uid=$uid]"/><z:variable name="a3" select="key('pkUserByUid',$uid)[1]/@a"/><z:variable name="av"><z:choose><z:when test="string($p1/@a)"><z:value-of select="$p1/@a"/></z:when><z:when test="string($p2/@a)"><z:value-of select="$p2/@a"/></z:when><z:otherwise><z:value-of select="$a3"/></z:otherwise></z:choose></z:variable><z:if test="string($av)"><z:choose><z:when test="starts-with($av,'webcast/')"><img ${GIFT_IMG_ATTRS} style="vertical-align:middle;margin-right:4px" src="https://p11.douyinpic.com/aweme/100x100/{$av}"/></z:when><z:when test="starts-with($av,'aweme-avatar/')"><img ${GIFT_IMG_ATTRS} style="vertical-align:middle;margin-right:4px" src="https://p11.douyinpic.com/aweme/100x100/{$av}.jpeg"/></z:when><z:otherwise><img ${GIFT_IMG_ATTRS} style="vertical-align:middle;margin-right:4px" src="https://p11.douyinpic.com/aweme/{$av}.jpeg"/></z:otherwise></z:choose></z:if><z:variable name="n1" select="$p1/@nick"/><z:variable name="n2" select="$p2/@nick"/><z:variable name="n3" select="key('pkUserByUid',$uid)[1]/@nick"/><z:choose><z:when test="string($n1)"><z:value-of select="$n1"/></z:when><z:when test="string($n2)"><z:value-of select="$n2"/></z:when><z:when test="string($n3)"><z:value-of select="$n3"/></z:when><z:otherwise><z:value-of select="$uid"/></z:otherwise></z:choose></z:template>`;
/**
 * PK 空值显示：区分确定零、可推导值与未知，绝不把缺失的团队排名合成数字名次。
 * - 快照个人分缺失 = proto3 默认 0；终局缺失时先按团队总分减已知个人分，仅残差为 0
 *   或全队恰一人缺分才推导，否则显示 `—`。
 * - 快照团队分只在**整帧都有 team_rank** 时求和；终局优先按 `@team`，退而按整队都有的
 *   team_rank 求和；分组依据不全时显示 `—`，避免少算队友。
 * - team_rank 缺失不补 1/2/0；只有能证明两支队伍且总分相等时才显示 `同分`。
 * 三个模板同时服务 `<pk>` 与 `<pkf>`，用 `$row/parent::pkf` 区分。
 */
const XML_PK_SCORE = `<z:template name="pkScore"><z:param name="row"/><z:param name="fin"/><z:choose><z:when test="string($row/@score)"><z:value-of select="$row/@score"/></z:when><z:when test="$row/parent::pkf"><z:variable name="team" select="$fin/player[@team = string($row/@team)]"/><z:variable name="total" select="$team[1]/@team_score"/><z:choose><z:when test="string($row/@team) and count($team) &gt; 0 and count($team[not(@team_score)]) = 0 and count($team[@team_score != $total]) = 0"><z:variable name="missing" select="count($team[not(@score)])"/><z:variable name="residual" select="number($total) - sum($team/@score)"/><z:choose><z:when test="$residual = 0"><z:text>0</z:text></z:when><z:when test="$missing = 1 and $residual &gt; 0"><z:value-of select="format-number($residual,'0')"/></z:when><z:otherwise><z:text>—</z:text></z:otherwise></z:choose></z:when><z:otherwise><z:text>—</z:text></z:otherwise></z:choose></z:when><z:otherwise><z:text>0</z:text></z:otherwise></z:choose></z:template>`;
const XML_PK_TEAM_SCORE = `<z:template name="pkTeamScore"><z:param name="row"/><z:param name="fin"/><z:choose><z:when test="string($row/@team_score)"><z:value-of select="$row/@team_score"/></z:when><z:when test="$row/parent::pkf"><z:variable name="team" select="$fin/player[@team = string($row/@team)]"/><z:choose><z:when test="string($row/@team) and count($team) &gt; 0 and count($team[not(@score)]) = 0"><z:value-of select="format-number(sum($team/@score),'0')"/></z:when><z:otherwise><z:variable name="rank" select="string($row/@team_rank)"/><z:variable name="rankTeam" select="$fin/player[@team_rank = $rank]"/><z:choose><z:when test="string($rank) and count($fin/player[not(@team_rank)]) = 0 and count($rankTeam[not(@score)]) = 0"><z:value-of select="format-number(sum($rankTeam/@score),'0')"/></z:when><z:otherwise><z:text>—</z:text></z:otherwise></z:choose></z:otherwise></z:choose></z:when><z:otherwise><z:variable name="frame" select="$row/parent::pk"/><z:variable name="rank" select="string($row/@team_rank)"/><z:choose><z:when test="string($rank) and count($frame/player[not(@team_rank)]) = 0"><z:variable name="team" select="$frame/player[@team_rank = $rank]"/><z:value-of select="format-number(sum($team/@score),'0')"/></z:when><z:otherwise><z:text>—</z:text></z:otherwise></z:choose></z:otherwise></z:choose></z:template>`;
const XML_PK_TEAM_RANK = `<z:template name="pkTeamRank"><z:param name="row"/><z:param name="fin"/><z:choose><z:when test="string($row/@team_rank)"><z:value-of select="$row/@team_rank"/></z:when><z:when test="$row/parent::pkf"><z:variable name="teams" select="$fin/player[@team][not(@team = preceding-sibling::player[@team]/@team)]"/><z:choose><z:when test="count($teams) &gt;= 2 and count($fin/player[not(@team)]) = 0 and count($fin/player[not(@team_score)]) = 0 and count($fin/player[@team_score != $fin/player[1]/@team_score]) = 0"><z:text>同分</z:text></z:when><z:otherwise><z:text>—</z:text></z:otherwise></z:choose></z:when><z:otherwise><z:variable name="frame" select="$row/parent::pk"/><z:variable name="teams" select="$fin/player[@team][@uid = $frame/player/@uid][not(@team = preceding-sibling::player[@team][@uid = $frame/player/@uid]/@team)]"/><z:choose><z:when test="count($teams) &gt;= 2 and count($frame/player[not(@team_score)]) = 0 and count($frame/player[@team_score != $frame/player[1]/@team_score]) = 0"><z:text>同分</z:text></z:when><z:otherwise><z:text>—</z:text></z:otherwise></z:choose></z:otherwise></z:choose></z:template>`; /** 具名模板 rankNick */
const XML_RANK_NICK = `<z:template name="rankNick"><z:param name="uid"/><z:param name="nick"/><z:choose><z:when test="string($nick)"><z:value-of select="$nick"/></z:when><z:otherwise><z:value-of select="$uid"/></z:otherwise></z:choose></z:template>`;
/**
 * 样式表与 `<RecorderXmlStyle>` 收尾。
 * ⚠️ 末尾 `\n` 不能删：头部与数据是两次独立写入（首写 header+content，之后 appendFile），
 * 而 `XMLBuilder.build()` 输出不带开头换行。少了它，第一条数据会贴成
 * `</RecorderXmlStyle><gift …>`，此后每批都从同一行接下去。
 */
const XML_TAIL = `</z:stylesheet></RecorderXmlStyle>\n`;

/** 可裁剪的段。弹幕段（`<d>`）不在此列 —— 它是这个文件的主题，恒渲染。 */
export type XmlSection = "guard" | "sc" | "gift" | "room" | "rank" | "pk";

/** 全量顺序。不传 `sections` 时用它，输出与 2026-11-05 之前的单一常量逐字节相同。 */
export const ALL_XML_SECTIONS: readonly XmlSection[] = [
  "guard",
  "sc",
  "gift",
  "room",
  "rank",
  "pk",
];

/**
 * 抖音「预览数据」外观开关：对应 UI 的徽章与等级 / 礼物图片 / 送礼用户头像。
 *
 * 语义与 `pickXmlSections` 一致 —— **排除**，只有显式 `false` 才裁剪，缺省保留：
 * 漏传方向安全（多写几字节模板），不会「数据写进去了却没列渲染」。
 * 非抖音平台不适用（列集合本来就是上游 5 列，不引用这些变量/key/模板）。
 */
export interface XmlAppearanceOptions {
  saveBadge?: boolean;
  saveGiftIcon?: boolean;
  saveGiftAvatar?: boolean;
}

interface SectionNeeds {
  /** 弹幕段恒在，fmtTs 因此恒在；其余具名模板/键/变量按段依赖 */
  gift: boolean;
  room: boolean;
  rank: boolean;
  pk: boolean;
}

/**
 * 按段拼出内嵌样式表。
 * 裁剪判据是「该节点在此配置下**可证明永不写入**」，不是「本场没出现」：头部先于数据落盘，
 * 用户中途打开时后续数据仍要能渲染。调用方按录制开关与平台能力推导，不能按数据。
 *
 * ⚠️ 三条「同生共死」依赖，违反即 XSLT **编译期硬失败**（浏览器报错，不是静默降级）：
 * - `fmtTs`/`badgeImages`/`badgeByUser`/`$hasBadges` ← 弹幕段（恒在），无条件输出；
 * - `rankAvatar`/`rankNick` ← rank；`pkPlayer`/`pkScore`/`pkTeamScore`/`pkTeamRank`/`pkUserByUid` ← pk；
 *   `giftIconByGift`/`giftAvatarByUser`/`$hasAv`/`$hasGi` ← gift；`expandLimit` ← room ∪ rank。
 * 新增段/节点时，type、本函数、调用方 mask 三处一起改。
 *
 * `platform` 只影响**列集合**不影响段：抖音 5 个专属列，其余平台按上游 5 列；
 * 专属 key/变量/模板与引用同生共死，`douyin=false` 时全部不输出。
 */
export function buildXmlHeader(
  sections: readonly XmlSection[] = ALL_XML_SECTIONS,
  platform?: string,
  appearance?: XmlAppearanceOptions,
): string {
  const on = new Set(sections);
  const douyin = isDouyinTemplate(platform);
  // 排除语义：只有显式 false 才裁剪，缺省保留（漏传方向安全）
  const showBadge = appearance?.saveBadge !== false;
  const showGiftIcon = appearance?.saveGiftIcon !== false;
  const showGiftAvatar = appearance?.saveGiftAvatar !== false;
  const needs: SectionNeeds = {
    gift: on.has("gift"),
    room: on.has("room"),
    rank: on.has("rank"),
    pk: on.has("pk"),
  };
  return [
    XML_HEAD,
    needs.room || needs.rank ? XML_VAR_EXPAND : "",
    needs.pk ? XML_KEY_PK : "",
    douyin && needs.gift && showGiftIcon ? XML_KEY_GIFT_ICON : "",
    douyin && needs.gift && showGiftAvatar ? XML_KEY_GIFT_AVATAR : "",
    needs.rank ? XML_KEY_RANK : "",
    douyin && showBadge ? XML_KEY_BADGE : "",
    XML_TPL_OPEN,
    douyin && needs.gift && showGiftAvatar ? XML_VAR_AV : "",
    douyin && needs.gift && showGiftIcon ? XML_VAR_GI : "",
    douyin && showBadge ? XML_VAR_BADGE + XML_VAR_LEVEL + XML_VAR_CLUB : "",
    XML_SKELETON,
    on.has("guard") ? XML_NAV_GUARD : "",
    on.has("sc") ? XML_NAV_SC : "",
    needs.gift ? XML_NAV_GIFT : "",
    needs.room ? XML_NAV_ROOM : "",
    needs.rank ? XML_NAV_RANK : "",
    needs.pk ? XML_NAV_PK : "",
    xmlBodyD(douyin, showBadge),
    on.has("guard") ? XML_SEC_GUARD : "",
    on.has("sc") ? XML_SEC_SC : "",
    needs.gift
      ? douyin
        ? xmlSecGift(showBadge, showGiftIcon, showGiftAvatar)
        : XML_SEC_GIFT_BASE
      : "",
    needs.room ? XML_SEC_ROOM : "",
    needs.rank ? XML_SEC_RANK : "",
    needs.pk ? XML_SEC_PK : "",
    XML_MAIN_CLOSE,
    XML_FMTTS,
    douyin && showBadge ? XML_BADGE_IMAGES : "",
    needs.rank ? XML_RANK_AVATAR : "",
    needs.pk ? XML_PK_PLAYER + XML_PK_SCORE + XML_PK_TEAM_SCORE + XML_PK_TEAM_RANK : "",
    needs.rank ? XML_RANK_NICK : "",
    XML_TAIL,
  ].join("");
}

/**
 * 把录制器开关映射成段列表，顺序与 `ALL_XML_SECTIONS` 一致，便于测试比对。
 * 语义是「排除」不是「包含」：只有显式 `false` 才裁掉，缺省保留 ⇒ 漏传方向安全
 * （回落全量头部，只是多几 KB），不会出现「产出了 `<pk>` 但头部没渲染」。
 * 平台能力不同：抖音/斗鱼/虎牙无 `<guard>`；B站/斗鱼/虎牙无 `<room>`/`<rank>`/`<pk>`。
 */
export function pickXmlSections(flags: Partial<Record<XmlSection, boolean>>): XmlSection[] {
  return ALL_XML_SECTIONS.filter((section) => flags[section] !== false);
}

const DANMA_STATS_INTERVAL = 10;

/**
 * 礼物图标首见内联的键 = `(giftId, 礼物名)`。
 * 单用任一半都不成立，两个方向实测都不是 1:1：同一 giftId 会对应多个礼物名
 * （如 `685` → 粉丝团灯牌/点点星光/闪烁星河），同一礼物名又会对应多个 giftId
 * （`点亮粉丝团` → 6937/6938/6939，图标各不相同）。只用 id 会取错首见图，只用名字会显示错图。
 *
 * 拼接无歧义：giftId 是纯数字、不含 `|`。id 为空时键退化成 `|礼物名`，仍不与数字键相等，
 * 所以**不能**因「没有 id」跳过内联 —— 那会让有图的礼物静默丢图标（降级而非等价）。
 * ⚠️ XSL 侧用 `concat(@giftid,'|',@giftname)` 复现同一个键，两侧必须同步：只改一侧
 * `key()` 返回空集，图标**静默全消失**。
 */
const giftIconKey = (giftId: string, name: string) => `${giftId}|${name}`;

/**
 * 「用户身份」复合键 = `(uid, 昵称)`，礼物头像与贡献榜头像的首见去重共用。
 * 只用 uid 不够：匿名占位 uid `111111` 被多个互不相干的身份共用，按 uid 去重会让
 * 后续身份全部显示成首条那个人的头像（张冠李戴）。普通用户 uid 唯一，此键与单用 uid 等价。
 *
 * 拼接无歧义：uid 纯数字，第一段永远是 uid。⚠️ XSL 侧必须用同名属性复现：
 * 礼物 `concat(@uid,'|',@user)`（`giftAvatarByUser`）、贡献榜 `concat(@uid,'|',@nick)`
 * （`rankAvatarByUser`）；只改一侧则 `key()` 空集，头像/昵称**静默消失**。
 */
const avatarKey = (uid: string, name: string) => `${uid}|${name}`;

export interface DanmaStatsPayload {
  danmaTimeline: {
    interval: number;
    data: number[];
  };
}

export interface XmlStreamStats {
  danmaNum: number;
  uniqMember: number;
  scNum: number;
  guardNum: number;
  danmaStats: DanmaStatsPayload;
}

export interface XmlStreamData {
  header: string;
  meta: {
    title?: string;
    recordStartTimestamp: number;
    recordStopTimestamp?: number;
    liveStartTimestamp?: number;
    downloaderArgs?: string[];
    platform?: string;
    user_name?: string;
    room_id?: string;
  };
  /** 缓存的消息，待写入到文件 */
  pendingMessages: Message[];
}

export interface XmlStreamController {
  /** 设计上来说，外部程序不应该能直接修改 data 上的东西 */
  readonly data: XmlStreamData;
  addMessage: (message: Message) => void;
  setMeta: (meta: Partial<XmlStreamData["meta"]>) => Promise<void>;
  flush: () => Promise<void>;
  getStats: () => XmlStreamStats;
}

/**
 * @param platform 平台 id（`provider.id`）。只有 `"DouYin"` 会启用抖音专属列与属性，
 *   其余平台按上游列集合产出；不传按抖音处理（漏传方向安全，见 `DOUYIN_PLATFORM`）。
 */
export function createRecordExtraDataController(
  savePath: string,
  sections: readonly XmlSection[] = ALL_XML_SECTIONS,
  platform?: string,
  appearance?: XmlAppearanceOptions,
): XmlStreamController {
  const douyin = isDouyinTemplate(platform);
  const data: XmlStreamData = {
    header: buildXmlHeader(sections, platform, appearance),
    meta: {
      recordStartTimestamp: Date.now(),
    },
    pendingMessages: [],
  };
  let hasCompleted = false;
  let hasPersistedHeader = false;
  let danmaNum = 0;
  let scNum = 0;
  let guardNum = 0;
  let maxDanmaBucketStart = -1;
  const interactedUsers = new Set<string>();
  const danmaBucketCountMap = new Map<number, number>();
  /**
   * 录制期已掌握的 PK 选手档案，flush 时统一写成 `<pk_users>`。
   *
   * 这是全局表：同一 uid 在 A 场有昵称、B 场只有快照时，B 场可以直接借用本地档案，
   * 不必再查接口。已有真实昵称优先，后续消息只补缺失的头像，避免空昵称覆盖已知值。
   */
  const pkUserProfiles = new Map<string, PkUserProfile>();
  const rememberPkProfile = (player: { uid: string; nick: string; avatarUri?: string }) => {
    if (!player?.uid) return;
    mergePkUserProfiles(pkUserProfiles, [
      [
        player.uid,
        {
          nickname: player.nick ?? "",
          ...(player.avatarUri ? { avatarUri: player.avatarUri } : {}),
        },
      ],
    ]);
  };

  const getDanmaStats = (): DanmaStatsPayload => {
    if (maxDanmaBucketStart < 0) {
      return {
        danmaTimeline: {
          interval: DANMA_STATS_INTERVAL,
          data: [],
        },
      };
    }

    const stats: number[] = [];
    for (let start = 0; start <= maxDanmaBucketStart; start += DANMA_STATS_INTERVAL) {
      stats.push(danmaBucketCountMap.get(start) ?? 0);
    }

    return {
      danmaTimeline: {
        interval: DANMA_STATS_INTERVAL,
        data: stats,
      },
    };
  };
  /**
   * 礼物图标首见键：`giftIconKey(giftId, 礼物名)`，键的构成见该函数。
   * 一条礼物消息带约 145 字符的图标/头像地址，而全场礼物往往只有几十种，逐条写会撑大数倍。
   * 故只在「该 (giftId, 礼物名) 第一条带图标的礼物」上写 `@icon`，XSL 用 `key()` 查回。
   * 属性**就地**写而非集中到末尾：体积相同，但崩溃中断时已写部分不丢，流式解析也不必读全文。
   */
  const giftIconKeys = new Set<string>();
  /** 用户头像首见键：`avatarKey(uid, 昵称)` -> 相对路径。键为什么不是 uid 单独一个，见 `avatarKey`。
   * 只用于判断「本场是否已写过」，头像本身就地写在首见礼物的 `@a` 上，不另建 `<ui>` 表。 */
  const userAvatars = new Map<string, string>();
  /** 弹幕徽章首见键：`avatarKey(uid, 昵称)`，与礼物头像/贡献榜头像共用同一套身份键规则。
   * 徽章地址就地写在首见 `<d>` 的 `@badges` / `@starGuard` 上，XSL 用 `badgeByUser` 反查。 */
  const badgeKeys = new Set<string>();

  const getStats = (): XmlStreamStats => ({
    danmaNum,
    uniqMember: interactedUsers.size,
    scNum,
    guardNum,
    danmaStats: getDanmaStats(),
  });

  const trackDanmaBucket = (message: Message) => {
    const progressInSeconds = Math.max(
      (message.timestamp - data.meta.recordStartTimestamp) / 1000,
      0,
    );
    const bucketStart = Math.floor(progressInSeconds / DANMA_STATS_INTERVAL) * DANMA_STATS_INTERVAL;
    danmaBucketCountMap.set(bucketStart, (danmaBucketCountMap.get(bucketStart) ?? 0) + 1);
    maxDanmaBucketStart = Math.max(maxDanmaBucketStart, bucketStart);
  };

  const trackInteractedUser = (message: Message) => {
    // PK 分数/开局/结局、在线人数、贡献榜都不是「用户发言」，消息体里没有 sender
    if (
      message.type === "pk_score" ||
      message.type === "pk_battle" ||
      message.type === "pk_finish" ||
      message.type === "room_stats" ||
      message.type === "room_rank"
    )
      return;
    const userName = message.sender?.name?.trim();
    if (!userName) return;
    interactedUsers.add(userName);
  };

  const initializeFile = async (content: string) => {
    // 这里有个假设，那就是第一次保存必然存在metatdata信息
    const initialContent = data.header.replace(
      METADATA_PLACEHOLDER,
      generateMetadataXml(data.meta),
    );
    await fs.promises.writeFile(savePath, initialContent + content);
    hasPersistedHeader = true;
  };

  /**
   * 最近一次写进 XML 的在线人数，用于「只记变化」。
   * `roomStats` 约 0.6 秒一条，逐条写约 5700 条/小时；去重后约 1700 条/小时。
   * 只在**写盘成功后**推进：写失败时消息会退回重试，此时若已更新，重试那批会被判「没变」而漏掉。
   */
  let lastOnline: string | null = null;

  /**
   * 最近一次写进 XML 的贡献榜，键是**保序**的前三名 `(uid, 昵称)` 序列。
   * 这条消息是「状态广播」不是事件：短时间内会收到大量 payload 相同、只差 msgId/createTime 的
   * 重复推送 ⇒ 既不能按 msgId 去重，也不能按到达次数。
   *
   * ⛔ 键必须**有序**：排序后「A>B>C」与「B>A>C」会算成同一个键，名次互换被静默吞掉。
   * ⛔ 元素必须是 `(uid, 昵称)`：两个匿名成员共用 `111111` 时，只看 uid 的键一样，
   * 他们互换名次也会被判「没变」。
   * 与 `lastOnline` 同一约定：只在**写盘成功后**推进。
   */
  let lastRank: string | null = null;
  /**
   * 贡献榜头像/头像框首见键：`(uid, 昵称)`。头像内联在 `@a`、头像框在 `@frame`，各自独立判定。
   * 键的口径见 {@link avatarKey}（含昵称是匿名 uid 逼出来的，不是冗余）。
   */
  const rankAvatarKeys = new Set<string>();
  const rankFrameKeys = new Set<string>();

  /**
   * 串行化写入链。`setInterval` 触发的批次写入**不被 await**：若它还在 `await appendFile`
   * 时 `flush` 就写 `</i>`，两次 append 会并发在途、先后顺序无保证 —— `</i>` 若先落盘，
   * 批次内容就跑到根节点之后，整份 XML 损坏（预览全废，且 hasCompleted 已置位无法重试）。
   * 把所有写入排进同一条链、`flush` 复用该链后，`</i>` 必然排在所有批次之后。
   * 该隐患上游同款，此处修正。顺带消除首写竞态（`hasPersistedHeader` 在链上串行推进）。
   */
  let writeChain: Promise<void> = Promise.resolve();

  const performWrite = async (force = false): Promise<void> => {
    if (!force && data.pendingMessages.length === 0) {
      return Promise.resolve();
    }

    const messagesToWrite = [...data.pendingMessages];
    data.pendingMessages = [];

    try {
      const {
        xml,
        newGiftIconKeys,
        newUserAvatars,
        newLastOnline,
        newLastRank,
        newRankAvatarKeys,
        newRankFrameKeys,
        newBadgeKeys,
      } = generateXmlContent(
        data.meta,
        messagesToWrite,
        giftIconKeys,
        userAvatars,
        lastOnline,
        lastRank,
        rankAvatarKeys,
        rankFrameKeys,
        badgeKeys,
        douyin,
      );
      if (!hasPersistedHeader) {
        await initializeFile(xml);
      } else if (xml) {
        await appendToXmlFile(savePath, xml);
      }
      lastOnline = newLastOnline;
      lastRank = newLastRank;
      // 首见键只在**写盘成功后**提交：写失败时消息会退回 pendingMessages 重试，
      // 若此时已记下，重试那次就会认为「已写过」而漏掉内联属性。
      for (const iconKey of newGiftIconKeys) giftIconKeys.add(iconKey);
      for (const [userKey, uri] of newUserAvatars) userAvatars.set(userKey, uri);
      for (const userKey of newRankAvatarKeys) rankAvatarKeys.add(userKey);
      for (const userKey of newRankFrameKeys) rankFrameKeys.add(userKey);
      for (const userKey of newBadgeKeys) badgeKeys.add(userKey);
    } catch (error) {
      console.error("写入XML文件失败:", error);
      data.pendingMessages = [...messagesToWrite, ...data.pendingMessages];
    }
  };

  /** 把一次写入追加到串行链尾；返回的 promise 在该次写入完成后 resolve */
  const writeToFile = (force = false): Promise<void> => {
    const run = writeChain.then(() => performWrite(force));
    // performWrite 内部已 catch（不会 reject）；仍兜底，避免异常打断后续写入
    writeChain = run.catch(() => {});
    return run;
  };

  // 每10秒写入一次数据
  const writeTimer = setInterval(() => {
    writeToFile();
  }, 10e3);

  const addMessage: XmlStreamController["addMessage"] = (message) => {
    if (hasCompleted) return;
    if (message.type === "comment") {
      danmaNum += 1;
      trackDanmaBucket(message);
    } else if (message.type === "super_chat") {
      scNum += 1;
    } else if (message.type === "guard") {
      guardNum += 1;
    }
    // `<pkb>` / `<pkf>` 自带昵称与头像：除了就地写，还汇总到全局 `<pk_users>`，
    // 让只有快照的场次也能复用本地档案。`<pk>` 本身只带 uid，不产生档案。
    if (message.type === "pk_battle" || message.type === "pk_finish") {
      for (const player of message.players ?? []) rememberPkProfile(player);
    }
    trackInteractedUser(message);
    data.pendingMessages.push(message);
  };

  const setMeta: XmlStreamController["setMeta"] = async (meta) => {
    if (hasCompleted) return;
    data.meta = {
      ...data.meta,
      ...meta,
    };
  };

  const flush: XmlStreamController["flush"] = async () => {
    if (hasCompleted) return;
    hasCompleted = true;
    writeTimer && clearInterval(writeTimer);

    try {
      await writeToFile(true);
    } catch (error) {
      console.error("完成XML文件写入失败:", error);
    }

    // performWrite 失败时会把消息退回 pendingMessages（内部 catch，不抛出）。若就此走到函数
    // 末尾的 `pendingMessages = []`，这批消息既不落盘、也不再重试，而 XML 闭合完整、没有任何
    // 迹象 —— 事后只能发现「少了几条弹幕」。这里重试一次，仍失败则明确记录条数。
    // 必须在写 `</i>` 之前：这些消息属于根节点内部。
    // `<pk_users>` 必须在 `</i>` 前写入：先落本地档案，文件闭合后的后补只查真正缺失的 uid。
    if (data.pendingMessages.length > 0) {
      try {
        await writeToFile(true);
      } catch (error) {
        console.error("重试写入XML文件失败:", error);
      }
      if (data.pendingMessages.length > 0) {
        console.error(`XML 写入失败：${data.pendingMessages.length} 条消息未落盘（重试后仍失败）`);
      }
    }

    // 先写本地映射：即使进程在随后的接口补查前退出，已掌握的昵称/头像也已经落盘。
    // 这里不做网络查询 —— `flush` 期间 `addMessage` 会丢弃消息，不能把耗时 IO 放进关键路径。
    if (sections.includes("pk")) {
      try {
        const pkUsersXml = buildPkUserMapXml(pkUserProfiles);
        if (pkUsersXml) await appendToXmlFile(savePath, pkUsersXml);
      } catch (error) {
        console.error("PK 选手映射表写入失败:", error);
      }
    }

    try {
      await appendToXmlFile(savePath, "</i>");
    } catch (error) {
      console.error("XML 闭合标签写入失败:", error);
    }

    // 清理内存
    data.pendingMessages = [];
    interactedUsers.clear();
    pkUserProfiles.clear();
    giftIconKeys.clear();
    userAvatars.clear();
    rankAvatarKeys.clear();
    rankFrameKeys.clear();
    badgeKeys.clear();
    lastOnline = null;
    // 去重基准与 `lastOnline` 同性质：flush 后不再接受新消息，复位只为两者保持一致。
    lastRank = null;
    danmaNum = 0;
    scNum = 0;
    guardNum = 0;
  };

  return {
    data,
    addMessage,
    setMeta,
    flush,
    getStats,
  };
}

/**
 * 生成 XML 内容片段。
 * 在线人数只写值变化的那条（与 `lastOnline` 比对），贡献榜同理但键是保序 `(uid, 昵称)` 序列。
 * 礼物图标与头像按首见内联（图标在 `@icon`、头像在 `@a`），后续节点靠 XSL `key()` 反查，
 * 不逐条重复地址；键的构成见 `giftIconKey` / `avatarKey`。
 * 调用方须在写盘成功后把返回的 `new*` 合并进传入的表，否则写失败重试时会漏掉内联属性。
 */
/** PK 节点的阶段权重：同一场内先开局、再快照、最后收尾 */
const PK_TAG_ORDER = { pkb: 0, pk: 1, pkf: 2 } as const;

type PkTag = keyof typeof PK_TAG_ORDER;

interface PkXmlEntry {
  tag: PkTag;
  node: Record<string, unknown>;
}

/**
 * 把 PK 三类节点排成 `pkb → pk… → pkf`（每场一段，场次按时间先后）。
 *
 * **不交给 XMLBuilder 一次构建**：它按键名分组输出，同一键下的节点必然连在一起，
 * 于是无论怎么组织 fragment，都会变成「所有 `<pk>` 在前、`pkb`/`pkf` 在后」。
 * 所以按场次排序后**分段构建再拼接**。三条排序规则：
 * 1. 按 `battle_id` 成场；缺 `battle_id` 的快照各自成组、按自身 `@ts` 落到时间线上，
 *    宁可交错，也不并进相邻场次。
 * 2. 组内先按阶段（pkb < pk < pkf）再按 ts：收尾的 `ts` 可能早于最后一条快照（实测差 0.4 s），
 *    纯按 ts 排会让 `<pkf>` 插进快照中间。
 * 3. 组间用开局时刻排序，没有开局时退到组内最早一条。
 * 每段仍由 XMLBuilder 构建，转义规则与其余节点一致。
 */
function buildPkSection(
  builder: XMLBuilder,
  scores: Record<string, unknown>[],
  battles: Record<string, unknown>[],
  finishes: Record<string, unknown>[],
): string {
  if (scores.length === 0 && battles.length === 0 && finishes.length === 0) return "";

  const entries: PkXmlEntry[] = [
    ...battles.map((node) => ({ tag: "pkb" as const, node })),
    ...scores.map((node) => ({ tag: "pk" as const, node })),
    ...finishes.map((node) => ({ tag: "pkf" as const, node })),
  ];

  const tsOf = (entry: PkXmlEntry): number => Number(entry.node["@@ts"]) || 0;
  const battleIdOf = (entry: PkXmlEntry): string => {
    const value = entry.node["@@battle_id"];
    return value === undefined ? "" : String(value);
  };

  const groups = new Map<string, PkXmlEntry[]>();
  let orphanSeq = 0;
  for (const entry of entries) {
    const battleId = battleIdOf(entry);
    // 无 `battle_id` 的节点各自成组：用序号做键，避免把不同场次的快照并到一起
    const key = battleId || `__unassigned_${orphanSeq++}`;
    const list = groups.get(key);
    if (list) list.push(entry);
    else groups.set(key, [entry]);
  }

  const ordered = [...groups.values()]
    .map((list) => {
      const sorted = [...list].sort(
        (a, b) => PK_TAG_ORDER[a.tag] - PK_TAG_ORDER[b.tag] || tsOf(a) - tsOf(b),
      );
      const firstBattle = sorted.find((entry) => entry.tag === "pkb");
      // 用 reduce 而不是 Math.min(...)：单场快照可达数千条，展开成实参会撞调用栈上限
      const at = firstBattle
        ? tsOf(firstBattle)
        : sorted.reduce((min, entry) => Math.min(min, tsOf(entry)), Number.POSITIVE_INFINITY);
      return { at, sorted };
    })
    .sort((a, b) => a.at - b.at);

  let xml = "";
  for (const group of ordered) {
    // 连续同标签合并成一次 build：产出格式（换行、缩进）与整段构建逐字一致
    for (let i = 0; i < group.sorted.length; ) {
      const tag = group.sorted[i].tag;
      const run: Record<string, unknown>[] = [];
      while (i < group.sorted.length && group.sorted[i].tag === tag) {
        run.push(group.sorted[i].node);
        i += 1;
      }
      xml += builder.build({ [tag]: run });
    }
  }
  return xml;
}

function generateXmlContent(
  metadata: XmlStreamData["meta"],
  messages: Message[],
  giftIconKeys: ReadonlySet<string>,
  userAvatars: ReadonlyMap<string, string>,
  lastOnline: string | null,
  lastRank: string | null,
  rankAvatarKeys: ReadonlySet<string>,
  rankFrameKeys: ReadonlySet<string>,
  badgeKeys: ReadonlySet<string>,
  /** 平台是否启用抖音专属属性（`@level` / `@club_level` / `@club_state` / `@badges` / `@starGuard` / `@icon` / `@a`） */
  douyin: boolean,
): {
  xml: string;
  newGiftIconKeys: Set<string>;
  newUserAvatars: Map<string, string>;
  newLastOnline: string | null;
  newLastRank: string | null;
  newRankAvatarKeys: Set<string>;
  newRankFrameKeys: Set<string>;
  newBadgeKeys: Set<string>;
} {
  const builder = new XMLBuilder({
    ignoreAttributes: false,
    attributeNamePrefix: "@@",
    format: true,
  });
  /** 本批徽章首见键（跨批集合是入参 badgeKeys）；comment 映射就要用，必须先声明 */
  const newBadgeKeys = new Set<string>();

  const comments = messages
    .filter((item) => item.type === "comment")
    .map((ele) => {
      const progress = Math.max((ele.timestamp - metadata.recordStartTimestamp) / 1000, 0);
      // 等级/粉丝团与徽章都来自这里；提前取出来，避免属性字面量里重复写可选链
      const extra = ele?.sender?.extra;
      // 显式索引签名：`@@badges` / `@@starGuard` 是按「首见」动态补的，不在字面量里。
      // 不写的话，消费方（`exports.types` 指向 src，用**录制器自己的** tsconfig 编译本文件，
      // `noImplicitAny: true`）会报 TS7053 —— 本包的 tsconfig 把 noImplicitAny 关了，看不出来。
      const attrs: Record<string, string | number> = {
        "@@p": "",
        "@@progress": progress,
        "@@mode": String(ele.mode ?? 1),
        "@@fontsize": String(25),
        "@@color": String(parseInt((ele.color || "#ffffff").replace("#", ""), 16)),
        // sender 缺失时 `String(undefined)` 会写出字面量 "undefined"（脏值，且 uid 还参与
        // XSL 的 key() 拼键）；统一用 `?? ""` 归一为空串。属性本身保留，避免结构随数据抖动。
        "@@midHash": String(ele?.sender?.uid ?? ""),
        "#text": String(ele?.text || ""),
        "@@ctime": String(ele.timestamp),
        "@@pool": String(0),
        "@@weight": String(0),
        "@@user": String(ele.sender?.name ?? ""),
        "@@uid": String(ele?.sender?.uid ?? ""),
        "@@timestamp": String(ele.timestamp),
        // 等级/粉丝团是抖音 `PublicAreaBadgeInfo` 的产物，非抖音平台不写（写了也只是空列）。
        // 有值才写：`saveBadge` 关闭后采集层不产出这两项，属性整场不存在，XSL 的
        // `$hasLevel` / `$hasClub` 据此隐藏两列。⛔ 别恢复 `?? "0"` 兜底 —— 那样关闭后
        // 会留下一排 0，比不关更糟（B站产物曾因同一兜底出现整列 0）。
        ...(douyin && typeof extra?.level === "string" ? { "@@level": extra.level } : {}),
        ...(douyin && typeof extra?.clubLevel === "string"
          ? { "@@club_level": extra.clubLevel }
          : {}),
        // 灰态标记：仅灰态粉丝团写 `gray`（此时 `@club_level` 取自 `FansClub.data.level`），
        // 缺省即「公开」或「无粉丝团」—— 两者用 `@club_level` 是否存在区分。
        ...(douyin && extra?.clubState === "gray" ? { "@@club_state": "gray" } : {}),
      };
      // 徽章地址只在「该 (uid,昵称) 首条带徽章的弹幕」上内联：跨批看 badgeKeys，批内看 newBadgeKeys。
      // 只判跨批时，同一 10 秒窗口内第二条会覆盖首见；跨批集合在写盘成功后才提交，
      // 写失败重试时不会误判「已写过」而漏掉内联属性（同礼物图标的双层判定）。
      const badgeUris = douyin ? extra?.badgeUris : undefined;
      if (typeof badgeUris === "string" && badgeUris) {
        const uid = String(ele?.sender?.uid ?? "");
        const userKey = uid ? avatarKey(uid, String(ele.sender?.name ?? "")) : "";
        if (userKey && !badgeKeys.has(userKey) && !newBadgeKeys.has(userKey)) {
          newBadgeKeys.add(userKey);
          attrs["@@badges"] = badgeUris;
          const starGuard = extra?.starGuardName;
          if (typeof starGuard === "string" && starGuard) attrs["@@starGuard"] = starGuard;
        }
      }
      attrs["@@p"] = [
        attrs["@@progress"],
        attrs["@@mode"],
        attrs["@@fontsize"],
        attrs["@@color"],
        attrs["@@ctime"],
        attrs["@@pool"],
        attrs["@@midHash"],
        attrs["@@uid"],
        attrs["@@weight"],
      ].join(",");
      return pick(
        attrs,
        douyin
          ? [
              "@@p",
              "#text",
              "@@user",
              "@@uid",
              "@@timestamp",
              "@@level",
              "@@club_level",
              "@@club_state",
              "@@starGuard",
              "@@badges",
            ]
          : // 非抖音：与上游 `renmu123` 逐属性一致（p / text / user / uid / timestamp）
            ["@@p", "#text", "@@user", "@@uid", "@@timestamp"],
      );
    });

  // 本批首次出现的图标键与头像首见记录。礼物图按 (giftId, 礼物名)，头像按 (uid, 昵称)。
  const newGiftIconKeys = new Set<string>();
  const newUserAvatars = new Map<string, string>();

  const gifts = messages
    .filter((item) => item.type === "give_gift")
    .map((ele) => {
      const progress = Math.max((ele.timestamp - metadata.recordStartTimestamp) / 1000, 0);
      const giftId = ele.giftId ?? "";
      const giftName = String(ele.name);
      const uid = String(ele?.sender?.uid ?? "");
      // 与 `@@user` 必须同源：XSL 用 `@user` 参与拼键，两边取值不一致就查不到头像。
      // 同样用 `?? ""` 归一：缺昵称时键退化为 `uid|`，XSL 侧 concat 不存在的属性也是空串，两边一致。
      const userName = String(ele.sender?.name ?? "");
      const iconKey = giftIconKey(giftId, giftName);
      // 「首见」要同时判两个集合：`giftIconKeys` 是跨批已提交的，`newGiftIconKeys` 是本批的。
      // 只判前者时，同一批（10 秒窗口）内同一键第二次出现会覆盖首见图，
      // 是否取到首见就成了 flush 时机的隐式结果。
      // 不按 giftId 是否为空分流：空 id 的键是 `|礼物名`，天然与数字 id 的键不撞（见 giftIconKey）。
      let icon = "";
      if (douyin && ele.imageUri && !giftIconKeys.has(iconKey) && !newGiftIconKeys.has(iconKey)) {
        newGiftIconKeys.add(iconKey);
        icon = ele.imageUri;
      }
      // 头像就地写在「该 (uid, 昵称) 首个带头像的礼物」上，不另建 `<ui>` 表：表项要把 uid 与
      // `<ui i="" p=""></ui>` 骨架再写一遍（约 39 B/行），而 uid 在这条礼物上本来就有。
      // 实测 2175 条礼物 / 1791 个用户，建表反而比逐条多占 9.9 KB、比就地写多占 49 KB。
      const userKey = uid ? avatarKey(uid, userName) : "";
      // XSL 用 `key('giftAvatarByUser',concat(@uid,'|',@user))[1]` 反查首见，见 `XML_KEY_GIFT_AVATAR` 与 `xmlSecGift`。
      let avatar = "";
      if (
        douyin &&
        userKey &&
        ele.sender?.avatar &&
        !userAvatars.has(userKey) &&
        !newUserAvatars.has(userKey)
      ) {
        newUserAvatars.set(userKey, ele.sender.avatar);
        avatar = ele.sender.avatar;
      }
      // 徽章与弹幕共用 badgeKeys/newBadgeKeys：同一 (uid,昵称) 全场只内联一次。
      // 礼物可能先于弹幕出现，因此礼物也要能成为首见载体；XSL 的 badgeByUser 同时匹配 d 与 gift。
      const badgeExtra = ele?.sender?.extra;
      const badgeUris = douyin ? badgeExtra?.badgeUris : undefined;
      let badges = "";
      let starGuard = "";
      if (
        typeof badgeUris === "string" &&
        badgeUris &&
        userKey &&
        !badgeKeys.has(userKey) &&
        !newBadgeKeys.has(userKey)
      ) {
        newBadgeKeys.add(userKey);
        badges = badgeUris;
        const sg = badgeExtra?.starGuardName;
        if (typeof sg === "string" && sg) starGuard = sg;
      }
      return {
        "@@ts": progress,
        "@@giftname": giftName,
        "@@giftcount": String(ele.count),
        "@@price": String(ele.price * 1000),
        "@@user": userName,
        "@@uid": uid,
        "@@timestamp": String(ele.timestamp),
        // 以下全部是抖音专属：等级/粉丝团来自 `PublicAreaBadgeInfo`，`@giftid` 只服务于
        // 图标反查键，`@icon`/`@a` 是抖音相对 uri 的首见内联。非抖音一律不写，
        // 产物属性集与上游 `renmu123` 逐项一致（ts/giftname/giftcount/price/user/uid/timestamp）。
        // 有值才写，与弹幕同款（`saveBadge` 关闭后属性整场不存在，见 `$hasLevel` / `$hasClub`）。
        ...(douyin && typeof badgeExtra?.level === "string" ? { "@@level": badgeExtra.level } : {}),
        ...(douyin && typeof badgeExtra?.clubLevel === "string"
          ? { "@@club_level": badgeExtra.clubLevel }
          : {}),
        // 与弹幕同款：灰态才写，`@club_level` 此时来自 `FansClub.data.level`
        ...(douyin && badgeExtra?.clubState === "gray" ? { "@@club_state": "gray" } : {}),
        // 与弹幕同款属性顺序：club_level → club_state → starGuard → badges
        ...(starGuard ? { "@@starGuard": starGuard } : {}),
        ...(badges ? { "@@badges": badges } : {}),
        // 查图标的键由 giftid 与 giftname 共同拼成（见 giftIconKey），缺 giftid 就退回「只按名字」，
        // 同名不同 id 会串图 —— 所以有值时一定要写。为空（wire 里没这个字段）才省掉这两个字节：
        // XPath 里不存在的属性按空串参与 concat，键仍是 `|礼物名`，与首见礼物的 `@icon` 对得上。
        ...(douyin && giftId ? { "@@giftid": giftId } : {}),
        // 图标与头像都只在首见那条上出现，XSL 按复合键反查（不是逐条都写）。
        ...(icon ? { "@@icon": icon } : {}),
        ...(avatar ? { "@@a": avatar } : {}),
      };
    });

  const superChats = messages
    .filter((item) => item.type === "super_chat")
    .map((ele) => {
      const progress = Math.max((ele.timestamp - metadata.recordStartTimestamp) / 1000, 0);
      return {
        "@@ts": progress,
        "@@price": String(ele.price * 1000),
        "#text": String(ele.text),
        "@@user": String(ele.sender?.name ?? ""),
        "@@uid": String(ele?.sender?.uid ?? ""),
        "@@timestamp": String(ele.timestamp),
      };
    });

  const guardGift = messages
    .filter((item) => item.type === "guard")
    .map((ele) => {
      const progress = Math.max((ele.timestamp - metadata.recordStartTimestamp) / 1000, 0);
      return {
        "@@ts": progress,
        "@@price": String(ele.price * 1000),
        "@@giftname": String(ele.name),
        "@@giftcount": String(ele.count),
        "@@level": String(ele.level),
        "@@user": String(ele.sender?.name ?? ""),
        "@@uid": String(ele?.sender?.uid ?? ""),
        "@@timestamp": String(ele.timestamp),
      };
    });

  const pkScores = messages
    .filter((item) => item.type === "pk_score")
    .map((ele) => {
      // 与礼物/超赞等保持一致：ts 为距录制开始的相对秒数，便于表格阅读与排序
      const progress = Math.max((ele.timestamp - metadata.recordStartTimestamp) / 1000, 0);
      return {
        "@@timestamp": String(ele.timestamp),
        "@@ts": progress,
        // 单场 PK 标识。一场直播可打多场 PK，缺了它这些快照只能靠时间戳猜归属，
        // XSL 会把多场 PK 的比赛串成同一张表（见模板里按 battle_id 分组的那段）。
        // 缺省时不写该属性（与 player 的 team_* 处理一致）。
        ...(ele.battleId ? { "@@battle_id": ele.battleId } : {}),
        // 刻意不输出昵称：PK 分数消息本身不带昵称，`@nick` 只会是 uid 占位。
        // 昵称与头像由开赛/收尾消息的 <pkb> / <pkf> 就地承载：XSL 用 battle_id 定位
        // 对应节点、再按 uid 取 @nick/@a（pkb 优先，见 pkPlayer 模板）。录制期已掌握的
        // 档案会在 flush 时汇总进 <pk_users>；文件闭合后只查其中仍缺昵称的 uid，作为
        // $n3/$a3 第三级兜底。
        player: ele.players.map((p) => ({
          "@@uid": String(p.uid),
          "@@score": String(p.score ?? "0"),
          // rank 缺值时不写属性（而非写成 rank=""）：与相邻的 team_* 一致，
          // 也符合「没收到值不产生空标签」。录制器侧把缺失名次归一为空串
          // （buildPkScoreMessage 的既定契约），空串在这里被 truthy 判断挡掉。
          // XSL 的 <z:value-of select="@rank"/> 对不存在的属性输出空，单元格留空。
          ...(p.rank ? { "@@rank": String(p.rank) } : {}),
          // 仅在团队 PK 时输出 team_* 属性：非团队 PK 的 userScores 不含 team 字段，
          // 原写法会为每个 <player> 写出 team_score="" team_rank=""（约占文件 10-13%）。
          // 缺省时 XSL 会整列隐藏（模板里对应该列头的 z:if 判断），不会留下空列。
          ...(p.teamScore ? { "@@team_score": p.teamScore } : {}),
          ...(p.teamRank ? { "@@team_rank": p.teamRank } : {}),
        })),
      };
    });

  // PK 开局/收尾：每场各一条，**就地**写（与礼物图标/头像的首见内联同一策略）。
  // 昵称、头像、胜负都挂在这里，而不是挂到 `<pk>` 快照上：快照每场 150+ 条，
  // 逐条重复 uid/battle_id 已经占掉 pk 段近一半字节（实测），再加昵称会翻倍。
  // XSL 用 battle_id 作 key 反查，因此两者都带 `@battle_id`。
  const pkBattleNodes = messages
    .filter((item) => item.type === "pk_battle")
    .map((ele) => {
      const progress = Math.max((ele.timestamp - metadata.recordStartTimestamp) / 1000, 0);
      return {
        ...(ele.battleId ? { "@@battle_id": ele.battleId } : {}),
        "@@ts": progress,
        ...(ele.startTimeMs ? { "@@start": ele.startTimeMs } : {}),
        ...(ele.duration ? { "@@dur": ele.duration } : {}),
        ...(ele.initiatorId ? { "@@init": ele.initiatorId } : {}),
        ...(typeof ele.battleType === "number" ? { "@@type": String(ele.battleType) } : {}),
        player: ele.players.map((p) => ({
          "@@uid": p.uid,
          // 昵称/头像缺省时整个属性省掉（与 `<u>`、`<player @team_*>` 一致），XSL 退回显示 uid
          ...(p.nick ? { "@@nick": p.nick } : {}),
          ...(p.avatarUri ? { "@@a": p.avatarUri } : {}),
        })),
      };
    });

  const pkFinishNodes = messages
    .filter((item) => item.type === "pk_finish")
    .map((ele) => {
      const progress = Math.max((ele.timestamp - metadata.recordStartTimestamp) / 1000, 0);
      return {
        ...(ele.battleId ? { "@@battle_id": ele.battleId } : {}),
        "@@ts": progress,
        // 结束时刻用服务端 createTime（`ele.timestamp` 已按 useServerTimestamp 归一），
        // 不再写一遍 `timestamp`：`ts` 已给出相对秒，绝对时刻只在这里出现一次。
        "@@end": String(ele.timestamp),
        // 结束原因：有值即非正常结束，缺省 0 才是正常结束（见 dy.proto 的 end_reason）。
        // 原值保真、不翻译 —— 实测只见过 1/4/13，值域不全，翻成文案等于宣称穷举。
        ...(typeof ele.endReason === "number" ? { "@@reason": String(ele.endReason) } : {}),
        ...(ele.cutShortWin === true ? { "@@cut": "1" } : {}),
        player: ele.players.map((p) => ({
          "@@uid": p.uid,
          ...(p.nick ? { "@@nick": p.nick } : {}),
          ...(p.avatarUri ? { "@@a": p.avatarUri } : {}),
          ...(typeof p.result === "number" ? { "@@result": String(p.result) } : {}),
          ...(p.teamId ? { "@@team": p.teamId } : {}),
          // 终局分数：属性名与 `<pk>` 快照一致（score/rank/team_score/team_rank），
          // 这样 XSL 的结束行能复用同一套取值。缺失时不写属性，而不是写空串。
          ...(p.score ? { "@@score": p.score } : {}),
          ...(p.rank ? { "@@rank": p.rank } : {}),
          ...(p.teamScore ? { "@@team_score": p.teamScore } : {}),
          ...(p.teamRank ? { "@@team_rank": p.teamRank } : {}),
        })),
      };
    });

  // 在线人数：**只保留值发生变化的那一条**（其余丢弃，不进 XML）。
  // 首个采样点总是写（lastOnline 为 null 时任何值都算变化），作为曲线起点。
  const roomStats: Array<{ "@@ts": number; "@@online": string }> = [];
  let newLastOnline = lastOnline;
  const roomMessages = messages.filter((item) => item.type === "room_stats");
  for (const ele of roomMessages) {
    if (ele.online === newLastOnline) continue;
    const progress = Math.max((ele.timestamp - metadata.recordStartTimestamp) / 1000, 0);
    roomStats.push({ "@@ts": progress, "@@online": ele.online });
    newLastOnline = ele.online;
  }

  // 贡献榜：**只写「与上次记录不一致」的那一次** —— 判定是整条保序 `(uid, 昵称, 头像框)` 序列，
  // 所以换人、名次变动（含轮转、换回）、改名、头像框变化都算「不一致」。
  // 不再把贡献值并进键：数据源已切到字段 2（`ranks`），它不带金额，XSL 也不再显示金额。
  // 头像框必须进键：若某人首条无框、后续才有框而键不含它，那一条会被去重吃掉，框永远写不进 XML。
  // 键必须保序（见控制器 `lastRank`）：排序后轮转会被判成没变。
  // 同内容重推（服务端按 ~1.4 s 节拍广播）在这里被吃光；首个快照总是写（lastRank 为 null）。
  const rankSnapshots: Array<{
    "@@ts": number;
    u: Array<{ "@@uid": string; "@@nick"?: string; "@@a"?: string; "@@frame"?: string }>;
  }> = [];
  const newRankAvatarKeys = new Set<string>();
  const newRankFrameKeys = new Set<string>();
  let newLastRank = lastRank;
  for (const ele of messages) {
    if (ele.type !== "room_rank") continue;
    // 用 JSON 而不是 `join("|")`：昵称是用户可控的，`|` 既可能出现在昵称里、
    // 又是 `avatarKey` 的内部隔符，拼串会造出「不同快照 = 同一键」的假相等。
    const key = JSON.stringify(ele.users.map((user) => [user.uid, user.nick, user.frameUri ?? ""]));
    if (key === newLastRank) continue;
    newLastRank = key;
    const progress = Math.max((ele.timestamp - metadata.recordStartTimestamp) / 1000, 0);
    rankSnapshots.push({
      "@@ts": progress,
      u: ele.users.map((user) => {
        // 头像只在「该 (uid, 昵称) 首条带头像的成员」上内联；判据同时看跨批已提交的
        // `rankAvatarKeys` 与本批的 `newRankAvatarKeys`，避免同一批重复写入。
        const userKey = avatarKey(user.uid, user.nick);
        let avatar = "";
        if (user.avatarUri && !rankAvatarKeys.has(userKey) && !newRankAvatarKeys.has(userKey)) {
          newRankAvatarKeys.add(userKey);
          avatar = user.avatarUri;
        }
        // 头像框与头像各自首见：旧产物没有 `@frame`，不能借头像的首见位置推断框是否已写。
        let frame = "";
        if (user.frameUri && !rankFrameKeys.has(userKey) && !newRankFrameKeys.has(userKey)) {
          newRankFrameKeys.add(userKey);
          frame = user.frameUri;
        }
        // ⚠️ `@nick` 是 XSL 侧 `rankAvatarByUser` 键的组成部分（`concat(@uid,'|',@nick)`），
        // 删掉会让头像/头像框查不到；昵称显示本身已不再查表，缺昵称时直接回退 uid。
        return {
          "@@uid": user.uid,
          ...(user.nick ? { "@@nick": user.nick } : {}),
          ...(avatar ? { "@@a": avatar } : {}),
          ...(frame ? { "@@frame": frame } : {}),
        };
      }),
    });
  }

  // 构建这一批消息的 XML 片段。图标/头像已内联在首见礼物或贡献榜成员上，不再输出声明表。
  const fragment: Record<string, unknown> = {
    d: comments,
    gift: gifts,
    sc: superChats,
    guard: guardGift,
  };
  // PK 三类节点**不进** `fragment`：要按「场次」穿插成 pkb → pk… → pkf，
  // 而 XMLBuilder 只能按键名分组输出（同一个键下的节点必然连成一片）。
  // 单独构建成字符串再拼接，顺序逻辑见 `buildPkSection`。
  const pkSection = buildPkSection(builder, pkScores, pkBattleNodes, pkFinishNodes);
  // room/rank 必须排在 PK 段之后：单独构建尾部再拼接（空对象 build 出空串）。
  const tail: Record<string, unknown> = {};
  // 空数组会让 XMLBuilder 写出空的 <room/>，显式只在有采样点时挂上去
  if (roomStats.length > 0) {
    tail.room = roomStats;
  }
  if (rankSnapshots.length > 0) {
    tail.rank = rankSnapshots;
  }

  return {
    xml: builder.build(fragment) + pkSection + builder.build(tail),
    newGiftIconKeys,
    newUserAvatars,
    newLastOnline,
    newLastRank,
    newRankAvatarKeys,
    newRankFrameKeys,
    newBadgeKeys,
  };
}

/**
 * 追加内容到XML文件
 */
async function appendToXmlFile(filePath: string, content: string): Promise<void> {
  try {
    // 直接追加内容
    await fs.promises.appendFile(filePath, content);
  } catch (error) {
    console.error(`写入XML文件失败: ${filePath}`, error);
    throw error;
  }
}

function generateMetadataXml(metadata: XmlStreamData["meta"]): string {
  const builder = new XMLBuilder({
    ignoreAttributes: false,
    attributeNamePrefix: "@@",
    format: true,
  });

  return builder.build({
    metadata: {
      platform: metadata.platform,
      video_start_time: metadata.recordStartTimestamp,
      live_start_time: metadata.liveStartTimestamp,
      room_title: metadata.title,
      user_name: metadata.user_name,
      room_id: metadata.room_id,
    },
  });
}
