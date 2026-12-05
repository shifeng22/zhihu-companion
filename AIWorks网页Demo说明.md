# 知乎阅读伴侣 · 网页交互演示

这是「知乎阅读伴侣」参赛作品的**网页交互演示**，用于让评委不安装桌面客户端也能理解产品的核心体验。

## 它演示什么

只演示一个记忆点：**AI 给出的每个结论，点一下就能回到原始评论核对。**

1. 页面左侧是一篇模拟知乎回答与 10 条示例评论，观点刻意分散；
2. 右侧面板预设三个问题，回答按立场分组，每条要点挂着引用角标；
3. 点击角标 `[n]`，页面滚动到第 n 条评论并以暖色描边高亮，同时浮出「原文依据」卡片；
4. 追问「有没有反对意见？」会只给反方证据，证明它不是只挑顺耳的结论。

## 与桌面版的关系

| | 网页演示 | 桌面客户端 |
| --- | --- | --- |
| 内容 | 人工撰写的固定示例 | 真实知乎回答、文章、评论区 |
| AI 回答 | 预置文案 | 通过知乎直答接口实时生成 |
| 引用定位 | 页面内滚动高亮 | 在真实知乎页面定位并高亮原评论 |
| 凭证 | 不含任何 API 凭证 | 由使用者自行配置或参赛测试包提供 |

**演示逻辑不连接真实知乎页面、不调用在线模型、不请求任何业务数据，也不含任何凭证或环境变量文件。** 页面所有评论与回答均为虚构示例，不代表任何真实用户观点。上传到知乎 AI Works 后，平台会在页面 head 注入一条站内统计脚本用于 iframe 展示统计，它属于平台能力，不属于演示逻辑。

## 本地预览

直接用浏览器打开 `aiworks-web-demo/index.html` 即可；也可在该目录启动任意静态文件服务后访问。页面无依赖、无构建步骤。

## 部署到知乎 AI Works

`aiworks-web-demo/` 是纯静态前端项目，已由 `zhihu-ai-works-deploy-helper` v1.2.2 生成完整部署输入，直接上传 `aiworks-web-demo/aiworks-web-demo.zip` 即可：

- 探测结果：`frontend-static` / `static-files`，计划状态 `review-required`，零 findings；
- `frontend.deploy.json`：`InstallCmd` 为空，`BuildCmd` 为 `npm run build:track`（只物化事件票证），`DeployCmd` 为 `tcb hosting deploy . /`；
- 纯静态分支不生成 `cloudbaserc.json`、`scf_bootstrap` 或任何后端运行时字段；
- 项目无需登录、无需环境变量、无需安装依赖；页面可被 iframe 内嵌，用于知乎站内预览。

生成物 `_tmp/` 中的部署计划、描述符、采集记录、Agent 身份声明与票证物化脚本均随包交付；`_tmp/.aiworks-collection/` 为本地辅助目录，不进入上传包。

**说明文件放在部署目录外**：平台的无构建静态目录只接受 HTML/CSS/JS/图片/字体等文件，`.md` 会被判为不安全路径并阻断探测，因此本说明不进入上传 ZIP。

## 文件说明

| 文件 | 作用 |
| --- | --- |
| `aiworks-web-demo/index.html` | 页面骨架（部署时由平台注入站内统计脚本） |
| `aiworks-web-demo/styles.css` | 视觉与响应式样式 |
| `aiworks-web-demo/data.js` | 固定示例内容（回答、评论、问答） |
| `aiworks-web-demo/app.js` | 渲染与引用定位交互 |
| `aiworks-web-demo/package.json` | 平台生成的票证物化构建入口 |
| `aiworks-web-demo/_tmp/` | 部署计划、描述符与采集记录 |
| `aiworks-web-demo/aiworks-web-demo.zip` | 最终上传包 |
| `AIWorks网页Demo说明.md` | 本说明（部署目录外，不进上传包） |

## 原创说明

本项目由参赛者单人独立制作，示例评论与问答文案均为人工撰写。桌面客户端为参赛主交付物，本网页演示是降低理解门槛的补充材料。
