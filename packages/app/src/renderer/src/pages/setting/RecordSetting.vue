<template>
  <div class="">
    <div style="display: flex; gap: 10px; align-items: center">
      <h2>录制配置</h2>
      <p>此项大部分配置不即时生效，需重新开始一个录制方可生效</p>
    </div>

    <n-form label-placement="left" :label-width="labelWidth">
      <n-tabs v-model:value="activeTab" type="segment" style="margin-top: 10px" class="tabs">
        <n-tab-pane
          class="tab-pane"
          name="common-setting"
          tab="基础设置"
          display-directive="show:lazy"
        >
          <n-form-item>
            <template #label>
              <span class="inline-flex"> 保存文件夹 </span>
            </template>
            <n-input v-model:value="config.recorder.savePath" placeholder="请选择要保存的文件夹" />
            <n-icon style="margin-left: 10px" size="26" class="pointer" @click="selectFolder">
              <FolderOpenOutline />
            </n-icon>
          </n-form-item>
          <n-form-item>
            <template #label>
              <Tip :tip="titleTip" text="文件命名规则"></Tip>
            </template>
            <n-input
              ref="titleInput"
              :disabled="!allowEdit"
              v-model:value="config.recorder.nameRule"
              placeholder="请输入文件命名规则"
              clearable
              spellcheck="false"
              :status="nameRuleTip ? 'error' : undefined"
              @blur="handleNameRuleBlur"
            />
            <n-checkbox v-model:checked="allowEdit" style="margin: 0 10px"></n-checkbox>
            <template #feedback>
              <div v-if="nameRuleTip" class="name-rule-tip">{{ nameRuleTip }}</div>
              <span
                v-for="item in titleList"
                :key="item.value"
                :title="item.label"
                class="title-var"
                @click="setTitleVar(item.value)"
                >{{ item.value }}</span
              >
            </template>
          </n-form-item>
          <n-form-item>
            <template #label>
              <Tip
                :tip="textInfo.common.checkInterval.tip"
                :text="textInfo.common.checkInterval.text"
              ></Tip>
            </template>
            <n-input-number
              v-model:value="config.recorder.checkInterval"
              min="10"
              step="10"
              style="width: 220px"
            >
              <template #suffix>秒</template>
            </n-input-number>
          </n-form-item>
          <n-form-item>
            <template #label>
              <Tip
                :tip="textInfo.common.maxThreadCount.tip"
                :text="textInfo.common.maxThreadCount.text"
              ></Tip>
            </template>
            <n-input-number
              v-model:value="config.recorder.maxThreadCount"
              min="1"
              max="10"
              step="1"
              style="width: 220px"
            >
            </n-input-number>
          </n-form-item>
          <n-form-item>
            <template #label>
              <Tip :tip="textInfo.common.waitTime.tip" :text="textInfo.common.waitTime.text"></Tip>
            </template>
            <n-input-number
              v-model:value="config.recorder.waitTime"
              min="0"
              step="1"
              style="width: 220px"
            >
              <template #suffix>毫秒</template>
            </n-input-number>
          </n-form-item>
          <n-form-item>
            <template #label>
              <Tip
                tip="0为不分段，默认为时间分段，单位分钟。<br/>如果以B,KB,MB,GB结尾，会尝试使用文件大小分段，<b>不推荐在ffmpeg引擎时使用</b>"
                text="分段"
              ></Tip>
            </template>
            <n-input v-model:value="config.recorder.segment" placeholder="请输入分段参数" />
          </n-form-item>

          <n-form-item>
            <template #label>
              <span> 保存封面 </span>
            </template>
            <n-switch v-model:value="config.recorder.saveCover" />
          </n-form-item>
          <n-form-item>
            <template #label>
              <Tip
                :text="textInfo.common.convert2Mp4.text"
                :tip="textInfo.common.convert2Mp4.tip"
              ></Tip>
            </template>
            <n-switch v-model:value="config.recorder.convert2Mp4" />
          </n-form-item>
          <n-form-item>
            <template #label>
              <Tip :text="textInfo.common.format.text" :tip="textInfo.common.format.tip"></Tip>
            </template>
            <n-select
              v-model:value="config.recorder.videoFormat"
              :options="videoFormatOptions"
              style="width: 220px"
            />
          </n-form-item>
          <n-form-item>
            <template #label>
              <Tip
                :text="textInfo.common.recorderType.text"
                :tip="textInfo.common.recorderType.tip"
              ></Tip>
            </template>
            <n-select
              v-model:value="config.recorder.recorderType"
              :options="recorderTypeOptions"
              style="width: 220px"
            />
          </n-form-item>
          <n-form-item>
            <template #label>
              <Tip
                :tip="textInfo.douyu.qualityRetry.tip"
                :text="textInfo.douyu.qualityRetry.text"
              ></Tip>
            </template>
            <n-input-number v-model:value="config.recorder.qualityRetry" min="-1" step="1">
            </n-input-number>
          </n-form-item>
          <n-form-item>
            <template #label>
              <Tip
                tip="录制结束后，立即尝试重新检查，避免下一个检查周期到来时才进行检查，导致缺少部分时间。<br/>
                每场直播最多进行五十次重试。"
                text="录制结束立即重试"
              ></Tip>
            </template>
            <n-switch v-model:value="config.recorder.recordRetryImmediately" />
          </n-form-item>
          <n-form-item>
            <template #label>
              <Tip tip="如果你遇到特定直播间的录制问题，请打开此开关" text="调试模式"></Tip>
            </template>
            <n-select
              v-model:value="config.recorder.debugLevel"
              :options="recorderDebugLevelOptions"
              style="width: 220px"
            />
          </n-form-item>

          <h3>弹幕</h3>
          <n-form-item ref="commentRecordItemRef">
            <template #label>
              <span class="inline-flex"> 弹幕录制 </span>
            </template>
            <n-switch
              v-model:value="config.recorder.disableProvideCommentsWhenRecording"
              :checked-value="false"
              :unchecked-value="true"
            />
          </n-form-item>
          <n-form-item
            v-if="!config.recorder.disableProvideCommentsWhenRecording"
            ref="giftDanmaItemRef"
          >
            <template #label>
              <span class="inline-flex"> 保存礼物 </span>
            </template>
            <n-switch v-model:value="config.recorder.saveGiftDanma" />
          </n-form-item>
          <n-form-item v-if="!config.recorder.disableProvideCommentsWhenRecording">
            <template #label>
              <span class="inline-flex"> 高能弹幕(SC) </span>
            </template>
            <n-switch v-model:value="config.recorder.saveSCDanma" />
          </n-form-item>
          <n-form-item>
            <template #label>
              <Tip
                text="服务端时间戳"
                tip="使用服务端返回的弹幕时间戳而非本地收到的时间戳，用于处理某些主播的弹幕时间戳不准确的问题"
              ></Tip>
            </template>
            <n-switch v-model:value="config.recorder.useServerTimestamp" />
          </n-form-item>
          <n-form-item v-if="!config.recorder.disableProvideCommentsWhenRecording">
            <template #label>
              <Tip
                text="弹幕统计入库"
                tip="录制结束后，将弹幕时间分布保存到数据库，供录制历史和主播详情展示"
              ></Tip>
            </template>
            <n-switch v-model:value="config.recorder.saveDanmaStats2DB" />
          </n-form-item>
        </n-tab-pane>
        <n-tab-pane class="tab-pane" name="bilibili" tab="B站" display-directive="show:lazy">
          <n-form-item>
            <template #label>
              <Tip :text="textInfo.bili.uid.text">{{ textInfo.bili.uid.tip }}</Tip>
            </template>
            <n-select
              v-model:value="config.recorder.bilibili.uid"
              :options="userList"
              label-field="name"
              value-field="uid"
              clearable
            />
            <n-button style="margin-left: 10px" @click="emit('login', 'bilibili')" type="primary"
              >登录</n-button
            >
          </n-form-item>
          <n-form-item>
            <template #label>
              <Tip :text="textInfo.bili.quality.text" :tip="textInfo.bili.quality.tip"></Tip>
            </template>
            <n-select
              v-model:value="config.recorder.bilibili.quality"
              :options="biliQualityOptions"
            />
          </n-form-item>
          <n-form-item>
            <template #label>
              <Tip :text="textInfo.bili.formatName.text" :tip="textInfo.bili.formatName.tip"></Tip>
            </template>
            <n-select
              v-model:value="config.recorder.bilibili.formatName"
              :options="biliStreamFormatOptions"
            />
          </n-form-item>
          <n-form-item>
            <template #label>
              <Tip :text="textInfo.bili.codecName.text" :tip="textInfo.bili.codecName.tip"></Tip>
            </template>
            <n-select
              v-model:value="config.recorder.bilibili.codecName"
              :options="biliStreamCodecOptions"
            />
          </n-form-item>
          <n-form-item v-if="config.recorder.bilibili.formatName !== 'flv_only'">
            <template #label>
              <Tip
                :tip="textInfo.bili.useM3U8Proxy.tip"
                :text="textInfo.bili.useM3U8Proxy.text"
              ></Tip>
            </template>
            <n-switch v-model:value="config.recorder.bilibili.useM3U8Proxy" />
          </n-form-item>
          <n-form-item>
            <template #label>
              <Tip :tip="textInfo.bili.customHost.tip" :text="textInfo.bili.customHost.text"></Tip>
            </template>
            <n-input
              v-model:value="config.recorder.bilibili.customHost"
              placeholder="例如：cn-jsyz-ct-03-32.bilivideo.com"
              clearable
            />
          </n-form-item>
          <n-form-item>
            <template #label>
              <Tip
                :text="textInfo.bili.segmentOnTitleChange.text"
                :tip="textInfo.bili.segmentOnTitleChange.tip"
              ></Tip>
            </template>
            <n-switch v-model:value="config.recorder.bilibili.segmentOnTitleChange" />
          </n-form-item>
          <n-form-item>
            <template #label>
              <Tip
                tip="使用批量检查直播状态接口，如果你录制了大量的直播间，可以尝试开启此选项，减少被风控的可能性"
                text="批量查询接口"
              ></Tip>
            </template>
            <n-switch v-model:value="config.recorder.bilibili.useBatchQuery" />
          </n-form-item>
          <div class="divider"></div>
          <n-form-item>
            <template #label>
              <Tip
                :tip="textInfo.common.checkInterval.tip"
                :text="textInfo.common.checkInterval.text"
              ></Tip>
            </template>
            <n-input-number
              v-model:value="config.recorder.bilibili.checkInterval"
              min="10"
              step="10"
              style="width: 220px"
              :placeholder="textInfo.common.checkInterval.placeholder"
            >
              <template #suffix>秒</template>
            </n-input-number>
          </n-form-item>
          <n-form-item>
            <template #label>
              <Tip
                :tip="textInfo.common.maxThreadCount.tip"
                :text="textInfo.common.maxThreadCount.text"
              ></Tip>
            </template>
            <n-input-number
              v-model:value="config.recorder.bilibili.maxThreadCount"
              min="1"
              max="10"
              step="1"
              style="width: 220px"
              :placeholder="textInfo.common.maxThreadCount.placeholder"
            >
            </n-input-number>
          </n-form-item>
          <n-form-item>
            <template #label>
              <Tip :text="textInfo.common.waitTime.text" :tip="textInfo.common.waitTime.tip"></Tip>
            </template>
            <n-input-number
              v-model:value="config.recorder.bilibili.waitTime"
              min="0"
              step="1"
              style="width: 220px"
              :placeholder="textInfo.common.waitTime.placeholder"
            >
              <template #suffix>毫秒</template>
            </n-input-number>
          </n-form-item>
        </n-tab-pane>
        <n-tab-pane class="tab-pane" name="douyu" tab="斗鱼" display-directive="show:lazy">
          <n-form-item>
            <template #label>
              <Tip
                text="账号"
                tip="未选择账号时将以未登录状态请求斗鱼接口，请先在用户页登录斗鱼账号"
              ></Tip>
            </template>
            <n-select
              v-model:value="config.recorder.douyu.uid"
              :options="douyuUserList"
              label-field="name"
              value-field="uid"
              clearable
              placeholder="请先在用户页登录斗鱼账号"
            />
            <n-button style="margin-left: 10px" @click="emit('login', 'douyu')" type="primary"
              >登录</n-button
            >
          </n-form-item>
          <n-form-item>
            <template #label>
              <Tip :text="textInfo.douyu.quality.text" :tip="textInfo.douyu.quality.tip"></Tip>
            </template>
            <n-select
              v-model:value="config.recorder.douyu.quality"
              :options="douyuQualityOptions"
            />
          </n-form-item>
          <n-form-item>
            <template #label>
              <Tip text="线路" tip="如果设置的不存在，会采用默认"></Tip>
            </template>
            <n-select v-model:value="config.recorder.douyu.source" :options="douyuSourceOptions" />
          </n-form-item>
          <n-form-item>
            <template #label>
              <Tip :text="textInfo.douyu.api.text" :tip="textInfo.douyu.api.tip"></Tip>
            </template>
            <n-select v-model:value="config.recorder.douyu.api" :options="douyuApiTypeOptions" />
          </n-form-item>
          <n-form-item v-if="config.recorder.douyu.api !== 'oldAPI'">
            <template #label>
              <Tip :text="textInfo.douyu.codecName.text" :tip="textInfo.douyu.codecName.tip"></Tip>
            </template>
            <n-select
              v-model:value="config.recorder.douyu.codecName"
              :options="douyuStreamCodecOptions"
            />
          </n-form-item>

          <div class="divider"></div>
          <n-form-item>
            <template #label>
              <Tip
                :tip="textInfo.common.checkInterval.tip"
                :text="textInfo.common.checkInterval.text"
              ></Tip>
            </template>
            <n-input-number
              v-model:value="config.recorder.douyu.checkInterval"
              min="10"
              step="10"
              style="width: 220px"
              :placeholder="textInfo.common.checkInterval.placeholder"
            >
              <template #suffix>秒</template>
            </n-input-number>
          </n-form-item>
          <n-form-item>
            <template #label>
              <Tip
                :tip="textInfo.common.maxThreadCount.tip"
                :text="textInfo.common.maxThreadCount.text"
              ></Tip>
            </template>
            <n-input-number
              v-model:value="config.recorder.douyu.maxThreadCount"
              min="1"
              max="10"
              step="1"
              style="width: 220px"
              :placeholder="textInfo.common.maxThreadCount.placeholder"
            >
            </n-input-number>
          </n-form-item>
          <n-form-item>
            <template #label>
              <Tip :text="textInfo.common.waitTime.text" :tip="textInfo.common.waitTime.tip"></Tip>
            </template>
            <n-input-number
              v-model:value="config.recorder.douyu.waitTime"
              min="0"
              step="1"
              style="width: 220px"
              :placeholder="textInfo.common.waitTime.placeholder"
            >
              <template #suffix>毫秒</template>
            </n-input-number>
          </n-form-item>
        </n-tab-pane>
        <n-tab-pane class="tab-pane" name="huya" tab="虎牙" display-directive="show:lazy">
          <n-form-item>
            <template #label>
              <Tip :text="textInfo.huya.quality.text" :tip="textInfo.huya.quality.tip"></Tip>
            </template>
            <n-select v-model:value="config.recorder.huya.quality" :options="huyaQualityOptions" />
          </n-form-item>
          <n-form-item>
            <template #label>
              <Tip :text="textInfo.huya.formatName.text" :tip="textInfo.huya.formatName.tip"></Tip>
            </template>
            <n-select
              v-model:value="config.recorder.huya.formatName"
              :options="douyinStreamFormatOptions"
            />
          </n-form-item>
          <n-form-item>
            <template #label>
              <Tip text="线路"></Tip>
            </template>
            <n-select v-model:value="config.recorder.huya.source" :options="huyaSourceOptions" />
          </n-form-item>
          <n-form-item>
            <template #label>
              <Tip :text="textInfo.huya.api.text" :tip="textInfo.huya.api.tip"></Tip>
            </template>
            <n-select v-model:value="config.recorder.huya.api" :options="huyaApiTypeOptions" />
          </n-form-item>

          <div class="divider"></div>
          <n-form-item>
            <template #label>
              <Tip
                :tip="textInfo.common.checkInterval.tip"
                :text="textInfo.common.checkInterval.text"
              ></Tip>
            </template>
            <n-input-number
              v-model:value="config.recorder.huya.checkInterval"
              min="10"
              step="10"
              style="width: 220px"
              :placeholder="textInfo.common.checkInterval.placeholder"
            >
              <template #suffix>秒</template>
            </n-input-number>
          </n-form-item>
          <n-form-item>
            <template #label>
              <Tip
                :tip="textInfo.common.maxThreadCount.tip"
                :text="textInfo.common.maxThreadCount.text"
              ></Tip>
            </template>
            <n-input-number
              v-model:value="config.recorder.huya.maxThreadCount"
              min="1"
              max="10"
              step="1"
              style="width: 220px"
              :placeholder="textInfo.common.maxThreadCount.placeholder"
            >
            </n-input-number>
          </n-form-item>
          <n-form-item>
            <template #label>
              <Tip :text="textInfo.common.waitTime.text" :tip="textInfo.common.waitTime.tip"></Tip>
            </template>
            <n-input-number
              v-model:value="config.recorder.huya.waitTime"
              min="0"
              step="1"
              style="width: 220px"
              :placeholder="textInfo.common.waitTime.placeholder"
            >
              <template #suffix>毫秒</template>
            </n-input-number>
          </n-form-item>
        </n-tab-pane>
        <n-tab-pane class="tab-pane" name="douyin" tab="抖音" display-directive="show:lazy">
          <n-form-item>
            <template #label>
              <Tip :text="textInfo.douyin.quality.text" :tip="textInfo.douyin.quality.tip"></Tip>
            </template>
            <n-select
              v-model:value="config.recorder.douyin.quality"
              :options="douyinQualityOptions"
            />
          </n-form-item>
          <n-form-item>
            <template #label>
              <Tip
                :text="textInfo.douyin.formatName.text"
                :tip="textInfo.douyin.formatName.tip"
              ></Tip>
            </template>
            <n-select
              v-model:value="config.recorder.douyin.formatName"
              :options="douyinStreamFormatOptions"
            />
          </n-form-item>
          <n-form-item>
            <template #label>
              <Tip :text="textInfo.douyin.api.text" :tip="textInfo.douyin.api.tip"></Tip>
            </template>
            <n-select v-model:value="config.recorder.douyin.api" :options="douyinApiTypeOptions" />
          </n-form-item>
          <n-form-item>
            <template #label>
              <Tip text="Cookie" tip="使用mobile接口时Cookie不会被应用"></Tip>
            </template>
            <n-input
              v-model:value="config.recorder.douyin.cookie"
              type="password"
              show-password-on="click"
            />
            <n-button
              v-if="!isWeb"
              type="primary"
              style="margin-left: 10px"
              @click="douyinLogin"
              title="登录后退出即可获取cookie"
              >登录</n-button
            >
          </n-form-item>
          <n-form-item>
            <template #label>
              <Tip
                :text="textInfo.douyin.cookieMode.text"
                :tip="textInfo.douyin.cookieMode.tip"
              ></Tip>
            </template>
            <n-select
              v-model:value="config.recorder.douyin.cookieMode"
              :options="douyinCookieModeOptions"
            />
          </n-form-item>
          <n-form-item>
            <template #label>
              <Tip text="双屏直播流" tip="开启后如果是双屏直播，那么就使用拼接的流"></Tip>
            </template>
            <n-switch v-model:value="config.recorder.douyin.doubleScreen" />
          </n-form-item>

          <div class="divider"></div>
          <n-form-item>
            <template #label>
              <Tip
                :tip="textInfo.common.checkInterval.tip"
                :text="textInfo.common.checkInterval.text"
              ></Tip>
            </template>
            <n-input-number
              v-model:value="config.recorder.douyin.checkInterval"
              min="10"
              step="10"
              style="width: 220px"
              :placeholder="textInfo.common.checkInterval.placeholder"
            >
              <template #suffix>秒</template>
            </n-input-number>
          </n-form-item>
          <n-form-item>
            <template #label>
              <Tip
                :tip="textInfo.common.maxThreadCount.tip"
                :text="textInfo.common.maxThreadCount.text"
              ></Tip>
            </template>
            <n-input-number
              v-model:value="config.recorder.douyin.maxThreadCount"
              min="1"
              max="10"
              step="1"
              style="width: 220px"
              :placeholder="textInfo.common.maxThreadCount.placeholder"
            >
            </n-input-number>
          </n-form-item>
          <n-form-item>
            <template #label>
              <Tip :text="textInfo.common.waitTime.text" :tip="textInfo.common.waitTime.tip"></Tip>
            </template>
            <n-input-number
              v-model:value="config.recorder.douyin.waitTime"
              min="0"
              step="1"
              style="width: 220px"
              :placeholder="textInfo.common.waitTime.placeholder"
            >
              <template #suffix>毫秒</template>
            </n-input-number>
          </n-form-item>

          <div class="divider"></div>
          <h3>弹幕</h3>
          <div v-if="config.recorder.disableProvideCommentsWhenRecording" class="disabled-hint">
            需先在<span class="goto-link" @click="gotoCommentRecordSetting">「基础设置」</span
            >开启「弹幕录制」，否则以下开关收不到弹幕数据
          </div>
          <n-form-item
            :class="{
              'form-item-disabled': config.recorder.disableProvideCommentsWhenRecording,
            }"
          >
            <template #label>
              <span class="inline-flex"> 保存PK分数 </span>
            </template>
            <n-switch
              v-model:value="config.recorder.savePk"
              :disabled="config.recorder.disableProvideCommentsWhenRecording"
            />
          </n-form-item>
          <n-form-item
            :class="{
              'form-item-disabled': config.recorder.disableProvideCommentsWhenRecording,
            }"
          >
            <template #label>
              <Tip
                text="在线人数"
                tip="把在线人数的变化记录到 XML，供录制预览查看。只记录数值发生变化的采样点，因此活跃直播间的数据量会更大"
              ></Tip>
            </template>
            <n-switch
              v-model:value="config.recorder.saveRoomStats"
              :disabled="config.recorder.disableProvideCommentsWhenRecording"
            />
          </n-form-item>
          <n-form-item
            :class="{
              'form-item-disabled': config.recorder.disableProvideCommentsWhenRecording,
            }"
          >
            <template #label>
              <Tip
                text="贡献榜前 3"
                tip="把贡献榜前 3 名成员及其贡献值记录到 XML，供录制预览查看。成员、名次或贡献值有变化时才写入一行，名次稳定的直播间数据量很小"
              ></Tip>
            </template>
            <n-switch
              v-model:value="config.recorder.saveRoomRank"
              :disabled="config.recorder.disableProvideCommentsWhenRecording"
            />
          </n-form-item>
          <div v-if="giftAssetsHintVisible" class="disabled-hint">
            需先在<span class="goto-link" @click="gotoGiftDanmaSetting">「基础设置」</span
            >开启「保存礼物」，否则以下两项收不到礼物数据
          </div>
          <n-form-item :class="{ 'form-item-disabled': giftAssetsDisabled }">
            <template #label>
              <Tip
                text="礼物图片"
                tip="把礼物图标地址记录到 XML，供录制预览显示。关闭后预览的礼物表「图标」列为空"
              ></Tip>
            </template>
            <n-switch v-model:value="config.recorder.saveGiftIcon" :disabled="giftAssetsDisabled" />
          </n-form-item>
          <n-form-item :class="{ 'form-item-disabled': giftAssetsDisabled }">
            <template #label>
              <Tip
                text="送礼用户头像"
                tip="把送礼者头像地址记录到 XML，供录制预览显示。关闭后预览的礼物表「头像」列为空"
              ></Tip>
            </template>
            <n-switch
              v-model:value="config.recorder.saveGiftAvatar"
              :disabled="giftAssetsDisabled"
            />
          </n-form-item>

          <div class="divider"></div>
          <h3>调试</h3>
          <div class="disabled-hint">
            以下转储用于排查问题，产物写在视频同目录，<b>不会被自动清理</b>，排查完请手动删除。环境变量
            BILILIVE_TOOLS_*_RAW_LOG=1 仍可强制开启（设置页与变量取或）。<br />
            四项都依赖弹幕通道，关闭「弹幕录制」后收不到任何消息，故一并置灰。<br />
            四项均为<b>全局开关</b>，开启后对所有直播间的录制都生效。原始报文不设体积上限，
            会持续写入直到录制结束，请留意磁盘空间。
          </div>
          <n-form-item
            :class="{
              'form-item-disabled': config.recorder.disableProvideCommentsWhenRecording,
            }"
          >
            <template #label>
              <Tip
                text="PK 原始报文"
                tip="把 PK 原始消息按行写入「视频名_pk_raw.jsonl」。单场约几百 KB，含昵称补齐所需的 userInfos"
              ></Tip>
            </template>
            <n-switch
              v-model:value="config.recorder.rawLogPk"
              :disabled="config.recorder.disableProvideCommentsWhenRecording"
            />
          </n-form-item>
          <n-form-item
            :class="{
              'form-item-disabled': config.recorder.disableProvideCommentsWhenRecording,
            }"
          >
            <template #label>
              <Tip
                text="在线人数原始报文"
                tip="写入「视频名_room_raw.jsonl」。人数消息约 0.6 秒一条（约 5700 条/小时），文件增长较快"
              ></Tip>
            </template>
            <n-switch
              v-model:value="config.recorder.rawLogRoom"
              :disabled="config.recorder.disableProvideCommentsWhenRecording"
            />
          </n-form-item>
          <n-form-item
            :class="{
              'form-item-disabled': config.recorder.disableProvideCommentsWhenRecording,
            }"
          >
            <template #label>
              <Tip
                text="贡献榜原始报文"
                tip="写入「视频名_rank_raw.jsonl」。约 2 秒一条（约 1800 条/小时）"
              ></Tip>
            </template>
            <n-switch
              v-model:value="config.recorder.rawLogRank"
              :disabled="config.recorder.disableProvideCommentsWhenRecording"
            />
          </n-form-item>
          <n-form-item
            :class="{
              'form-item-disabled': config.recorder.disableProvideCommentsWhenRecording,
            }"
          >
            <template #label>
              <Tip
                text="礼物原始报文"
                tip="写入「视频名_gift_raw.jsonl」。礼物是全场条数最多的消息，单行约 2 KB，单场可达数 MB"
              ></Tip>
            </template>
            <n-switch
              v-model:value="config.recorder.rawLogGift"
              :disabled="config.recorder.disableProvideCommentsWhenRecording"
            />
          </n-form-item>
        </n-tab-pane>
        <n-tab-pane class="tab-pane" name="xhs" tab="小红书" display-directive="show:lazy">
          <h3 style="margin-bottom: 10px">设置Cookie可自动监听，建议使用小号</h3>
          <n-form-item>
            <template #label>
              <Tip text="Cookie" tip="用于自动监听"></Tip>
            </template>
            <n-input
              v-model:value="config.recorder.xhs.cookie"
              type="password"
              show-password-on="click"
            />
            <n-button
              v-if="!isWeb"
              type="primary"
              style="margin-left: 10px"
              @click="xhsLogin"
              title="登录后退出即可获取cookie，小红书一个帐号只能登录一端"
              >登录</n-button
            >
          </n-form-item>

          <div class="divider"></div>
          <n-form-item>
            <template #label>
              <Tip
                :tip="textInfo.common.checkInterval.tip"
                :text="textInfo.common.checkInterval.text"
              ></Tip>
            </template>
            <n-input-number
              v-model:value="config.recorder.xhs.checkInterval"
              min="10"
              step="10"
              style="width: 220px"
              :placeholder="textInfo.common.checkInterval.placeholder"
            >
              <template #suffix>秒</template>
            </n-input-number>
          </n-form-item>
          <n-form-item>
            <template #label>
              <Tip
                :tip="textInfo.common.maxThreadCount.tip"
                :text="textInfo.common.maxThreadCount.text"
              ></Tip>
            </template>
            <n-input-number
              v-model:value="config.recorder.xhs.maxThreadCount"
              min="1"
              max="10"
              step="1"
              style="width: 220px"
              :placeholder="textInfo.common.maxThreadCount.placeholder"
            >
            </n-input-number>
          </n-form-item>
          <n-form-item>
            <template #label>
              <Tip :text="textInfo.common.waitTime.text" :tip="textInfo.common.waitTime.tip"></Tip>
            </template>
            <n-input-number
              v-model:value="config.recorder.xhs.waitTime"
              min="0"
              step="1"
              style="width: 220px"
              :placeholder="textInfo.common.waitTime.placeholder"
            >
              <template #suffix>毫秒</template>
            </n-input-number>
          </n-form-item>
        </n-tab-pane>
        <n-tab-pane class="tab-pane" name="tiktok" tab="TikTok" display-directive="show:lazy">
          <n-form-item>
            <template #label>
              <Tip text="画质" tip="使用 TikTok 原生画质标识选择直播流"></Tip>
            </template>
            <n-select
              v-model:value="config.recorder.tiktok.quality"
              :options="tiktokQualityOptions"
            />
          </n-form-item>
          <n-form-item>
            <template #label>
              <Tip text="流格式" tip="默认优先 FLV，其次 HLS"></Tip>
            </template>
            <n-select
              v-model:value="config.recorder.tiktok.formatName"
              :options="douyinStreamFormatOptions"
            />
          </n-form-item>
          <n-form-item>
            <template #label>
              <Tip text="流编码" tip="自动模式默认使用 AVC，也可优先或强制使用 HEVC"></Tip>
            </template>
            <n-select
              v-model:value="config.recorder.tiktok.codecName"
              :options="biliStreamCodecOptions"
            />
          </n-form-item>
          <n-form-item>
            <template #label>
              <Tip text="请求接口" tip="随机模式会在 web 接口和直播 html 解析之间随机选择"></Tip>
            </template>
            <n-select v-model:value="config.recorder.tiktok.api" :options="tiktokApiTypeOptions" />
          </n-form-item>
          <n-form-item>
            <template #label>
              <Tip text="Cookie" tip="遇到年龄限制或风控时可填写 TikTok Cookie"></Tip>
            </template>
            <n-input
              v-model:value="config.recorder.tiktok.cookie"
              type="password"
              show-password-on="click"
            />
          </n-form-item>
          <n-form-item>
            <template #label>
              <Tip text="代理" tip="用于请求和直播流录制，支持http代理"></Tip>
            </template>
            <n-input
              v-model:value="config.recorder.tiktok.proxy"
              placeholder="例如：http://127.0.0.1:7890"
              clearable
            />
          </n-form-item>

          <div class="divider"></div>
          <n-form-item>
            <template #label>
              <Tip
                :tip="textInfo.common.checkInterval.tip"
                :text="textInfo.common.checkInterval.text"
              ></Tip>
            </template>
            <n-input-number
              v-model:value="config.recorder.tiktok.checkInterval"
              min="10"
              step="10"
              style="width: 220px"
              :placeholder="textInfo.common.checkInterval.placeholder"
            >
              <template #suffix>秒</template>
            </n-input-number>
          </n-form-item>
          <n-form-item>
            <template #label>
              <Tip
                :tip="textInfo.common.maxThreadCount.tip"
                :text="textInfo.common.maxThreadCount.text"
              ></Tip>
            </template>
            <n-input-number
              v-model:value="config.recorder.tiktok.maxThreadCount"
              min="1"
              max="10"
              step="1"
              style="width: 220px"
              :placeholder="textInfo.common.maxThreadCount.placeholder"
            />
          </n-form-item>
          <n-form-item>
            <template #label>
              <Tip :text="textInfo.common.waitTime.text" :tip="textInfo.common.waitTime.tip"></Tip>
            </template>
            <n-input-number
              v-model:value="config.recorder.tiktok.waitTime"
              min="0"
              step="1"
              style="width: 220px"
              :placeholder="textInfo.common.waitTime.placeholder"
            >
              <template #suffix>毫秒</template>
            </n-input-number>
          </n-form-item>
        </n-tab-pane>
      </n-tabs>
    </n-form>
  </div>
