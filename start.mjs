// Deployinn provides one DATABASE_URL; the gateway reads HOOK_DB_*. Translate, then start the server.
import { spawn } from "node:child_process";

const url = process.env.DATABASE_URL;
if (url && !process.env.HOOK_DB_HOST) {
  const u = new URL(url);
  process.env.HOOK_DB_HOST = u.hostname;
  process.env.HOOK_DB_PORT = u.port || "5432";
  process.env.HOOK_DB_USER = decodeURIComponent(u.username);
  process.env.HOOK_DB_PASSWORD = decodeURIComponent(u.password);
  process.env.HOOK_DB_NAME = u.pathname.slice(1);
}
spawn("node", ["dist/index.js"], { stdio: "inherit", env: process.env }).on("exit", (c) => process.exit(c ?? 1));
