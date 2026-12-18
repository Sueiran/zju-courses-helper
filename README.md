# 学在浙大视频防暂停 & 自动连播助手 (ZJU Video Helper)

修复浙江大学「学在浙大」（`courses.zju.edu.cn`）课程视频页面的三个常见体验问题：

1. **切出窗口自动暂停**：拦截课程页面在 `window` 上注册的 `blur` 自动暂停监听（`pause_when_leaving_window`），切换到其他应用或标签页时视频不再自动暂停，同时保留正常的手动暂停功能。
2. **播完不会自动切换下一个视频**：监听当前 `<video>` 的 `ended` 事件，先等待 `2.5s` 确保平台自身的异步进度上报（`POST /api/course/activities-read/<id>`）完成，再自动点击「下一个」并在新视频就绪后自动开始播放，支持跨章节连播直至最后一个视频。
3. **切换视频后倍速重置**：自动把你在播放器「倍速」菜单中选中的倍速（如 `1.25x`、`1.5x` 等）保存到 `localStorage`，切到下一个视频或刷新页面后自动恢复倍速，并同步更新播放器右下角的倍速显示。

> 说明：本脚本仅优化本地播放器交互体验，仅记忆你在播放器中选择的官方倍速，不突破平台倍速限制、不绕过进度条限制、不伪造学习进度请求。

## 文件结构

```text
.
├── chrome-extension/
│   ├── manifest.json          # Chrome / Edge Manifest V3 扩展配置
│   └── content.js             # 页面 MAIN world 注入脚本
└── zju-video-helper.user.js   # Tampermonkey / Violentmonkey 油猴脚本
```

## 使用方法

### 方式一：Chrome / Edge 扩展（推荐，无需油猴）

1. 下载本仓库 ZIP 并解压，或克隆到本地：
   ```bash
   git clone https://github.com/Sueiran/zju-courses-helper.git
   ```
2. 打开浏览器扩展管理页：`chrome://extensions`（Edge 为 `edge://extensions`）。
3. 开启右上角 **开发者模式**。
4. 点击 **加载已解压的扩展程序**，选择本仓库中的 `chrome-extension` 目录。
5. 刷新 `courses.zju.edu.cn` 课程视频页面即可生效。

### 方式二：Tampermonkey（油猴）脚本

1. 安装浏览器扩展 [Tampermonkey](https://www.tampermonkey.net/) 或 Violentmonkey。
2. 点击直链一键安装：[点击安装 zju-video-helper.user.js](https://raw.githubusercontent.com/Sueiran/zju-courses-helper/main/zju-video-helper.user.js)（或新建脚本手动粘贴 `zju-video-helper.user.js` 全部内容并保存）。
3. 刷新 `courses.zju.edu.cn` 课程视频页面即可生效。

### 方式三：浏览器控制台临时生效

在课程视频页面打开开发者工具控制台（macOS: `Cmd + Option + J`，Windows/Linux: `Ctrl + Shift + J`），直接粘贴 `chrome-extension/content.js` 全部内容回车即可（刷新页面后失效）。

## 注意事项

- 打开或刷新课程页面后，请先**手动点击一次播放**以获取浏览器的用户交互权限，之后自动切换到下一个视频时即可正常带声音连播。
- 仅在 `https://courses.zju.edu.cn/course/*/learning-activity*` 路径下生效。