</template>

<script setup lang="ts">
import { FolderOpenOutline } from "@vicons/ionicons5";
import { templateRef } from "@vueuse/core";
import { useBreakpoints } from "@renderer/hooks";
import { showDirectoryDialog } from "@renderer/utils/fileSystem";
import { useUserInfoStore, useDouyuUserStore } from "@renderer/stores";
import { useConfirm } from "@renderer/hooks";
import {
  biliQualityOptions,
  douyuQualityOptions,
  huyaQualityOptions,
  textInfo,
  biliStreamFormatOptions,
  biliStreamCodecOptions,
  douyinQualityOptions,
  douyuSourceOptions,
  videoFormatOptions,
  douyinStreamFormatOptions,
  huyaSourceOptions,
  recorderTypeOptions,
  recorderDebugLevelOptions,
  douyinApiTypeOptions,
  douyinCookieModeOptions,
  huyaApiTypeOptions,
  douyuStreamCodecOptions,
  douyuApiTypeOptions,
  tiktokApiTypeOptions,
  tiktokQualityOptions,
} from "@renderer/enums/recorder";

import type { AppConfig } from "@biliLive-tools/types";
import { describeUnknownNameRuleVars } from "@biliLive-tools/shared/nameRule.js";

const config = defineModel<AppConfig>("data", {
  default: () => {},
});
const emit = defineEmits<{
  (event: "login", platform: "bilibili" | "douyu"): void;
}>();
const { isMobile } = useBreakpoints();
const labelWidth = computed(() => {
  return isMobile.value ? "90px" : "145px";
});

