# 平替 AdsPower 指纹浏览器：选型与自建方案

> 目标：在不牺牲"环境隔离 + 指纹可信度 + 团队协作 + 自动化接口"的前提下，把 AdsPower 的订阅成本和平台依赖换掉。
> 结论先行：**90% 的团队不该自己造内核，而应该"换一个更便宜的内核 + 自建管理层"**。真正值钱的是管理层（环境库、代理绑定、团队权限、Local API），内核直接用开源的即可。

---

## 0. 先把 AdsPower 拆开：你付钱买的是 6 件事

| # | 能力 | 说明 | 平替难度 |
|---|------|------|---------|
| 1 | **环境隔离** | 每个环境独立 Cookie / localStorage / IndexedDB / 缓存 / 扩展 | ★ 极低（`--user-data-dir` 即可） |
| 2 | **指纹伪装** | UA、Canvas、WebGL、Audio、字体、时区、语言、分辨率、硬件并发数… | ★★★ 高（需要内核级改动才可信） |
| 3 | **代理绑定** | 一环境一 IP，支持 HTTP/SOCKS5 + 账密，DNS/WebRTC 不泄漏 | ★★ 中 |
| 4 | **团队协作** | 子账号、环境分组、权限、共享、操作日志 | ★★ 中（纯业务代码） |
| 5 | **Local API** | `127.0.0.1:50325` 本地接口，RPA/Selenium/Playwright 拉起指定环境 | ★ 低（照协议实现） |
| 6 | **云端同步** | 环境配置 + Cookie 快照跨设备同步 | ★★ 中 |

**关键判断：** 第 2 项（指纹）才是唯一有技术门槛的，其余 5 项都是普通业务系统。
所以正确的平替姿势是：**内核买/用现成的，管理层自己写**。自己从 Chromium 源码改指纹，是 6 个月起步、且永远追不上检测方的无底洞。

---

## 1. 三条路线总览

| 维度 | A. 换商用平替 | B. 开源自建（推荐） | C. 全自研内核 |
|------|--------------|-------------------|--------------|
| 做法 | 换 BitBrowser / Hubstudio / MoreLogin 等 | 开源内核（VirtualBrowser / Camoufox）+ 自建管理台 | 自己改 Chromium C++ |
| 首次投入 | 0 | 1–2 人 × 4–6 周 | 2–3 人 × 6–12 月 |
| 月度成本（50 环境） | ¥100–500 | ¥200–400（服务器+存储） | ¥200 + 人力 |
| 指纹可信度 | 中高（看厂商） | 中（Chromium 系）/ 高（Camoufox 系） | 取决于投入 |
| 数据自主 | ✗ 环境在别人云上 | ✓ 全在自己手里 | ✓ |
| RPA 兼容 | ✓ 有 API | ✓ 自己实现，可兼容 AdsPower 协议 | ✓ |
| 主要风险 | 涨价、跑路、封环境连带 | 开源项目停更、Chromium 升级要跟 | 成本失控 |

### 一句话选择

- **只想省钱、不折腾** → 路线 A，先换 BitBrowser 试一个月。
- **有 1 个开发、环境数 ≥ 30、或要接 RPA** → 路线 B。
- **要做成产品对外卖** → 路线 B + 后期逐步替换内核（C 的缩小版）。

---

## 2. 路线 A：商用平替清单

| 产品 | 定位 | 适合 | 注意 |
|------|------|------|------|
| **BitBrowser 比特** | 国内主流，价格低于 AdsPower，API 完善 | 电商店群、社媒矩阵 | 环境数套餐分级，注意并发数限制 |
| **Hubstudio** | 主打免费额度 + 团队协作 | 预算极紧的小团队 | 免费档功能阉割，指纹项较少 |
| **MoreLogin / VMLogin** | 中端，指纹项较全 | 需要稳定指纹的中型团队 | 价格与 AdsPower 接近，省得不多 |
| **花漾 / 拉力猫** | 低价走量 | 环境多、预算低 | 内核版本旧，新检测易挂 |
| **GoLogin / Multilogin / Dolphin{anty}** | 海外，指纹强度高 | 海外平台、Google/Meta 广告 | 美元计价，国内访问需代理 |

