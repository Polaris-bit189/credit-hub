
/**
 * Loomy 微信扫码登录 → 换取 session token → 保存到 loomy-account.json
 * 用法：
 *   node loomy-login.mjs            # 打印扫码 URL，等待用户粘贴回调地址
 *   node loomy-login.mjs <callbackUrl>  # 直接给回调地址（一次性）
 */
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { createLoomyWechatQr, exchangeLoomyWechat, parseLoomyCallback } from "./loomy-wechat.mjs";

const OUT = path.join(import.meta.dirname, "state", "loomy-account.json");

async function finish(callbackUrl) {
  parseLoomyCallback(callbackUrl); // 校验格式
  // 关键：换票必须用同一个进程里 createLoomyWechatQr 记住的 state/cookie，
  // 所以这里把 start 与 exchange 放在同一个进程内。
  const { credential, webCookie } = await exchangeLoomyWechat(callbackUrl);
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  const acct = {
    ...credential,
    webCookie: webCookie || null,
    savedAt: new Date().toISOString(),
  };
  fs.writeFileSync(OUT, JSON.stringify(acct, null, 2), "utf8");
  console.log("已保存账号：", path.relative(process.cwd(), OUT), "| userId:", acct.userId, "| expiresAt:", acct.expiresAt);
}

const arg = process.argv[2];
if (arg) {
  await finish(arg);
  process.exit(0);
}

const qr = await createLoomyWechatQr();
console.log("用微信扫码打开下面的链接（或用微信扫描该 URL 生成的二维码）：");
console.log(qr.url);
console.log("state:", qr.state, " | 有效期(秒):", qr.expiresIn);
console.log("扫码后浏览器会跳到 https://loomy.xunfei.cn/oauth/wechat/callback?code=...&state=... ，把完整地址贴回这里：");
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
rl.question("回调地址> ", async (line) => {
  try { await finish(line.trim()); } catch (e) { console.error("登录失败：", e.message); }
  rl.close();
  process.exit(0);
});