const { userList } = storeToRefs(useUserInfoStore());
const { userList: douyuUserList } = storeToRefs(useDouyuUserStore());
const isWeb = computed(() => window.isWeb);

// 用于「基础设置」与平台页之间的守卫提示跳转；默认值与 n-tabs 原默认选中项一致
const activeTab = ref("common-setting");
const commentRecordItemRef = templateRef("commentRecordItemRef");
// 前置条件开关在「基础设置」页中部，只切页不滚动的话用户还得自己找
const gotoCommentRecordSetting = async () => {
  activeTab.value = "common-setting";
  await nextTick();
  const el = commentRecordItemRef.value?.$el as HTMLElement | undefined;
  el?.scrollIntoView({ behavior: "smooth", block: "center" });
};

// 礼物图片与送礼头像都来自礼物消息 —— 弹幕录制或「保存礼物」任一关闭都无从采集
const giftAssetsDisabled = computed(
  () =>
    config.value.recorder.disableProvideCommentsWhenRecording === true ||
    config.value.recorder.saveGiftDanma === false,
);
// 弹幕录制已关时不必再提示「保存礼物」：前置条件本身就不成立
const giftAssetsHintVisible = computed(
  () =>
    config.value.recorder.disableProvideCommentsWhenRecording !== true &&
    config.value.recorder.saveGiftDanma === false,
);
const giftDanmaItemRef = templateRef("giftDanmaItemRef");
const gotoGiftDanmaSetting = async () => {
  activeTab.value = "common-setting";
  await nextTick();
  const el = giftDanmaItemRef.value?.$el as HTMLElement | undefined;
  el?.scrollIntoView({ behavior: "smooth", block: "center" });
};