**迁移成本提醒：** 换厂商最痛的不是钱，是**环境迁移**。两条路：
1. 导出 Cookie 再导入新环境（快，但旧环境指纹/UA 变了，等于半个新号，风险期 1–2 周）；
2. 直接在新环境重新登录养号（干净，但要有过渡期并行）。
**不要**指望环境目录整包搬过去——不同厂商的加密和内核参数不通用。

---

## 3. 路线 B：开源自建（详细架构）

### 3.1 内核选型

| 内核 | 基础 | 指纹实现层 | 优点 | 缺点 |
|------|------|-----------|------|------|
| **VirtualBrowser** | Chromium | 内核补丁 + 配置 | 免费开源、Win/Mac/Linux、指纹项覆盖 UA/Canvas/WebGL/Audio/字体/WebRTC/时区、兼容 Playwright | 无团队/云同步/开放 API，需自建管理层 |
| **Camoufox** | Firefox (Gecko) | **C++ 层**，页面看不到 JS 覆盖痕迹 | 指纹一致性最好（fpgen 真实设备分布 + 自洽校验）、自带 humanize 拟人输入、多环境 `NewContext` | 只呈现 **Firefox 身份**；作者标注仍在开发中；部分风控会测 SpiderMonkey |
| **原版 Chromium + 自写扩展** | Chromium | JS 注入 | 最省事 | `toString`/属性描述符会露馅，**不建议**用于高价值账号 |

**推荐组合：**
- 主用 **VirtualBrowser 做内核**（Chrome 身份，电商/广告平台兼容性最好）；
- 采集、AI Agent、对一致性要求极高的场景，另开 **Camoufox** 通道（Python/Node 直接调，天然支持 Playwright）。

### 3.2 整体架构

```
┌─────────────────────────────────────────────────────────┐
│  桌面客户端（Tauri / Electron 壳，只是 UI + 进程守护）      │
└───────────────┬─────────────────────────────────────────┘
                │ HTTP (127.0.0.1:50325)
┌───────────────▼─────────────────────────────────────────┐
│  本地核心服务（Go 或 FastAPI，单机单进程）                  │
│  ├─ Profile Service   环境 CRUD / 指纹种子 / 分组标签        │
│  ├─ Launcher          生成启动参数、起代理转发、拉起内核      │
│  ├─ Proxy Manager     代理池、健康检查、按环境粘性绑定        │
│  ├─ Local API         AdsPower 兼容协议（迁移关键）          │
│  ├─ Sync Agent        Cookie/配置 增量同步（可选）           │
│  └─ Audit Log         谁在什么时候开了哪个环境               │
└──────┬──────────────────────┬────────────────────────────┘
       │                      │
┌──────▼───────┐      ┌───────▼────────────────────────────┐
│ SQLite 本地库 │      │ 对象存储（S3/R2/MinIO）加密 Cookie 快照 │
└──────────────┘      └────────────────────────────────────┘
       │
┌──────▼──────────────────────────────────────────────────┐
│ 内核进程：每个环境一个独立进程 + 独立 user-data-dir          │
│   --user-data-dir=... --proxy-server=127.0.0.1:10001      │
└─────────────────────────────────────────────────────────┘
```

### 3.3 环境隔离（最容易做对的部分）

