#!/bin/bash

# 在服务器上安装 openclaw 消息转发 Hook
# 将 QQ 收到的消息转发到本地 agent.js（通过 SSH 反向隧道）
#
# 用法: 在服务器上执行此脚本
#   ssh root@101.96.196.16
#   bash install-hook.sh

HOOK_DIR="$HOME/.openclaw/hooks/codex-agent-forward"
AGENT_URL="http://127.0.0.1:5173/webhook"

echo "[安装] openclaw Hook: codex-agent-forward"

# 创建 Hook 目录
mkdir -p "$HOOK_DIR"

# 写入 HOOK.md
cat > "$HOOK_DIR/HOOK.md" << 'HOOKEOF'
---
name: codex-agent-forward
description: "将 QQ 收到的消息转发到本地 Codex Agent"
metadata:
  openclaw:
    emoji: "A"
    events:
      - "message:received"
---

将 qqbot 渠道收到的消息转发到 SSH 隧道对端的 Codex Agent (http://127.0.0.1:5173/webhook)。
HOOKEOF

# 写入 handler.js (ESM)
cat > "$HOOK_DIR/handler.js" << 'HANDLEREOF'
import http from "http";

const AGENT_URL = "http://127.0.0.1:5173/webhook";

export default async function handler(event) {
  // 仅处理消息接收事件
  if (event.type !== "message" || event.action !== "received") return;

  const ctx = event.context || {};

  // 仅转发 qqbot 渠道的消息
  if (ctx.channelId && !ctx.channelId.startsWith("qqbot")) return;

  const payload = JSON.stringify({
    content: ctx.content || "",
    from: ctx.from || "",
    senderId: ctx.metadata?.senderId || ctx.from || "",
    senderName: ctx.metadata?.senderName || "",
    channelId: ctx.channelId || "",
    conversationId: ctx.conversationId || "",
    messageId: ctx.messageId || "",
    timestamp: ctx.timestamp || Date.now(),
    replyTarget: ctx.from || "",
  });

  return new Promise((resolve) => {
    const url = new URL(AGENT_URL);
    const options = {
      hostname: url.hostname,
      port: url.port,
      path: url.pathname,
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(payload),
      },
      timeout: 5000,
    };

    const req = http.request(options, (res) => {
      let data = "";
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => {
        console.log(`[codex-agent-forward] 转发成功: ${res.statusCode}`);
        resolve();
      });
    });

    req.on("error", (err) => {
      console.error(`[codex-agent-forward] 转发失败: ${err.message}`);
      console.error("[codex-agent-forward] 确保 SSH 隧道已连接且 agent.js 正在运行");
      resolve();
    });

    req.on("timeout", () => {
      req.destroy();
      console.error("[codex-agent-forward] 转发超时");
      resolve();
    });

    req.write(payload);
    req.end();
  });
}
HANDLEREOF

# 写入 package.json
cat > "$HOOK_DIR/package.json" << 'PKGEOF'
{
  "name": "codex-agent-forward",
  "version": "1.0.0",
  "type": "module",
  "main": "handler.js"
}
PKGEOF

echo "[完成] Hook 已安装到: $HOOK_DIR"
echo ""
echo "启用 Hook:"
echo "  openclaw hooks enable codex-agent-forward"
echo ""
echo "验证 Hook:"
echo "  openclaw hooks list"
echo ""
echo "重启 Gateway 使 Hook 生效:"
echo "  openclaw gateway restart"