const selectFolder = async () => {
  let file: string | undefined = await showDirectoryDialog({
    defaultPath: config.value.recorder.savePath,
  });

  if (!file) return;
  config.value.recorder.savePath = file;
};
const titleList = ref([
  {
    value: "{platform}",
    label: "平台",
  },
  {
    value: "{channelId}",
    label: "房间号",
  },
  {
    value: "{remarks}",
    label: "备注名",
  },
  {
    value: "{owner}",
    label: "主播名",
  },
  {
    value: "{title}",
    label: "标题",
  },
  {
    value: "{year}",
    label: "年",
  },
  {
    value: "{month}",
    label: "月",
  },
  {
    value: "{date}",
    label: "日",
  },
  {
    value: "{hour}",
    label: "时",
  },
  {
    value: "{min}",
    label: "分",
  },
  {
    value: "{sec}",
    label: "秒",
  },
  {
    value: "{ms}",
    label: "毫秒",
  },
]);
const titleTip = computed(() => {
  const base = `<b>谨慎修改，可能会导致无法录制</b><br/>支持ejs引擎，更多参数见文档<br/>`;
  return titleList.value
    .map((item) => {
      return `${item.label}：${item.value}<br/>`;
    })
    .reduce((prev, cur) => prev + cur, base);
});