- 每个环境一个目录：`%APPDATA%\YourApp\profiles\<env_id>\`（Windows）/ `~/.yourapp/profiles/<env_id>/`
- 启动参数至少包含：

```
--user-data-dir=<env_dir>
--proxy-server=127.0.0.1:<local_port>
--force-webrtc-ip-handling-policy=disable_non_proxied_udp
--webrtc-ip-handling-policy=disable_non_proxied_udp
--disable-features=Translate,MediaRouter
--no-first-run --no-default-browser-check
--lang=<env_lang> --accept-lang=<env_lang>
```

- **别用 `--incognito` 或临时目录**：那样 Cookie 留不住，等于每次都是新设备，反而更容易被判定异常。
- 每个环境目录要能**整包导出/导入**（zip），这是你的"环境备份"和迁移能力。

### 3.4 代理与网络（决定成败的一半）

**Chromium 命令行不支持带账密的 SOCKS5。** 正确做法是每个环境起一个本地端口转发：

```bash
gost -L http://127.0.0.1:10001 -F socks5://user:pass@1.2.3.4:1080
# 或 3proxy / 自写 200 行的 TCP 转发
```

然后 `--proxy-server=127.0.0.1:10001`。这一招同时解决三个问题：

1. 代理账密不用写进命令行（不会出现在进程列表里被读走）；
2. **DNS 在远端解析**，天然不泄漏（配合 `--host-resolver-rules`）；
3. 可以按环境统计流量、做健康检查、自动切换。

再补两条：
- **WebRTC**：上面两个参数 + 内核侧禁用 mDNS 候选，否则真实内网 IP 会漏。
- **时区/语言/地理**：必须由 **IP 反查**得到，而不是让用户手填。手填必然出现"IP 在洛杉矶、时区是上海"这种一眼假的组合。

### 3.5 指纹一致性引擎（自建里唯一有技术含量的模块）

不要做"随机值"，要做"**自洽的种子 → 一组互相不矛盾的参数**"。

```python
# 伪代码：一个 seed 决定一整套身份
seed = env.fingerprint_seed            # 创建环境时生成一次，永不变
rng  = SplitMix64(seed)

profile = {
  "ua":          pick_ua(rng, os="Win11", chrome="131"),
  "platform":    "Win32",
  "hardware":    {"cores": pick([4,8,12,16], rng), "memory": pick([8,16], rng)},
  "screen":      pick([(1920,1080),(2560,1440),(1366,768)], rng),
  "webgl":       {"vendor": "Google Inc. (NVIDIA)",
                  "renderer": pick_gpu(rng, os)},   # 必须和 os 匹配
  "fonts":       pick_fontset(rng, os),             # 必须和 os 匹配
  "timezone":    from_ip(proxy.exit_ip),            # 不由用户填
  "locale":      from_ip(proxy.exit_ip),
  "geolocation": from_ip(proxy.exit_ip),
}
assert coherent(profile)   # 跑一致性规则，不通过就重抽
```

**一致性规则（必须写死的硬约束）：**

| 规则 | 反例（一眼假） |
|------|---------------|
| UA 声明的 OS == platform == 字体集 == WebGL 驱动风格 | UA 说 macOS，WebGL 报 "ANGLE (NVIDIA...Direct3D11)" |
| 时区 / 语言 / 地理 三者与出口 IP 同区 | IP 在日本，时区 Asia/Shanghai |
| `hardwareConcurrency` ≤ 物理核数且是常见值 | 报 64 核 |
| 屏幕分辨率是常见组合 | 1920×1000 |
| Canvas / Audio 噪声**按环境固定**，不是每次刷新都变 | 同环境两次访问 Canvas 哈希不同（比不伪造更可疑） |
| 同一环境的 UA 大版本别乱跳 | 今天 Chrome 131，明天 128 |

**自测闭环（每天跑一次，防内核升级翻车）：**
写个 Playwright 脚本，用每个环境打开下面几个页面，把结果存库做 diff：
- `browserleaks.com/canvas`、`/webgl`、`/fonts`、`/webrtc`
- `browserscan.net`（会直接告诉你"IP 与指纹不一致"）
- `creepjs`（trust score）
- `pixelscan.net`

分数掉了就说明内核或代理出问题，**这比等账号被封再排查便宜 100 倍**。

### 3.6 Local API：迁移的护城河

把 AdsPower 的接口协议**照抄一份**，现有 RPA / 脚本一行不用改：

```
GET  /api/v1/browser/start?user_id=<env_id>   → { code:0, data:{ ws:{puppeteer:"ws://..."}, ... } }
GET  /api/v1/browser/stop?user_id=<env_id>
GET  /api/v1/browser/list
POST /api/v1/browser/create
GET  /api/v1/browser/active
```

这是整个方案里**投入产出比最高**的一件事：你不需要说服业务方改代码，切换成本趋近于 0。

### 3.7 团队协作（纯业务代码，别过度设计）

最小可用集合：
- 账号 + 角色（管理员 / 操作员 / 只读）
- 环境分组 + 按组授权（不是按人授权，人会走）
- 环境"共享"= 授权别人启动，但**不给他看代理账密和 Cookie 原文**
- 操作日志：`who / env_id / action / ts / ip`，保留 90 天
- 环境锁定：同一环境同时只能一人启动（防止两人同时操作同一账号，这是最常见的封号原因之一）

### 3.8 数据模型（够用版）

```sql
CREATE TABLE env (
  id            TEXT PRIMARY KEY,      -- 环境唯一 id（也用作 user_id）
  name          TEXT NOT NULL,
  group_id      TEXT,
  owner_id      TEXT,
  seed          INTEGER NOT NULL,      -- 指纹种子，创建后不可变
  os_family     TEXT,                  -- win11 / win10 / macos14
  ua            TEXT,
  proxy_id      TEXT,
  lang          TEXT,
  timezone      TEXT,
  status        TEXT DEFAULT 'idle',   -- idle / running / locked
  last_start_at INTEGER,
  created_at    INTEGER
);

