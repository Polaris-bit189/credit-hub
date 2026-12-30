/**
 * Loomy 每日签到 + 积分查看（读取 state/loomy-account.json 的 session token）
 * 用法：node loomy-checkin.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fetchLoomyPoints, checkinLoomy, fetchLoomyModels } from "./loomy-client.mjs";

const ACCT = path.join(import.meta.dirname, "state", "loomy-account.json");
if (!fs.existsSync(ACCT)) { console.error("没有账号：先运行 node loomy-login.mjs 扫码登录"); process.exit(1); }
const acct = JSON.parse(fs.readFileSync(ACCT, "utf8"));
const account = { token: acct.session, meta: {} };

const pts = await fetchLoomyPoints(account).catch((e) => ({ error: e.message }));
console.log("积分:", JSON.stringify(pts));
const res = await checkinLoomy(account).catch((e) => ({ status: "failed", message: e.message }));
console.log("签到:", res.status, res.message || "", res.claimedAmount ? "+"+res.claimedAmount : "");