const titleInput = templateRef("titleInput");
const setTitleVar = async (value: string) => {
  if (!allowEdit.value) return;
  const input = titleInput.value?.inputElRef;
  if (input) {
    // 获取input光标位置
    const start = input.selectionStart ?? config.value.recorder.nameRule.length;
    const end = input.selectionEnd ?? config.value.recorder.nameRule.length;
    const oldValue = config.value.recorder.nameRule;
    config.value.recorder.nameRule = oldValue.slice(0, start) + value + oldValue.slice(end);
    // 设置光标位置
    input.focus();
    await nextTick();
    input.setSelectionRange(start + value.length, start + value.length);
  } else {
    config.value.recorder.nameRule += value;
  }
};

const confirm = useConfirm();
const allowEdit = ref(false);
watch(allowEdit, async (val) => {
  if (val) {
    const [status] = await confirm.warning({
      content: "修改前确保知道此项参数含义，文件名中至少存在时分秒，谨慎修改，可能会导致无法录制",
    });
    if (!status) {
      allowEdit.value = false;
    }
  }
});

const handleNameRuleBlur = async () => {
  if (config.value.recorder.nameRule.includes(":")) {
    const [status] = await confirm.warning({
      content: "你的文件命名规则中可能包含了冒号(:)，该符合无法作为文件名，是否替换为空格？",
    });
    if (!status) {
      return;
    }
    config.value.recorder.nameRule = config.value.recorder.nameRule.replaceAll(":", " ");
  }
};