CREATE TABLE proxy (
  id TEXT PRIMARY KEY, protocol TEXT, host TEXT, port INTEGER,
  username TEXT, password_enc BLOB, region TEXT, health TEXT
);

CREATE TABLE audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT, env_id TEXT, action TEXT, detail TEXT, ts INTEGER
);
```

---

## 4. 成本测算（示例：50 环境 / 5 人 / 1 个开发）

| 项目 | 路线 A（换商用） | 路线 B（自建） |
|------|-----------------|---------------|
| 软件订阅 | ¥150–500 / 月 | ¥0 |
| 开发投入 | 0 | 1 人 × 5 周 ≈ ¥2–4 万（自有人力则计机会成本） |
| 服务器（管理台+对象存储） | — | ¥100–300 / 月 |
| 代理 IP（住宅/ISP 静态，50 条） | ¥800–3000 / 月 | 同左（**这才是大头**） |
| 年度总成本 | ¥1.1–4.2 万 | 首年 ¥3–7 万，次年起 ¥1–4 万 |

**看清楚一件事：代理 IP 的钱远大于软件订阅的钱。** 如果你的痛点是"每月几百块订阅费"，换商用更划算；如果你的痛点是"环境数一多就指数涨价 + 数据在别人手里 + 要深度接 RPA"，才值得自建。

---

## 5. 落地路线图（自建，8 周）

| 阶段 | 周期 | 交付 | 验收标准 |
|------|------|------|---------|
| **P0 验证** | 2–3 天 | 装 VirtualBrowser，配 3 个真实代理，跑 browserscan / creepjs | 3 个环境指纹互不相同且与 IP 一致，无 WebRTC/DNS 泄漏 |
| **P1 MVP** | 第 1–2 周 | 环境 CRUD、独立目录、代理转发、一键启动、Local API | 现有 RPA 脚本**改一个 base_url** 即可跑通 |
| **P2 指纹** | 第 3–4 周 | 种子生成器 + 一致性规则 + 每日自测回归 | 自测 30 个环境，browserscan 全部通过，连续 7 天不漂移 |
| **P3 团队** | 第 5–6 周 | 账号/角色/分组/锁定/审计 | 5 人并行操作不冲突，日志可追溯 |
| **P4 同步** | 第 7–8 周 | 加密 Cookie 快照上云 + 跨机恢复 + 导入导出 | 换一台机器 3 分钟内恢复全部环境 |

**P0 一定要先做。** 三天零成本就能知道"开源内核够不够用"，避免 4 周做完发现指纹不达标。

技术栈建议（求快）：`Tauri` 或 `Electron` 壳 + `Go`/`FastAPI` 本地服务 + `SQLite` + `React`；代理转发用 `gost`；加密用 AES-GCM（密钥由用户口令派生，服务端拿不到明文）。

---

## 6. 必须提前知道的坑

1. **指纹只是入场券，IP 才是命门。** 机房 IP 上再好的指纹也白搭；一环境一 IP、长期固定、住宅/ISP 静态优先。IP 段被滥用过，指纹再干净也会被连坐。
2. **别把 Canvas 噪声做成每次刷新都变。** 真实设备是稳定的，随机噪声反而是强指纹。
3. **别改 TLS 指纹。** 用官方 Chromium 构建，JA3/JA4 才和 UA 一致；自己魔改网络栈会立刻暴露。
4. **内核版本要跟。** Chromium 每 4 周一个大版本，UA 停在旧版、或新版特性缺失，都会被识别。至少每季度跟一次。
5. **开源项目有停更风险。** VirtualBrowser / Camoufox 都是个人或小团队维护，选它就要接受"自己接手打补丁"的可能性——这也是为什么管理层必须自己做，内核可以随时换。
6. **同一环境并发登录 = 自杀。** 环境锁定不是体验问题，是风控问题。
7. **平台对抗在升级。** 2025 年后主流平台已经不只看指纹，还看行为节奏、设备信誉、支付/收货信息关联、注册时间序列。指纹浏览器只能解决"浏览器这一层"，别指望它解决全部关联。

---

## 7. 合规边界

这套东西的正当用途：自家多店铺/多广告账户运营、跨境店铺矩阵、Web3 多钱包、前端兼容性测试、公开数据采集、隐私隔离。
不要用于：虚假注册、刷单炒信、薅羊毛、绕过平台风控做欺诈、侵犯他人账号。平台条款和《反不正当竞争法》都管得到，出事的是使用者不是工具。

---

## 8. 我的建议（按场景一句话）

| 你的情况 | 建议 |
|---------|------|
| 环境 < 20、纯人工操作、只想省钱 | **路线 A**，换 BitBrowser，一周内切完 |
| 环境 20–200、有 RPA/脚本、在意数据自主 | **路线 B**，8 周自建，先做 P0 三天验证 |
| 环境 > 200、要对外提供服务/卖 | 路线 B + Linux 容器化（每环境一个容器 + Xvfb + 定制 fontconfig），字体级隔离才彻底 |
| 只做采集/AI Agent，不碰需要 Chrome 身份的平台 | 直接用 **Camoufox**，别自建，它已经把这层做完了 |

---

### 附：三天验证清单（P0）

- [ ] 装 VirtualBrowser，建 3 个环境
- [ ] 3 条不同地区住宅代理，绑定到 3 个环境
- [ ] 每个环境访问 `browserscan.net`：确认 IP/时区/语言/WebGL 四处一致
- [ ] 每个环境访问 `browserleaks.com/webrtc`：确认真实 IP 不泄漏
- [ ] 每个环境访问 `creepjs`：trust score 记录基线
- [ ] 同一环境连续访问 3 次：Canvas 哈希必须**完全一致**
- [ ] 用 Playwright 连一次，确认 `navigator.webdriver` 为 false、无 CDP 泄漏
- [ ] 结论：三项全过 → 走路线 B；有硬伤 → 回路线 A
