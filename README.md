# 影匣

本地跑的一套多环境浏览器管理系统：**环境隔离 + 代理绑定 + 内核级指纹 + 批量/同步 + 团队 + AdsPower 兼容 API**。
自带开源指纹内核，零第三方 npm 依赖（只要 Node 22+ 就能跑源码），数据全在自己电脑上，不经过任何云端。

当前版本：0.12.11

> 定位：不去卷「内核级对抗」本身，而是把 AdsPower 里真正值钱的几件事（环境库、代理绑定、批量操作、
> 窗口同步、团队与审计、Local API）做成自己的，内核用现成的开源项目 —— 将来要换内核，只改一个路径。

---

## 快速开始

**开发态**（用系统 Node 跑源码）：

```bash
npm start                 # 默认 http://127.0.0.1:50325/
```

换端口（PowerShell）：

```powershell
$env:PB_PORT = 50326; npm start
```

**绿色版**（发给别人用）：解压 → 双击 `FingerprintBrowser.exe`，界面直接嵌在软件窗口里，
不弹浏览器、不用装 Node、不用装运行库。

首次使用：

1. 「代理」页加一条代理（`socks5://user:pass@host:port`、`http://...`、`1.2.3.4:8080:user:pass` 都认），点「检测」看出口 IP 和归属；
2. 「环境」页新建环境 → 选系统画像、绑代理 → 点「按 IP 对齐时区」；
3. 回列表点「启动」，会弹出一个独立浏览器窗口（默认就用自带指纹内核）；
4. 「指纹」页可以看到这个浏览器**真实报出来**的值，和画像逐项对照。

---

## 代理：从云枢一键提取

「代理」页顶部有「从云枢提取代理」：填 Key、数量、可选国家，点一下就把一批代理直接加进列表。