// 变量名拼错不会在录制时报错：`{titel}` 会被原样写进目录名，`<%= titel %>` 则被 ejs
// 抛错后原文同样落进文件名。所以只能在输入时就提示出来。
const nameRuleTip = ref("");
watch(
  () => config.value?.recorder?.nameRule,
  (rule) => {
    nameRuleTip.value = describeUnknownNameRuleVars(rule ?? "");
  },
  { immediate: true },
);

const confirmCookieLoginRisk = async (platform: string, extraRisk?: string) => {
  const [status] = await confirm.warning({
    title: `${platform} 登录提示`,
    content: [
      "Cookie 会用于相关的 API 请求中。程序请求与浏览器内正常使用所发送的请求不完全一致，能通过分析请求日志识别出来。",
      "软件开发者不对账号发生的任何事情负责，包括并不限于被标记为机器人账号、无法参与各种抽奖和活动等。建议使用小号。",
      "如您知晓您的账号会因以上所列出来的部分原因所导致无法使用或权益受损等情况，并愿意承担由此所会带来的一系列后果，请继续以下的操作，软件开发者不会对您账号所发生的任何后果承担责任。",
      extraRisk,
    ]
      .filter(Boolean)
      .join("\n"),
    positiveText: "继续登录",
    negativeText: "取消",
  });
  return status;
};

