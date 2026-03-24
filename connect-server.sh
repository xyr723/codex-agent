#!/bin/bash

# 服务器连接脚本 - 自动建立 SSH 隧道

SSH_KEY="/Users/xyr723/Library/Containers/com.tencent.WeWorkMac/Data/Documents/Profiles/B4E2EA297D98A3FEF780695B79DCE7E7/Caches/Files/2026-03/d3f02596d795cb2f9172b2622cd9a984/crayfish-key.pem"
SERVER="root@101.96.196.16"
LOCAL_PORT=3000
REMOTE_PORT=5173

# 检查密钥文件是否存在
if [ ! -f "$SSH_KEY" ]; then
  echo "❌ SSH 密钥不存在: $SSH_KEY"
  exit 1
fi

# 设置密钥权限
chmod 600 "$SSH_KEY"

echo "🚀 正在连接服务器..."
echo "   本地端口: $LOCAL_PORT"
echo "   远程端口: $REMOTE_PORT"
echo ""
echo "📋 连接命令:"
echo "ssh -i $SSH_KEY -R $REMOTE_PORT:localhost:$LOCAL_PORT $SERVER"
echo ""
echo "按 Ctrl+C 断开连接"
echo ""

# 建立 SSH 隧道
exec ssh -i "$SSH_KEY" -R "${REMOTE_PORT}:localhost:${LOCAL_PORT}" "$SERVER"
