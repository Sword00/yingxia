# survey-hub 侧对接：下发云枢代理 Key

影匣客户端用平台账号登录后，会调 `GET /api/integrations/proxy-key` 拿管理员统一配置的云枢 Key，
这样每台电脑都不用再单独配 Key。**这个目录是给 survey-hub 仓库用的补丁，不是影匣的一部分。**

## 需要改 3 处

### 1. 放路由文件

把 `proxy-key.route.ts` 复制到 `survey-hub/src/server/routes/integrations.ts`。

### 2. 建设置表（迁移）

`survey-hub/migrations/035_app_settings.sql`：

```sql
CREATE TABLE IF NOT EXISTS app_settings (
  key        text PRIMARY KEY,
  value      text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
```

跑：`pnpm db:migrate`（或项目现有的迁移脚本）。

### 3. 挂到 app.ts

```ts
import { integrationsRouter } from "./routes/integrations.js";
...
app.use("/api/integrations", integrationsRouter);
```

放在 `app.use(authenticate)` 之后、`app.use("/api", notFoundHandler)` 之前——和 `/api/users` 那几行放一起。

## 配一次 Key

管理员登录平台后：

```bash
curl -X PUT https://zyxinxi.com/api/integrations/proxy-key \
  -H "Content-Type: application/json" \
  -H "Cookie: sid=<管理员的会话>" \
  -d '{"key":"pk_xxxxxxxx"}'
```

之后任何平台账号在自己的电脑上登录影匣，「代理」页直接就能提取，不用再填。

## 影匣侧的取用顺序（已实现，v0.9.21）

1. 本机管理员手填并保存过的 Key（设置里 `proxy.extract.key`）；
2. 平台账号登录 → `GET /api/integrations/proxy-key`（这个接口）；
3. 以上都没有 → `https://yx.zyxinxi.com/cdn.js?act=anon&f=<设备指纹>` 兜底（目前返回占位，没开启）。

对应的客户端代码：`lib/proxyauth.js`、`lib/survey.js#fetchProxyKey`。