const xhsLogin = async () => {
  const status = await confirmCookieLoginRisk(
    "小红书",
    "小红书一个帐号通常只能保持一端登录，继续后可能会影响你当前设备上的登录状态",
  );
  if (!status) return;

  const cookie = await window.api.cookie.xhsLogin();
  config.value.recorder.xhs.cookie = cookie;
};

const douyinLogin = async () => {
  const status = await confirmCookieLoginRisk("抖音");
  if (!status) return;

  const cookie = await window.api.cookie.douyinLogin();
  config.value.recorder.douyin.cookie = cookie;
};
</script>

<style scoped lang="less">
.item {
  display: flex;
}

.name-rule-tip {
  display: block;
  margin-top: 4px;
  font-size: 12px;
  line-height: 1.6;
  color: var(--error-color, #d03050);
}

.title-var {
  display: inline-block;
  margin-top: 4px;
  margin-right: 10px;
  padding: 4px 8px;
  border-radius: 5px;
  background-color: #f0f0f0;
  font-size: 12px;
  color: #666;
  cursor: pointer;
  margin-bottom: 10px;
  &:not(.disabled):hover {
    background-color: #e0e0e0;
  }
  &.disabled {
    cursor: not-allowed;
  }
}

h1,
h2,
h3 {
  margin: 0;
}

.tab-pane {
  padding: 12px 0 !important;
}
.tabs {
  :deep(.n-tabs-tab) {
    padding: 6px 0;
  }
}

.divider {
  height: 1px;
  background-color: var(--bg-hover);
  margin-bottom: 14px;
  margin-top: -10px;
}

// 开关因前置条件未满足而禁用时的说明，避免用户以为是故障
.disabled-hint {
  font-size: 12px;
  opacity: 0.75;
  padding-left: 2px;
  margin: 2px 0 8px;

  .goto-link {
    cursor: pointer;
    text-decoration: underline;
    text-underline-offset: 2px;

    &:hover {
      text-decoration-thickness: 2px;
    }
  }
}

// 禁用态连同 label 一起降透明度，否则会出现「标题清晰、开关点不动」的割裂感
.form-item-disabled {
  opacity: 0.5;
}
</style>
