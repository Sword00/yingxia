import { Router } from "express";
import { requireAuth } from "../auth.js";
import { pool } from "../db.js";

/**
 * 影匣对接：平台下发云枢代理 Key。
 *
 * 影匣用平台账号登录后，会带着会话 Cookie 调 GET /api/integrations/proxy-key，
 * 这里按「平台登录身份」直接返回管理员统一配置的那把 Key——所以每台电脑都不再需要
 * 单独找管理员、单独填 Key。
 *
 * 管理员用 PUT /api/integrations/proxy-key 改这把 Key（只有 SUPER_ADMIN / TENANT_ADMIN 能改）。
 * Key 存在 app_settings 表里，见本目录 README 的迁移脚本。
 */
export const integrationsRouter = Router();

const SETTING_KEY = "proxy.extract.key";

async function readSetting(): Promise<string> {
  const found = await pool.query(
    `SELECT value FROM app_settings WHERE key = $1`,
    [SETTING_KEY],
  );
  return String(found.rows[0]?.value ?? "");
}

integrationsRouter.use(requireAuth);

/** 任意已登录的平台账号都能取到 Key（影匣客户端用它来提取代理） */
integrationsRouter.get("/proxy-key", async (_request, response) => {
  const key = await readSetting();
  if (!key) {
    response.status(404).json({ message: "平台还没有配置云枢 Key" });
    return;
  }
  response.json({ data: { key } });
});

/** 只有管理员能改 */
integrationsRouter.put("/proxy-key", async (request, response) => {
  const role = request.auth?.role;
  if (role !== "SUPER_ADMIN" && role !== "TENANT_ADMIN") {
    response.status(403).json({ message: "只有管理员能修改云枢 Key" });
    return;
  }
  const key = String((request.body as { key?: unknown })?.key ?? "").trim();
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(key)) {
    response.status(400).json({ message: "Key 格式不对" });
    return;
  }
  await pool.query(
    `INSERT INTO app_settings (key, value, updated_at)
     VALUES ($1, $2, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [SETTING_KEY, key],
  );
  response.json({ data: { ok: true } });
});
