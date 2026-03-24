#!/bin/bash

# 启动 Codex Agent
# 用法: ./start.sh

cd "$(dirname "$0")"

# 加载 .env 文件
if [ -f .env ]; then
  export $(grep -v '^#' .env | xargs)
  echo "[配置] 已加载 .env"
else
  echo "[警告] .env 文件不存在，使用默认配置"
  echo "       请复制 .env.example 为 .env 并填写配置"
fi

echo "[启动] node agent.js"
exec node agent.js