走的是云枢的提取接口（[文档](https://ip.zyxinxi.com/docs)）：

```
GET https://ip.zyxinxi.com/api/extract?key=KEY&num=10&country=us&format=txt
→ ip.zyxinxi.com:18080:KEY-country-us-session-a1b2c3d4:x
```

- 每条结果**带独立会话**，出口 IP 固定，正好一个环境一条，互不影响；
- 回来的 `host:port:user:pass` 我们的代理解析器直接认，绑到环境上就能用；
- 自动命名为「云枢 US 01 / 02 …」（多次提取接着编号），地区按国家代码填好，启动时能参与「按出口国家对齐时区」；
- **Key 不用每台电脑配一次**：取用顺序是 ①本机管理员手填并保存的 Key → ②用平台账号（survey-hub）登录后，直接问平台要（平台按管理员配的那把下发）→ ③上述都没有时问营销站网关兜底。所以换电脑只要用平台账号登录影匣，打开代理页就能直接提取，**不需要管理员、也不需要在界面里填 Key**；
- 界面会按「能不能取到 Key」给不同提示：取不到时写明「请用平台账号登录」，取到了就显示「已按平台账号自动取到 Key」；
- 提取失败会**留在页面上**（不是两秒就消失的 toast），同时记一条 `proxy_extract_fail` 到日志；
- 数量 1–100；不填国家默认美国；
- 代理列表里显示成 `ip.zyxinxi.com:18080:***:***`，不会把 Key 露在界面上；
- **批量删除**：列表左侧勾选（支持全选）→「批量删除」；删除后绑过它的环境会自动解绑，不会带着死代理启动；
- 错误码直接翻译成人话：407 Key 无效 / 403 过期 / 429 流量用尽 / 502 上游不可用。

> 提取走的是**本机网络**（不是环境代理），所以本机要能访问 `ip.zyxinxi.com`。

---

## 能力清单

| 能力 | 状态 | 说明 |
|---|---|---|
| 环境隔离 | ✅ | 每个环境一个独立 `user-data-dir`，Cookie/缓存/扩展互不干扰 |
| 代理绑定 | ✅ | HTTP/SOCKS5 + 账密；本地端口转发，账密不进命令行，DNS 在代理端解析 |
| 代理提取 | ✅ | 从云枢（ip.zyxinxi.com）按国家批量提取带独立会话的代理，一键入库 |
| 内核级指纹 | ✅ | 随包 fingerprint-chromium 148，`--fingerprint=<seed>` 驱动全套 |
| 注入兜底 | ✅ | canvas `measureText`、自动填表、应用脚本、DevTools 拦截 |
| 启动守卫 | ✅ | 没绑代理直接拒绝启动；时区/语言按出口国家自动对齐，**时区再精确到出口城市** |
| 实时指纹 | ✅ | 「指纹」页 + 每个窗口自带的环境指纹页（顶部大卡片显示出口 IP / 地区 / 邮编） |
| 批量创建 | ✅ | 一次最多 200 个，可轮流分配代理、按 IP 对齐 |
| 批量启动/停止/删除 | ✅ | 表格勾选；启动限并发 2 |
| 排列窗口 | ✅ | 网格铺满屏幕，`Ctrl+Alt+Z` |
| 同步操作 | ✅ | 页面点击/键盘 + 地址栏跳转 + 新标签 + 模态弹窗；`Ctrl+Alt+S` |
| 账号 / 团队 | ✅ | scrypt 存密码，token 7 天，操作进审计日志 |
| 脚本 | ✅ | 注入到每个页面的 JS（不是浏览器扩展），跨环境生效 |
| 插件中心 | ✅ | 真正的 Chrome 扩展：商店 ID / CRX / ZIP 安装，启动时装进每个环境 |
| 整页翻译 | ✅ | 一键把当前页翻成中文（双语对照/替换），**服务端发请求，CSP 站点也能用** |
| 自动填账号密码 | ✅ | 环境级，AES-256-GCM 加密存储，只在指定站点生效 |
| 平台对接 | ✅ | 用 survey-hub 账号登录本软件，并从平台批量开户直接建环境 |
| AdsPower 兼容 API | ✅ | `/api/v1/browser/*`，端口同为 50325，老脚本改个端口就能接 |
| 云端同步 | ⬜ | 现在靠整个 `data/` 目录备份 |
| macOS / Linux 宿主 | ⬜ | 启动器是 C# WinForms，只有 Windows |

---

## 指纹：三层，各管一段

| 层 | 做什么 | 谁负责 | 强度 |
|---|---|---|---|
| **内核级** | UA、平台、CPU/内存、时区、语言、字体、WebGL、Canvas 图像、Audio、ClientRects | fingerprint-chromium（C++ 补丁） | 高，页面里看不到覆盖痕迹 |
| **注入级** | canvas `measureText` 兜底、自动填表、应用脚本、DevTools 拦截 | 我们（CDP 注入） | 中，`toString` 已伪装成 native |
| **网络层** | 代理转发、WebRTC 防泄漏、时区/语言按出口国家对齐 | 我们（Node） | 高 |

### 内核级：一个种子驱动全套

| 我们的字段 | 内核开关 |
|---|---|
| `seed` | `--fingerprint=<seed>`（UA / 字体 / Canvas / Audio / ClientRects / WebGL 全由它派生） |
| `os_family` | `--fingerprint-platform=windows\|macos\|linux` + `--fingerprint-platform-version` |
| — | `--fingerprint-brand=Chrome`（内核默认报 Chromium，改掉更像真实用户） |
| `hardware.cores` | `--fingerprint-hardware-concurrency` |
| `timezone` | `--timezone` |
| `lang` | `--lang` / `--accept-lang` |
| 代理 | `--proxy-server=127.0.0.1:<本地转发端口>`（内核不支持代理账密，由转发器补上） |

同一个 seed 永远得到同一套指纹（真机指纹是稳定的，每次刷新都变的噪声比不伪装更可疑）。

### 注入级：只补内核补不了的那部分

| 项 | 为什么还要 JS |
|---|---|
| `measureText` | 内核开启 canvas 伪装后，文字度量会返回接近 0 的值（见下），用隐藏 span + `getBoundingClientRect` 兜底 |
| 自动填表 | 平台账号密码按 hostname 匹配，只在保存的那个站点填 |
| 应用脚本 | 内核关掉了扩展安装入口，应用改成注入脚本 |
| DevTools 拦截 | 站点用 `debugger;` 反调试，误开 F12 会让页面卡死 |

### 明确做不到的

- 注入层终究是 JS：理论上可被 `Function.prototype.toString`、属性描述符等手法识别（我们已做 native 伪装，但不是 C++ 级）；
- **CDP 全程常开**（`--remote-debugging-port=0` 且一直 attach）：DataDome / Verisoul 这类可以通过 `Runtime.enable` 的副作用探测；
- TLS / JA3 指纹没有动 —— 这反而是对的：跟随内核真实值，比伪造更一致；
- 字体列表是「内核过滤」而不是「本机安装」：往系统里拷字体不会改变它暴露什么。

---

## 内核：为什么是 148，不是 150

随包内核是 [fingerprint-chromium](https://github.com/adryfish/fingerprint-chromium)（BSD-3），
当前 **148.0.7778.215**，`kernel/BUILD_INFO.json` 记录版本与能力标记，旧版 150 备份在 `kernel-150-bak/`。

**150 的 canvas 补丁有已知回归**（上游 issue [#94](https://github.com/adryfish/fingerprint-chromium/issues/94)、
[#104](https://github.com/adryfish/fingerprint-chromium/issues/104)、[#112](https://github.com/adryfish/fingerprint-chromium/issues/112)，
根因见 PR [#109](https://github.com/adryfish/fingerprint-chromium/pull/109)）：开 canvas 伪装后
`getImageData` / `toDataURL` / WebGL `readPixels` 会让渲染进程崩溃或死锁，`measureText` 也会坏。
148 上不崩，canvas 图像噪声按 seed 正常区分，所以降回 148。

### canvas 的两种策略（互斥，避免噪声叠加）

| 情形 | 内核 canvas 伪装 | JS 层 | 结果 |
|---|---|---|---|
| 随包 148（`BUILD_INFO.json` 里 `canvasSpoof: true`） | **开**（内核级图像噪声） | 只补 `measureText` | 不同 seed 哈希不同，页面里没有 JS 补丁痕迹 |
| 150 / 外部内核 / 没有能力标记 | 关（`--disable-spoofing=canvas`） | 补 `getImageData` | 兼容旧行为，canvas 指纹靠 JS |

判断只看**我们自己的内核路径**（`kernel/` 下），换外部内核不会误判。

### 字体：跨系统画像默认关掉字体伪装

实测结论（`tools/probe-fonts.js`）：

- 内核的字体伪装是**排他**的 —— 它把 SimSun / 微软雅黑 / Arial 全隐藏，只留 macOS 那套字体名；
- canvas 有独立的字形兜底，所以能画出汉字（墨迹密度 0.262）；**DOM 没有兜底**，本机没装 PingFang SC 时页面里的中文就是方块；
- 所以 Windows 宿主 + macOS/Linux 画像时，默认加 `--disable-spoofing=font`（否则中文全变方块）。
  代价是这台「假 Mac」会报出 Windows 字体，属于已知矛盾。

开关：`kernel.font_spoof_crossos`（设置 → 行为，默认不勾）。本机真的装了 macOS 中文字体后才建议打开。
**最稳的做法是 Windows 宿主就用 win10/win11 画像**，字体列表本来就匹配。

### 反 CDP 补丁（这个内核特有的两个坑）

1. `Runtime.enable` / `Runtime.evaluate` 会**挂住直到页面完成一次导航** → 启动后先导航一次首个标签页；
2. `Target.setAutoAttach` 会**吞掉新窗口的导航**（点问卷弹窗永远停在 `about:blank`）→ 改成
   `Target.setDiscoverTargets` + 收到 `targetCreated` 后手动 `attachToTarget`。

### 许可

内核 BSD-3，允许商用、闭源分发，但必须保留版权与许可证正文：见 `kernel/LICENSE` 与
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。我们**没有修改内核二进制**，只通过命令行参数和运行时注入影响行为。

---

## 启动守卫：先保证出口可信

指纹再像，只要「出口 IP 的国家」和「时区/语言」对不上，就是最典型的高危画像
（美国问卷 + `Asia/Shanghai` + `zh-CN`）。所以启动前先过一道：

| 情况 | 行为 |
|---|---|
| 没绑代理 | **拒绝启动**，说明原因；整机走全局 VPN 的可在设置里关掉这条 |
| 有代理、出口国家已知、时区/语言不符 | **自动对齐并写回环境**（保证下次启动还一样），记一条 `align_geo` 审计 |
| 出口时区与环境的时区不同（同一国家的不同城市，如美国 Chicago / New York） | **再按出口时区对齐一次**，记一条 `align_tz` 审计 |
| 有代理但没测过（region 为空） | 放行，但在环境的问题列表里挂一条提醒 |
| 关掉「必须代理」且本机能查到出口 | 按**本机出口**校准，而不是无脑用上海时区 |

设置项：`launch.require_proxy`、`launch.align_geo`（国家/语言）、`launch.align_tz`（精确到城市），默认都开。

**出口时区从哪来**：代理检测 / 环境指纹页查到后写回代理记录（`proxy.tz`），启动时直接读，
所以不会给每次启动增加一次地理查询。第一次打开某个环境时还没有这个值，会先按国家对齐，
等指纹页查到真实时区后，**下次启动自动改成出口时区**。

> 轮换型 ISP 代理的出口城市会变（今天 Chicago、明天 New Jersey），时区也会跟着变。
> 这是「让浏览器跟着当前出口走」的代价：要么接受时区变化，要么换固定城市的代理。
> 想自己控制就关掉 `launch.align_tz`。

---

## 环境指纹页（每个窗口自带）

每个环境启动时会额外开一个「环境指纹」标签页（设置项 `ui.fp_tab` 可关），
一屏看完**这个浏览器现在到底是谁**：

```
当前出口 · 代理 IP                        [与代理记录一致] [ip-api 标记：机房/代理]
104.28.12.34
┌──────────────┬──────────┬───────────────┬──────────────────┐
│ 地区          │ 邮编      │ 运营商         │ 出口时区          │
│ 美国 · CA · SF │ 94119    │ AT&T Services │ America/Los_Angeles │
└──────────────┴──────────┴───────────────┴──────────────────┘
```

**数据怎么来的**：页面调本机接口 `GET /api/fp/egress?env=<环境名>`，服务端**走这条环境的代理**
实时查询（和浏览器同一个出口），所以显示的是「真实出口」，不是配置里抄的值。三个细节：

- 同一代理 **5 分钟内复用**结果，批量开 20 个环境不会把地理接口打爆；
- 查完会把地区/城市/邮编/ISP **写回代理记录**，代理列表里那几列也跟着更新；
- 代理不通时退回代理记录里的值，并明确标注「实时查询失败：…」，不会假装查到了。

**三个徽标**：与代理记录一致 / 不符（轮换型代理的出口会变，属正常）、
`ip-api` 的机房标记（第三方标记，仅供参考）、出口时区与本环境是否一致（这条最该是绿的）。
时区不一致时卡片里会直接给一句话：**重启这个环境就会自动改成出口时区**。

下面才是指纹明细：UA / UA-CH / 语言 / 时区 / `Date.toString` / 硬件 / 屏幕 / WebGL / Canvas /
Audio / 字体。点「复制为文本」会把出口信息和指纹一起复制走。

> 这个接口只返回地理信息（不含代理账号密码），且只对本机 `127.0.0.1` 开放、免登录。

---

## 脚本接入：兼容 AdsPower 的 Local API

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/v1/browser/start?user_id=<环境ID>` | 启动并返回 `ws.puppeteer` / `debug_port` |
| GET | `/api/v1/browser/stop?user_id=<环境ID>` | 停止 |
| GET | `/api/v1/browser/status?user_id=<环境ID>` | 状态 |
| GET | `/api/v1/browser/list?page=1&page_size=50` | 环境列表 |
| GET | `/api/v1/browser/active` | 正在运行的环境 |
| POST | `/api/v1/browser/create` | 创建环境 |
| POST | `/api/v1/browser/delete` | 删除环境 |
| GET | `/api/fp/egress?env=<环境名或ID>` | 当前出口 IP / 地区 / 邮编（环境指纹页用，免登录、只读地理信息） |
| POST | `/api/envs/:id/translate` | 把该环境里打开的网页翻成中文（body: `{mode?}`） |
| POST | `/api/envs/:id/translate/restore` | 还原原文 |
| GET | `/api/extensions` | 已装插件列表 |
| POST | `/api/extensions/store` | 从 Chrome 商店安装（body: `{id}`） |
| POST | `/api/extensions/upload` | 上传 CRX/ZIP 安装（body: `{name, data:base64}`） |
| POST | `/api/extensions/:id/toggle` | 启用/关闭 |
| DELETE | `/api/extensions/:id` | 删除 |
| GET | `/api/status` | 健康检查（启动器用，免鉴权） |

返回格式与 AdsPower 一致：`{ code: 0, msg: "success", data: {...} }`。

```js
// Playwright（Node）
const r = await fetch('http://127.0.0.1:50325/api/v1/browser/start?user_id=' + ENV_ID);
const { data } = await r.json();
const browser = await chromium.connectOverCDP(data.ws.puppeteer);
const page = browser.contexts()[0].pages()[0] || await browser.contexts()[0].newPage();
await page.goto('https://example.com');
// 注意：不要 browser.close()，那会把用户的窗口关掉
await fetch('http://127.0.0.1:50325/api/v1/browser/stop?user_id=' + ENV_ID);
```

Puppeteer 用 `puppeteer.connect({ browserWSEndpoint: data.ws.puppeteer })`；
Selenium 用 `opts.debugger_address = data.debug_port`。

> 除 `/api/status` 和登录接口外，其余接口都要求鉴权（`X-Token` 头或 Cookie）。
> 启动器与全局快捷键用的是 `data/service.token` 里的本机服务令牌。

---

## 与 survey-hub 平台对接

本软件可以直接用 **survey-hub（答题平台）的账号登录**，并把「批量开户」接进来，省掉手工建环境的环节。

| 接口 | 用途 |
|---|---|
| `POST /api/auth/login` | 平台账号登录（会话 Cookie 名 `survey_session`） |
| `POST /api/users/batches` | 批量开户：`usernamePrefix` + `startId`/`endId` + `password` + `email` |

### 登录

先试本机账号；本机没有这个账号、或密码不匹配时，用同一组账号密码去平台登录。平台登录成功后：

- 本地建一个镜像账号（角色：成员），以后只能通过平台登录；
- 平台会话 Cookie **加密存本地**，后续调开户接口直接用。

登录页会显示当前身份（本机 / 平台），不是平台账号时「从平台开户」会提前拦住。

### 批量开户

环境页「☁ 从平台开户」：填账号前缀、起止号、统一密码、邮箱，可选代理分配方式与「按 IP 对齐」。

- **代理分配**三选一：
  - **自动从云枢提取（默认）**：按「结束号 − 起始号 + 1」自动提取等量代理，**一个环境一条**；
  - 不分配（直连）；
  - 用现有代理轮流分配；
- 自动提取是**先提代理、再开户**：提取失败就直接返回，不会开出一堆没有代理的环境；
  条数不够时会在返回里提示「只提取到 N 条，后面的环境不带代理」；
- 自动提取按 100 条一批拉（接口单次上限），500 个账号也就 5 次请求；
- 平台返回**失败清单**，不在清单里的就是开成功的，逐个建成环境（环境名 = 账号，自动带账号/密码/登录页）；
- 编号补零宽度跟平台一致，按**结束号位数**：`1~10` → `sh01…sh10`，`1~100` → `sh001…sh100`；
- 单批最多 500 个；邮箱是平台必填项，默认预填当前登录账号；
- 开户后可以顺手「启动 + 排列窗口」，一条龙。

> 注意：真的会在平台上开出账号，测试请用完删掉。
> 设置项：`survey.base`（平台地址，默认 `https://zyxinxi.com`）、`survey.login_url`。

---

## 窗口排列与同步

### 排列窗口

工具条「▦ 排列窗口」或 `Ctrl+Alt+Z`：把所有运行中的窗口按网格铺满屏幕（自动算行列，接近方阵）。
走 CDP 的 `Browser.setWindowBounds`，不依赖 Win32 句柄。批量启动完成后可以自动排列（设置里可关）。

### 同步操作

选一个**主控** + 若干**目标**，主控的动作复制到目标。`Ctrl+Alt+S` 快速开关。

| 会同步 | 不会同步 |
|---|---|
| 页面内鼠标点击 / 移动 / 滚轮 | 文件选择框里选的文件（各窗口要各自选） |
| 页面内键盘输入 | 拖动标签、右键菜单、浏览器菜单 |
| 地址栏回车后的跳转（行为级复制） | 地址栏里逐字输入的中间过程 |
| 新开标签（行为级复制） | 跨域 iframe 内部的点击可能漏 |
| **模态弹窗的「确定/取消」选择** | |

**两条通道并行**：

1. 页面内输入走 CDP `Input.dispatch*`（生成可信事件），窗口大小不一致时按视口比例换算坐标；
2. 浏览器自身界面（地址栏、标签栏、菜单）的点击由 `SyncAgent.exe` 用 Win32 消息转发，
   所以**整个浏览器窗口**都能同步，不只是页面区域。

**新标签的同步方式（v0.9.22 修正）**：
- 主控里 `window.open` / `target=_blank` 打开新标签时，先等这个标签真的导航出 http(s) 地址，
  再让目标窗口**用同一个地址** `Target.createTarget`，不再先开 `about:blank` 再跳
  —— 以前目标窗口会出现一张空白页，就是这个「先开空白再等跳转」的时序问题；
- 目标窗口里的标签跳转只用来记录它「当前在哪」，不会被当成同步信号反向拽回主控，
  也不会把目标窗口里一堆无关标签一起拖过去来回跳；
- 启动参数里有 `--disable-popup-window`：同步场景下新链接统一开成标签页而不是独立窗口，
  否则 `window.open` 弹出来的窗口 SyncAgent 抓不到，也复制不过去。

**输入框「输入完再放」（v0.9.23）**：

- 以前在输入框里每敲一个字就实时 `dispatchKeyEvent` 到所有目标窗口，多个窗口抢焦点、
  输入到一半被别的窗口截走，字就丢了；
- 现在主控在输入框里打字时**先攒着**，等「点击别处 / 失焦 / 回车 / 切到另一个框」时，
  把整段文字一次性写进目标窗口的同一个输入框（`inputs` 赋值 + 派发 input/change 事件，不受焦点和时序影响）；
- 输入框里只保留「退格 / 方向键 / 回车 / 组合键」的实时同步；普通字母、拼音、粘贴都走整段；
- 目标窗口里某个控件一时找不到（还没渲染出来）时，文字先记着，下一次点进那个框时补上。

**点击按元素定位（v0.9.23）**：

- 主控点击时，把被点元素的描述（标签路径 / id / name / placeholder / aria-label）一起传过去；
- 目标窗口先按这些描述找「同一个控件」，找到就点它的中心，找不到再回落到主控的原始坐标；
- 好处：两边的广告位高度、滚动位置有细微差别时，也不会点偏到别的按钮上。

**整窗边框**：`SyncAgent.exe` 给主控窗口盖一层 2px 描边（点击穿透），一眼看出谁是主控。

**兜底**：某个窗口的模态弹窗没被同步关掉时（页面被阻塞，后续同步都会卡住），
点同步面板里的「关闭所有弹窗」（`POST /api/sync/dismiss`）。

**自动断开**：关闭/停止任一参与同步的环境，同步会自动断开，界面不会残留「同步中」。

---

## 账号、团队与脚本

**账号**：**没有内置 admin 了**。管理员身份由「管理员账号名单」决定（设置 → 平台对接）：

- 名单里的用户名登录后就是**管理员**，其他账号一律普通成员；
- 名单只存在本机设置里，代码和安装包里不带任何默认账号；
- 名单为空、库里也还没有管理员时，**第一个登录的账号自动成为管理员**（新装即用，不用先配名单）；
- 名单在每次登录时生效，所以改名单不用重启，下次登录就按新名单算；
- 平台账号（survey-hub）登录会自动建本地镜像账号，密码随机，只能走平台登录；
- 密码 scrypt 加盐存储，登录拿 token（7 天），操作全部进审计日志。

> 老库里如果还留着从没改过密码的老 `admin` 账号，升级启动时会自动删掉（默认密码是安全隐患）。
> 名单为空时不做任何降级，避免把自己锁在外面。

**团队**：管理员可添加成员（管理员 / 成员）、改密码、删成员；同一数据目录下共享全部环境，
日志里记录每个操作是谁做的。

**脚本（原来的「应用中心」）**：这版内核（ungoogled Chromium）出于隐私考虑关闭了扩展安装入口，
`--load-extension`、外部扩展（External Extensions + CRX）三条路实测都无效。所以「脚本」= 一段注入到
每个页面执行的 JS，天然跨环境生效，不用安装。

内置两个：**页面暗色模式**、**划词翻译**（英→中、中→英，**Google 翻译优先**，失败自动切 MyMemory）。
注入引擎处理了两个坑：`document_start` 时 `documentElement` 可能没就绪；同一页面可能被注入多次
（导航 + 重新加载）。启用/关闭后需要**重启环境**才生效。

> **划词翻译在部分站点上用不了**：这类脚本是在页面里发请求的，站点如果下发了严格的 CSP
> （`connect-src` 不含外域，比如 `zyxinxi.com` 的 `default-src 'self'`），浏览器会直接拦掉，
> Google 也一样——这不是网络问题。遇到这种情况，提示框里会写明「此站点禁止页面内请求（CSP）」，
> 并给一个「在 Google 翻译中打开」的链接（导航不受 `connect-src` 限制）。

---

## 插件中心（真正的 Chrome 扩展）

脚本是注入的 JS，插件是**真的扩展**——能装 Google 翻译这种官方插件，页面翻译、右键菜单、扩展自己的 UI 全都有。

### 为什么能装（关键实现）

这版内核（ungoogled Chromium）把常规入口都关了：`--load-extension` 无效、外部扩展（注册表 + CRX）无效、
Chrome 原生翻译在编译期被裁掉（`chrome://translate-internals` 还在，但工具栏图标是「翻译不可用」）。

但 Chrome 从 126 起给自动化留了 `Extensions` 这个 CDP 域，**只在 pipe 通道上暴露**（WebSocket 上会报
`Method not available`）。所以：

```
启动参数：--enable-unsafe-extension-debugging --remote-debugging-pipe --remote-debugging-port=0
pipe 调用：Extensions.loadUnpacked { path: "data/extensions/<id>" }  →  返回扩展 ID
```

pipe 只用来装插件，其余 CDP 命令照旧走 WebSocket——Playwright / Puppeteer / AdsPower 兼容接口完全不受影响。

### 怎么装

「插件」页三种来源：

| 来源 | 说明 |
|---|---|
| **Chrome 商店 ID / 链接** | 填 `aapbdbdomjkkjkaonfhkkikfgjllcleb`（谷歌翻译）之类，运行时从商店下载 CRX 并解包（走本机网络） |
| **上传 CRX** | 从商店下载的安装包，直接传上来 |
| **上传 ZIP** | 解包后的扩展目录（根目录要有 `manifest.json`） |

装好的插件解包在 `data/extensions/<id>/`，数据库里记名称、版本、来源、大小。

### 生效方式

- 启用的插件在**每个环境启动时**装进去（对全部环境生效，和 AdsPower 的「团队应用」一样）；
- 必须在首个导航之前装，否则 content script 不会注入到当前页面；
- **已经开着的环境要重启一次**才装得上；
- 装好后在环境里点工具栏的扩展图标（拼图）操作，比如谷歌翻译 → 翻译此页 / 右键翻译。

### 限制（都实测过）

1. **会话级**：解包加载的扩展不会写进 profile，重启浏览器就没了 —— 所以每次启动都重新装一次（几毫秒）；
2. **pipe 必须保活**：node 进程退出、pipe 关闭，浏览器会跟着退出。所以装了插件的环境，服务重启时浏览器也会关（和现在停服务杀浏览器的行为一致）；
3. **扩展 ID 与商店不同**：解包加载按路径算 ID（同一份插件在不同环境里 ID 也不同），功能不受影响，但依赖 ID 的授权类插件可能有问题；
4. **合规**：插件是第三方软件，建议**运行时从商店下载**，不要随安装包分发（和 AdsPower 一样）；
5. **指纹面**：插件会在页面里跑 content script、改 DOM，严格的风控站能看出「装了扩展」。按需开启，默认不装。

### 全局快捷键

| 快捷键 | 作用 |
|---|---|
| `Ctrl + Alt + Z` | 排列窗口（铺成网格） |
| `Ctrl + Alt + S` | 开启 / 停止同步 |
| `Ctrl + Alt + A` | 翻译**当前窗口**所属的环境（再按一次还原原文） |

快捷键由绿色版启动器注册（`RegisterHotKey`），**焦点在浏览器窗口里也能按**；
界面顶部一直显示这三个键位。翻译键会把「前台窗口的进程号」发给服务端，服务端按
进程命令行里的 profile 目录反查是哪个环境——所以多开时也是精确的那一个。

---

## 整页翻译（服务端驱动，CSP 站点也能用）

环境列表里运行中的环境点「**译中文**」→ 当前页变中文；按钮随即变成「**还原原文**」，再点一次就还原。
刷新界面也不会丢状态：前端会向 `GET /api/envs/:id/translate/status` 探测页面里还有没有译文。

### 为什么不用页面里的 fetch

划词翻译那类注入脚本是在**页面里**发请求的，站点只要下发了 `connect-src` 限制（`zyxinxi.com` 就是
`default-src 'self'`），浏览器会直接拦掉——0ms 就 `Failed to fetch`，Google 也一样。

所以整页翻译改成**服务端驱动**：

```
服务端 CDP 读页面文本 → 服务端调 Google 翻译 → 服务端把译文写回页面
```

请求根本不经过页面，CSP 管不着；写回用的是 `Runtime.evaluate`，也不受 CSP 限制。

### 实现要点

| 环节 | 做法 |
|---|---|
| 收集 | TreeWalker 遍历可见文本节点，跳过 `script/style/code/pre/textarea/input`、已有译文、纯数字符号 |
| 分批 | `translate_a/t` 的 **POST** 一次带 60 条（GET 会撞 URL 长度限制），长文本单条走 `translate_a/single` |
| 写回 | **直接替换**（默认）：逐节点替换成中文，保留原有排版和链接；**双语对照**：按块聚合，整段译文插在段落后 |
| 缓存 | 按原文哈希缓存，来回切页面/重复点击不重复请求 |
| 限流 | 串行请求 + 120ms 间隔（并发 3 个就会 429，实测） |
| 上限 | 单页 800 处 / 10 万字符；超出的再点一次会接着翻 |

实测：英文维基首页 705 处、**2.8 秒**；GitHub 首页（CSP 很严）373 处正常；中文页面自动跳过。

### 自动翻译

设置 → 整页翻译：

- **显示方式**：直接替换（默认，版面干净）/ 双语对照（要对照原文时用）；
- **自动翻译**：关闭（默认）/ 只翻白名单里的站点；
- **白名单**：每行一个域名，支持子域匹配，页面加载完成后自动翻一次。

> 答题/表单类站点**不要**加进白名单：翻译会改 DOM，可能影响页面脚本读取和提交校验。

---

## 自检与诊断工具

```bash
# 指纹自检：拉起环境 → 读页面真实取值 → 逐项对照
node tools/selftest.js <环境ID>
node tools/selftest.js --all

# 指纹诊断：打印页面里到底能看到什么 + 列出未伪装项
node tools/inspect.js <环境ID>
node tools/inspect.js --new

# 代理转发自测（自带假代理，不依赖外网）
node tools/test-proxy.js
```

| 工具 | 用途 |
|---|---|
| `tools/probe-fonts.js` | 字体行为探针（无头，页面自己上报，绕开反 CDP 补丁） |
| `tools/probe-canvas.js` | canvas 死锁定位（逐步骤上报，能定位卡在哪个调用） |
| `tools/verify-canvas-layer.js` | canvas 方案验收：不崩、同 seed 一致、不同 seed 区分、`measureText` 兜底 |
| `tools/verify-launch-guard.js` | 启动守卫隔离验证（临时数据目录 + 打桩 `spawn`，不会真开浏览器） |
| `tools/diag-entry.js` | 入口失败诊断：带代理拉起内核，用 CDP 抓网络与控制台，打出失败请求和响应体 |
| `tools/build.js` | 构建 / 打包（见下） |
| `tools/zip.js` | 零依赖 zip 写入器（UTF-8 文件名，中文名不会乱码） |

**建议每次换内核后跑一遍** `selftest` + `verify-canvas-layer` + `probe-fonts`。

---

## 目录结构

```
server.js              入口：静态页 + API
lib/db.js              SQLite 数据层（node:sqlite），环境/代理/用户/脚本/插件/审计/设置
lib/proxy.js           代理转发（HTTP CONNECT / SOCKS5 账密 / 远端 DNS）
lib/fp.js              画像生成 + 注入脚本 + 一致性校验
lib/cdp.js             极简 CDP 客户端（Node 内置 WebSocket）
lib/launcher.js        启动器：目录、代理、参数、CDP 注入、出口守卫、进程生命周期
lib/sync.js            同步操作（页面级 CDP + SyncAgent 整窗）
lib/windows.js         窗口排列（Browser.setWindowBounds）
lib/live.js            实时指纹：连上运行中的浏览器读真实值
lib/survey.js          survey-hub 对接（登录 / 批量开户）
lib/extensions.js      插件仓库：商店下载 / CRX 解包 / 目录管理
lib/zipread.js         零依赖 zip/CRX 读取（装插件用）
lib/api.js             自有接口 + AdsPower 兼容接口
public/                管理界面（原生 JS，无构建）
build/Launcher.cs      绿色版启动器（WebView2 内嵌 + 全局热键 + 看门狗）
build/SyncAgent.cs     同步时给主控窗口画边框的小工具
build/使用说明.txt      随包说明的模板（构建时注入版本号）
tools/                 自检、诊断、构建脚本
kernel/                指纹内核（随包分发）
data/                  运行数据（自动创建，整个目录拷走就是备份）
  app.db               环境/代理/用户/脚本/插件/审计
  profiles/<env_id>/   每个环境的浏览器配置（Cookie 都在这）
  fingerprints/<id>.json  指纹画像快照
  extensions/<id>/     插件（解包后的扩展目录）
```

---

## 构建与打包

发布只有一个出口：`dist/FingerprintBrowser` → `dist/影匣-v<版本>-绿色版.zip`。
全部由脚本完成，不要再手工拷文件（历史上手工同步漏过文件，也误删过数据目录）。

```bash
node tools/build.js version 0.7.8   # 升版本（package.json / lib/api.js / README 的「当前版本」行）
node tools/build.js sync            # 源码 → dist（含 使用说明.txt 渲染、kernel/LICENSE）
node tools/build.js exe             # 编译 FingerprintBrowser.exe + SyncAgent.exe（需要 .NET Framework 4.x）
node tools/build.js check           # 语法 + 源/包一致性 + 包内容体检
node tools/build.js zip             # 打包 dist/影匣-v<版本>-绿色版.zip
node tools/build.js all             # sync → exe → check → zip
```

选项：`--dry-run` 只看不动、`--no-zip`、`--force`、`--level N`（zip 压缩级别）。

**约定**：

- `dist/FingerprintBrowser/data` 是**用户真实数据**（环境、Cookie、日志），同步只覆盖程序文件，**永远不动 data**；
- 打包排除 `data/`、`kernel-150-bak/`（旧内核备份）和旧 zip；
- `dist/runtime/node.exe` 是随包运行时（v26），不会被当前进程的 Node 覆盖；
- 内核是 BSD-3，`kernel/LICENSE` 必须随包（`check` 会检查）。

**为什么自己写 zip**：Windows 自带 `tar.exe` 会把中文文件名按 ANSI 写进 zip（解压出来是乱码），
`Compress-Archive` 名字对但要几分钟且需额外暂存目录。`tools/zip.js` 用 `node:zlib` 直接写，
UTF-8 文件名 + 逐文件压缩 + 无需暂存。

**包体积**：

| 组成 | 大小 |
|---|---|
| `kernel/`（Chromium 148 指纹内核） | 424 MB |
| `runtime/node.exe` | 95 MB |
| WebView2 托管 DLL + 启动器 + 程序本体 | ~1 MB |
| **解压后 / zip** | **约 521 MB / 约 224 MB** |

界面依赖系统 WebView2 运行时（Win11 自带，Win10 一般随 Edge 已装）；没有时启动器会自动改用
`kernel\chrome.exe --app=` 开窗口，外观一致、功能一样，所以不需要把 497 MB 的固定版运行时打进来。

---

## 版本服务器（有新版本会提示）

版本清单放在 **GitHub**（主）和 **8.210.126.54**（镜像）上，软件启动后会去问一次（10 分钟内不重复问），
哪个先响应就用哪个：

- 官网页：**https://yx.zyxinxi.com** （HTTPS；GitHub Pages 备份：https://sword00.github.io/yingxia/）
- 清单（GitHub）：`https://raw.githubusercontent.com/Sword00/yingxia/main/latest.json`
- 清单（自建，优先）：`https://yx.zyxinxi.com/fp/latest.json`
- 发布产物：https://github.com/Sword00/yingxia/releases

**安装包只放 GitHub**（官方源 + gh-proxy / ghfast 两个加速镜像）。
自建镜像站只托管 `latest.json`、官网页、`cdn.js` 这些小文件——它的上行只有约 300 KB/s，
托管 233 MB 的安装包只会让用户下一个十几分钟的文件（v0.9.23 起去掉，日志显示几乎没人从那里下载）。
清单里的 `url` / `urls` 全部指向 GitHub 的三个地址，客户端按顺序试，第一个下载成功且 sha256 对得上的就用。

```
GET …/latest.json
→ { "version":"0.9.23",
    "url":"https://gh-proxy.com/https://github.com/Sword00/yingxia/releases/download/v0.9.23/yingxia-v0.9.23.zip",
    "urls":["https://ghfast.top/https://github.com/…/yingxia-v0.9.23.zip",
            "https://github.com/…/yingxia-v0.9.23.zip"],
    "size":233698003, "sha256":"…", "date":"2026-12-01", "notes":"更新说明" }
```

- 有新版 → 顶部栏亮一个「**新版本 vX.Y.Z**」，设置页也有「立即更新到 vX.Y.Z」；
- **任何登录的账号都能更新**（不要求管理员：服务是本机共用的，谁看到提示都能直接升，升完一起重启，更新记录里会记下操作人）；
- 点它：软件自己从服务器下载更新包 → 校验 sha256 → 覆盖程序文件 → 自动重启；
- 下载地址和清单地址都可以在设置里改（`update.manifest`）；
- 清单读不到/版本一样时什么都不做，不会打扰人。

### 发布新版本（一条命令）

```powershell
node tools/publish-update.js --version 0.9.26 --notes "修了 XX"
```

它会：升版本 → sync → check → 打包 → **传 GitHub Release** → 传 `latest.json`（几十 KB）→ 同步官网页 → 回读确认。
一次发版约一分钟以内，慢的部分（233 MB 安装包）走 GitHub 的快链路，不再占用服务器那 300 KB/s 的上行。

其它开关：

| 参数 | 用途 |
|---|---|
| `--dry-run` | 只打印会做什么，并把官网页渲染结果写到 `%TEMP%\site-preview-<版本>.html` 供预览 |
| `--no-build` | 不重新打包，用现有 dist 里的 zip |
| `--only=github` / `--only=mirror` | 只发其中一半（可重试，不重复传） |
| `--site=<路径>` | 用别的官网页副本（默认仓库里的 `docs/index.html`） |

发版脚本做的几件事，值得记住：

- **同版本重发**：GitHub 上已有同名资产时会比对 `sha256`（GitHub 的 asset `digest`），一致就跳过，不一致就删掉重传——否则旧包留着、清单却写着新哈希，客户端校验失败直接拒装；
- **官网页是仓库里的文件**：`docs/index.html` 既上传到镜像站，也留在仓库里（GitHub Pages 服务 `main` 的 `docs/`），所以发完版记得 `git commit`；
- **更新日志自动维护**：按版本号插入/更新，重发同一版不会产生重复行，也不会改动历史行；
- **回读会验官网页**：徽标版本、SHA-256、更新日志里有没有这一版，对不上就报错退出（以前只验清单，页面停在上个版本没人发现）。

服务器目录：`/www/wwwroot/fp-updates/`（nginx 站点，只托管 `index.html` / `fp/latest.json` / `cdn.js` 这些小文件）。

### 源码仓库

```powershell
git status                  # 看改了什么
git commit -am "说明"        # 提交（发版后执行，官网页变更也在这个仓库里）
```

`dist/`、`kernel/`、`kernel-150-bak/`、`data/` 都在 `.gitignore` 里：前者是构建产物（4 GB 级），`data/` 是本机用户数据。
发版链路上传的是构建产物，与 git 无关——`publish-update.js` 只用 `gh`，不需要 remote。

---

## 软件更新（在软件里点一下）

设置 → 软件更新：选一个「影匣-vX.Y.Z-绿色版.zip」→ 开始更新，几秒后自动重启到新版本。

- 只覆盖程序文件（`server.js` / `lib/` / `public/` / exe / 说明文档），**data/ 原样保留**；
- 覆盖前把将被替换的文件备份到 `data/_backup/<旧版本>-<时间>/`，出问题点「回滚上一版」即可；
- 内核 `kernel/` 只在 `BUILD_INFO.json` 版本不同时才更新（省一次 400MB 拷贝），`runtime/` 只在缺失或大小不同时更新；
- 运行中的 exe 不能直接覆盖：先改名再写（Windows 允许重命名运行中的 exe），所以更新时不用手动关软件；
- 更新完服务进程退出，启动器的看门狗把新版本拉起来，界面自己刷新；
- 走的是本机 HTTP 流式上传，不经过任何云。

> 看门狗原本「最多自动重启 3 次」的额度会卡住连续更新，现在改成**服务健康跑满 15 秒就把计数清零**。

---

## 常见问题

**端口被占用（EADDRINUSE）**
AdsPower 正在跑，或者本工具已经启动了。换端口：

```powershell
$env:PB_PORT = 50326; npm start
```

**启动环境提示「没有绑定代理，已阻止启动」**
这是保护：没代理时出口 IP、时区、语言必然互相矛盾。整机走全局 VPN 的话，去「设置 → 行为」关掉这条。

**时区/语言和代理地区对不上**
默认会自动纠正并写回环境；关掉自动对齐时会直接拒绝启动并告诉你应该改成什么。

**页面中文变方块**
用了 macOS 画像但本机没有 macOS 中文字体。Windows 上请用 win10/win11 画像，
或在设置里勾上「跨系统保留字体伪装」（本机装了字体才勾）。

**出现「Debugger paused in another tab」**
站点用 `debugger;` 反调试，只有打开了开发者工具才会触发。v0.7.2 起默认拦截 F12 /
`Ctrl+Shift+I/J/C`（设置里可关）。已经卡住的话按 F8 继续或关掉 DevTools。

**同一个环境两次指纹不一样**
说明内核参数没生效（换过内核、或 exe 路径不对）。跑 `node tools/selftest.js <id>` 看第一项。

**同步点了没反应**
先看「同步」面板里运行中的环境数；窗口被模态弹窗挡住时点「关闭所有弹窗」；
同步只对「运行中」的环境生效，启动限并发 2，等窗口真的起来了再点。

**想彻底删除一个环境**
界面删除只删记录，`data/profiles/<env_id>` 目录要手动删（避免误删已登录的号）。

**怎么停掉后台服务**
界面关掉不等于服务停。Windows：

```powershell
Get-NetTCPConnection -LocalPort 50325 -State Listen | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force }
```

---

## 已知限制

1. **注入层仍是 JS**：`toString` 已伪装成 native，但理论上仍可被属性描述符/原型链检测识别；
2. **CDP 全程常开**：高对抗站点（Verisoul / DataDome）可通过 `Runtime.enable` 的副作用探测；
3. **跨系统画像是矛盾的**：Windows 宿主报 macOS，字体/图形驱动/字体度量都对不上，建议同系统画像；
4. **机房 IP 过不了门禁**：这类判定在服务端（IP 信誉 + 设备信号），不是换浏览器能解决的，需要住宅/ISP 代理；
5. **仅 Windows 宿主**：启动器是 WinForms；内核本身有 macOS/Linux 版，但外壳要重写；
6. **没有云同步 / 代码签名**：分发时 Windows 会提示「未知发布者」，杀软也可能误报内核。

---

## 版本历史

| 版本 | 主要变化 |
|---|---|
| 0.1.0 | 环境隔离、代理转发、JS 注入指纹、AdsPower 兼容 API、绿色版启动器 |
| 0.2.x | 批量创建/批量操作、内嵌 WebView2 界面、零依赖打包、默认走自带内核 |
| 0.3.x | 窗口排列、同步操作（页面级 → 地址栏/新标签 → 模态弹窗） |
| 0.4.x | 整窗同步（SyncAgent）、主控边框、批量启动后自动排列、全局快捷键 |
| 0.5.x | 账号登录、团队、脚本（当时的「应用中心」）、自动填账号密码 |
| 0.6.x | 对接 survey-hub：平台账号登录、批量开户直接建环境、实时指纹页 |
| 0.7.0–0.7.4 | 「指纹」标签页、每个窗口自带环境指纹页、DevTools 拦截、弹窗导航修复、默认内核纠正 |
| 0.7.5 | 补齐内核许可证（`kernel/LICENSE` + `THIRD_PARTY_NOTICES.md`） |
| 0.7.6 | 内核 150 → **148**（修 canvas 崩溃），canvas 交给内核 + `measureText` JS 兜底 |
| 0.7.7 | 跨系统画像默认关字体伪装（修中文方块）；README/使用说明更新到真实状态；新增构建脚本 |
| 0.7.8 | 环境指纹页顶部新增「当前出口」大卡片（IP / 地区 / 邮编 / 运营商 / 时区）；代理检测补充邮编、ISP、机房标记 |
| 0.7.9 | 启动时按出口时区精确对齐（同一国家多时区也能对上），可在设置里关闭 |
| 0.7.10 | 划词翻译改用 Google 翻译（失败退 MyMemory）；CSP 站点给出准确提示与「在 Google 翻译中打开」兜底 |
| 0.8.0 | 新增插件中心：真正的 Chrome 扩展（商店 ID / CRX / ZIP 安装），启动时通过 CDP pipe 装进每个环境 |
| 0.8.1 | 新增整页翻译：服务端驱动（CSP 站点也能用），双语对照/替换、白名单自动翻译、一键还原 |
| 0.8.2 | 翻译按钮改为「译中文 / 还原原文」，并加状态探测（刷新界面不丢状态） |
| 0.8.3 | 新增全局快捷键 `Ctrl+Alt+A` 翻译当前窗口；顶部栏常驻显示三个快捷键 |
| 0.8.4 | 翻译默认改为「直接替换成中文」（双语对照改为可选） |
| 0.8.5 | 设置页改成左右两列（原来所有板块挤在左列，右列几乎空着） |
| 0.8.6 | 说清「脚本」和「插件」的分工；划词翻译标记为可被整页翻译/插件替代 |
| 0.8.7 | 「应用」正式改名「脚本」，界面文案统一 |
| 0.9.0 | 代理页支持从云枢（ip.zyxinxi.com）一键提取代理（按国家、带独立会话）；设置接口过滤机密项 |
| 0.9.1 | 云枢 Key 由管理员配置一次、团队成员都能提取；代理支持勾选批量删除（自动解绑环境） |
| 0.9.2 | 提取失败持久显示并写日志；改用 node:http 请求，407/403/429 等状态码不再被吞成「连不上」 |
| 0.9.3 | 从平台开户支持「自动从云枢提取代理，一个环境一条」：先提代理再开户，提取失败就不开户 |
| 0.9.4 | 登录页不再显示默认管理员密码；初始账号说明移到随包的《使用说明.txt》 |
| 0.9.5 | 修复同步失效：之前会连到「环境指纹」标签页而不是你正在看的网页；派发失败不再静默 |
| 0.9.6 | 去掉内置 admin：管理员改为「账号名单」，名单里的账号登录即管理员 |
| 0.9.7 | 软件内更新：设置页选绿色版 zip 直接更新并自动重启（保留 data/，可回滚） |
| 0.9.8 | 更新时运行中的 exe 先改名再覆盖；打包排除 .old 占位文件 |
| 0.9.9 | 启动时清理上次更新留下的 .old 文件 |
| 0.9.10 | 版本服务器：自动检查新版本、顶部提示、一键更新（带 sha256 校验） |
| 0.9.11 | 发布脚本 tools/publish-update.js；README 补齐更新与发布流程 |
| 0.9.12 | 版本比较以「正在运行的版本」为准；发布脚本加超时，清单改用 scp 上传 |
| 0.9.13 | 更名为「影匣」 |
| 0.9.14 | 去掉系统标题栏：无边框窗口 + 界面内窗口按钮 |
| 0.9.15 | 更新支持多源回退（GitHub / gh-proxy 加速 / 自建镜像）；发布到 GitHub Releases + 官网页 |
| 0.9.16 | 修复无边框窗口拖不动（消息驱动拖拽 / 缩放）；官网迁到 yx.zyxinxi.com（HTTPS） |
| 0.9.17 | 不再对外公布管理员账号：官网 / README / 使用说明 / 登录页都去掉账号名；管理员名单只存本机设置，首个登录的账号自动成为管理员 |
| 0.9.18 | 更新不再要求管理员：本机所有登录账号都能检查、下载、安装新版本（未登录仍拒绝），更新记录里带上操作人 |
| 0.9.19 | 侧边栏底部只留「账号 + 退出」，去掉管理界面 / Local API / 数据目录三行 |
| 0.9.20 | 窗口改圆角：Win11 走 DWM 合成器圆角（边缘平滑），Win10 退回 SetWindowRgn 切角；最大化时自动变直角 |
| 0.9.21 | 云枢 Key 不再需要每台电脑配：用平台账号登录影匣即自动取平台（管理员）的 Key，取不到再走营销站网关兜底 |
| 0.9.22 | 修复同步操作点链接后目标窗口出现空白页：新标签按真实地址直接打开；目标窗口跳转不再被误当同步指令 |
| 0.9.23 | 同步优化：输入框改成「输入完再整段写入」（不再抢焦点、不丢字）；点击按元素定位而不是死搬坐标；发布脚本改为 GitHub 中转 + 续传，发版从十几分钟降到几分钟 |
| 0.9.24 | 安装包只走 GitHub（官方源 + gh-proxy / ghfast 加速），不再传自建镜像：服务器上行只有 300 KB/s，放 233 MB 的包只会让用户下十几分钟；镜像站只留清单和官网页，发版从十几分钟降到一分钟内 |
| 0.9.25 | 发布脚本加硬超时与自动重试：ssh 会话偶发挂住（连上了但不返回）时不再干等，超时即断开重试；清单和页面先落 .tmp 再原子替换，并避开 `head` 这类会截断管道、偶发卡住 ssh 的写法 |

---

## 下一步（按优先级）

1. **代理检测加 `hosting` / `proxy` 标记**：分配代理时直接标出「机房 IP」，避免拿 VPS 去撞门禁严格的渠道；
2. **问卷按出口国家过滤**（平台侧）：美国代理就不该列出澳洲问卷，点了必然被拒；
3. **新 API 覆盖**：`navigator.*` 这类内核没管的新接口逐个补；
4. **环境锁定 / 导入导出**：同一环境同时只能一人启动；`profiles/<id>` + 画像 json 打包迁移；
5. **代码签名 + 安装包**：去掉「未知发布者」提示，杀软误报也要处理；
6. 真要对外卖，再补：许可授权、自动更新（应用 + 内核双通道）、云端同步。
