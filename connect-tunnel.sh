#!/bin/bash

# 连接服务器 — 建立 SSH 双向隧道
# 反向隧道: 服务器 5173 → 本地 5173 (agent.js 接收 webhook)
# 正向隧道: 本地 18789 → 服务器 18789 (agent.js 调用 Gateway API)

SSH_KEY="/Users/xyr723/Library/Containers/com.tencent.WeWorkMac/Data/Documents/Profiles/B4E2EA297D98A3FEF780695B79DCE7E7/Caches/Files/2026-03/d3f02596d795cb2f9172b2622cd9a984/crayfish-key.pem"
SERVER="root@101.96.196.16"

# 反向隧道: 服务器 5173 → 本地 5173 (webhook 转发)
REVERSE_REMOTE=5173
REVERSE_LOCAL=5173

# 正向隧道: 本地 18789 → 服务器 18789 (Gateway API)
FORWARD_LOCAL=18789
FORWARD_REMOTE=18789

# 检查密钥
if [ ! -f "$SSH_KEY" ]; then
  echo "[错误] SSH 密钥不存在: $SSH_KEY"
  exit 1
fi

chmod 600 "$SSH_KEY"

echo "========================================"
echo "  Codex Agent SSH 双向隧道"
echo "========================================"
echo ""
echo "  [反向] 服务器:${REVERSE_REMOTE} --> 本地:${REVERSE_LOCAL}"
echo "         openclaw Hook 转发 QQ 消息到 agent.js"
echo ""
echo "  [正向] 本地:${FORWARD_LOCAL} --> 服务器:${FORWARD_REMOTE}"
echo "         agent.js 调用 openclaw Gateway API"
echo ""
echo "  服务器: ${SERVER}"
echo ""
echo "  按 Ctrl+C 断开"
echo "========================================"
echo ""

# -R 反向隧道: 服务器端口 → 本地端口
# -L 正向隧道: 本地端口 → 服务器端口
# -N 不执行远程命令，仅建立隧道
exec ssh \
  -i "$SSH_KEY" \
  -R "${REVERSE_REMOTE}:localhost:${REVERSE_LOCAL}" \
  -L "${FORWARD_LOCAL}:localhost:${FORWARD_REMOTE}" \
  -N \
  -o ServerAliveInterval=60 \
  -o ServerAliveCountMax=3 \
  -o ExitOnForwardFailure=yes \
  "$SERVER"
