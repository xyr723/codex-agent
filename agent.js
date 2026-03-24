// agent.js — Codex 安全代理 + QQ Bot 远程审批
// 发送: 直接调用 QQ Open Platform API
// 接收: openclaw Hook 转发消息到 /webhook
import http from 'http'
import https from 'https'
import { exec, spawn } from 'child_process'
import fs from 'fs'
import path from 'path'

// ---------- 加载 .env ----------
try {
  const envFile = fs.readFileSync(path.resolve('.env'), 'utf-8')
  for (const line of envFile.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eqIdx = trimmed.indexOf('=')
    if (eqIdx < 0) continue
    const key = trimmed.slice(0, eqIdx).trim()
    const val = trimmed.slice(eqIdx + 1).trim()
    if (!process.env[key]) process.env[key] = val
  }
} catch {}

// ---------- 配置区 ----------
const PORT = 5173
const LOG_DIR = path.resolve('./agent_logs')
if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR)

// QQ Bot 凭证（QQ 开放平台）
const QQ_APP_ID = process.env.QQ_APP_ID || ''
const QQ_CLIENT_SECRET = process.env.QQ_CLIENT_SECRET || ''

// QQ 管理员 OPENID（用于权限校验和默认消息目标）
const ADMIN_ID = process.env.ADMIN_ID || ''

// 多项目配置: PROJECTS='{"agent":"/Volumes/helllo/project/codex-agent","web":"/Volumes/helllo/project/web"}'
// 也支持单项目: PROJECT_NAME + 当前目录作为默认项目
const PROJECTS = (() => {
  if (process.env.PROJECTS) {
    try { return JSON.parse(process.env.PROJECTS) } catch {}
  }
  const name = process.env.PROJECT_NAME || path.basename(process.cwd())
  return { [name]: process.cwd() }
})()
const DEFAULT_PROJECT = Object.keys(PROJECTS)[0]

// 审批超时时间（毫秒），默认 5 分钟
const APPROVAL_TIMEOUT = Number(process.env.APPROVAL_TIMEOUT) || 5 * 60 * 1000

// 白名单命令（可执行）
const ALLOWED_CMDS = ['ls', 'pwd', 'codex run', 'codex', 'cat', 'echo']

// 黑名单命令（危险）
const DENY_CMDS = ['rm', 'shutdown', 'reboot', 'kill', 'mv', 'sudo']

// ---------- 审批队列 ----------
// key: approvalId, value: { cmd, context, resolve, timer }
const pendingApprovals = new Map()
let approvalCounter = 0

// ---------- 会话管理 ----------
// key: sessionId, value: { process, status, history[], messageType, userId, groupId }
const activeSessions = new Map()
let sessionCounter = 0

// ---------- QQ Open Platform API ----------

const QQ_API_BASE = 'https://api.sgroup.qq.com'
const QQ_TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken'

// Token 缓存
let qqAccessToken = ''
let qqTokenExpiresAt = 0

/** 获取 QQ Bot AccessToken（带缓存） */
async function getQQAccessToken() {
  // 提前 60 秒刷新
  if (qqAccessToken && Date.now() < qqTokenExpiresAt - 60000) {
    return qqAccessToken
  }

  if (!QQ_APP_ID || !QQ_CLIENT_SECRET) {
    throw new Error('未配置 QQ_APP_ID 或 QQ_CLIENT_SECRET')
  }

  const body = JSON.stringify({ appId: QQ_APP_ID, clientSecret: QQ_CLIENT_SECRET })

  const result = await new Promise((resolve, reject) => {
    const req = https.request(QQ_TOKEN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
    }, (res) => {
      let data = ''
      res.on('data', (chunk) => (data += chunk))
      res.on('end', () => {
        try { resolve(JSON.parse(data)) } catch { reject(new Error(`Token 解析失败: ${data}`)) }
      })
    })
    req.on('error', reject)
    req.write(body)
    req.end()
  })

  if (!result.access_token) {
    throw new Error(`Token 获取失败: ${JSON.stringify(result)}`)
  }

  qqAccessToken = result.access_token
  qqTokenExpiresAt = Date.now() + (Number(result.expires_in) || 7200) * 1000
  console.log(`[QQ API] Token 已刷新，有效期 ${result.expires_in}s`)
  return qqAccessToken
}

/** 调用 QQ API */
async function qqApiRequest(method, apiPath, body) {
  const token = await getQQAccessToken()
  const url = `${QQ_API_BASE}${apiPath}`
  const payload = body ? JSON.stringify(body) : ''

  return new Promise((resolve, reject) => {
    const urlObj = new URL(url)
    const options = {
      hostname: urlObj.hostname,
      port: 443,
      path: urlObj.pathname,
      method,
      headers: {
        Authorization: `QQBot ${token}`,
        'Content-Type': 'application/json',
        ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
      },
    }

    const req = https.request(options, (res) => {
      let data = ''
      res.on('data', (chunk) => (data += chunk))
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data)
          if (res.statusCode >= 400) {
            reject(new Error(`QQ API ${res.statusCode}: ${data}`))
          } else {
            resolve(parsed)
          }
        } catch {
          resolve({ raw: data, statusCode: res.statusCode })
        }
      })
    })
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

/**
 * 发送 C2C 私聊消息
 * API: POST /v2/users/{openid}/messages
 */
async function sendC2CMessage(openid, content) {
  return qqApiRequest('POST', `/v2/users/${openid}/messages`, {
    content,
    msg_type: 0,
  })
}

/**
 * 发送群聊消息
 * API: POST /v2/groups/{group_openid}/messages
 */
async function sendGroupMessage(groupOpenid, content) {
  return qqApiRequest('POST', `/v2/groups/${groupOpenid}/messages`, {
    content,
    msg_type: 0,
  })
}

/**
 * 发送消息到指定目标
 * target 格式: openid (C2C) 或 group:GROUP_OPENID (群聊)
 */
async function sendMessage(target, message) {
  if (!QQ_APP_ID) {
    console.log(`[消息] (未配置 QQ API) -> ${target}: ${message.slice(0, 100)}`)
    return { ok: false, error: 'QQ API 未配置' }
  }

  try {
    let result
    if (target.startsWith('group:')) {
      const groupOpenid = target.slice(6)
      result = await sendGroupMessage(groupOpenid, message)
    } else {
      result = await sendC2CMessage(target, message)
    }
    console.log(`[消息] -> ${target}: ${message.slice(0, 80)}...`)
    return { ok: true, ...result }
  } catch (err) {
    console.error(`[消息] 发送失败:`, err.message)
    return { ok: false, error: err.message }
  }
}

/** 向管理员发送消息 */
async function sendToAdmin(message) {
  if (!ADMIN_ID) {
    console.log(`[消息] (未配置管理员) ${message.slice(0, 100)}`)
    return
  }
  return sendMessage(ADMIN_ID, message)
}

/** 根据消息来源回复 */
async function replyToSource(target, message) {
  return sendMessage(target || ADMIN_ID, message)
}

// ---------- 审批流程（支持三种操作：批准/拒绝/修改意见） ----------

/**
 * 发送审批请求到 QQ，等待用户回复
 * 返回: { approved: boolean, feedback?: string }
 */
async function waitApproval(task) {
  const id = ++approvalCounter
  const preview = task.cmd.length > 800 ? task.cmd.slice(0, 800) + '...' : task.cmd
  const context = task.context ? `\n\n[背景]\n${task.context}` : ''

  // 如果有关联的会话，附上最近的 Codex 输出摘要
  let sessionSummary = ''
  if (task.sessionId) {
    const session = activeSessions.get(task.sessionId)
    if (session?.lastOutput) {
      const summary = summarizeCodexOutput(session.lastOutput)
      if (summary) {
        sessionSummary = `\n\n[当前进度]\n${summary}`
      }
    }
  }

  const msg =
    `[${task.project || DEFAULT_PROJECT}] [审批 #${id}]\n` +
    `命令: ${preview}${context}${sessionSummary}\n` +
    `---\n` +
    `回复 "y ${id}" 批准执行\n` +
    `回复 "n ${id}" 拒绝\n` +
    `回复 "r ${id} <你的意见>" 提出修改建议\n` +
    `(${APPROVAL_TIMEOUT / 1000}秒超时)`

  try {
    await sendToAdmin(msg)
    console.log(`[审批 #${id}] 已发送到管理员`)
  } catch (err) {
    console.error(`[审批 #${id}] 发送失败:`, err.message)
    return { approved: false }
  }

  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingApprovals.delete(id)
      console.log(`[审批 #${id}] 超时，自动拒绝`)
      resolve({ approved: false })
    }, APPROVAL_TIMEOUT)

    pendingApprovals.set(id, {
      cmd: task.cmd,
      context: task.context,
      resolve,
      timer,
    })
  })
}

/** 处理用户的审批回复 — 支持 y/n/r（修改意见） */
function handleApprovalReply(text, senderId) {
  const trimmed = text.trim()

  // 匹配 "y 1" / "n 1"
  const ynMatch = trimmed.match(/^([yn])\s+(\d+)$/i)
  if (ynMatch) {
    const approved = ynMatch[1].toLowerCase() === 'y'
    const id = Number(ynMatch[2])
    return resolveApproval(id, senderId, approved, null)
  }

  // 匹配 "r 1 这里应该用 async/await" — 修改意见
  const reviseMatch = trimmed.match(/^r\s+(\d+)\s+(.+)$/is)
  if (reviseMatch) {
    const id = Number(reviseMatch[1])
    const feedback = reviseMatch[2].trim()
    return resolveApproval(id, senderId, false, feedback)
  }

  return null
}

function resolveApproval(id, senderId, approved, feedback) {
  const pending = pendingApprovals.get(id)

  if (!pending) {
    return { handled: false, reason: `审批 #${id} 不存在或已过期` }
  }

  if (ADMIN_ID && String(senderId) !== String(ADMIN_ID)) {
    return { handled: false, reason: '无审批权限' }
  }

  clearTimeout(pending.timer)
  pendingApprovals.delete(id)
  pending.resolve({ approved, feedback })

  const status = approved ? '已批准' : feedback ? '已提出修改意见' : '已拒绝'
  console.log(`[审批 #${id}] ${status} (by ${senderId})${feedback ? `: ${feedback}` : ''}`)
  return { handled: true, approved, feedback, id }
}

// ---------- Codex 交互式会话 ----------

/**
 * 启动 Codex 交互式会话
 * @param {string} prompt - 用户指令
 * @param {string} replyTarget - 回复目标
 * @param {string} [projectName] - 项目名称，不传则用默认项目
 */
function startCodexSession(prompt, replyTarget, projectName) {
  const project = projectName || DEFAULT_PROJECT
  const cwd = PROJECTS[project]
  if (!cwd) {
    return { error: `未知项目: ${project}\n可用: ${Object.keys(PROJECTS).join(', ')}` }
  }

  const id = ++sessionCounter

  console.log(`[${project}] [会话 #${id}] 启动 codex exec (cwd: ${cwd})`)
  console.log(`[${project}] [会话 #${id}] prompt: ${prompt.slice(0, 200)}...`)

  // 将 prompt 写入临时文件，避免命令行参数和 stdin 的各种问题
  const promptFile = path.join(LOG_DIR, `prompt-${id}.txt`)
  fs.writeFileSync(promptFile, prompt)

  // 用 shell 执行: cat prompt | codex exec -
  const proc = spawn('sh', ['-c', `cat "${promptFile}" | codex exec - --json --dangerously-bypass-approvals-and-sandbox -c model_reasoning_effort="medium"`], {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: process.env,
  })

  let outputBuffer = ''

  const session = {
    id,
    project,
    process: proc,
    status: 'running',
    history: [{ role: 'user', content: prompt }],
    replyTarget,
    pendingInput: null,
  }

  activeSessions.set(id, session)

  // 调试: 验证进程创建
  console.log(`[${project}] [会话 #${id}] PID: ${proc.pid}, stdout readable: ${proc.stdout?.readable}, stderr readable: ${proc.stderr?.readable}`)
  proc.on('error', (err) => console.error(`[${project}] [会话 #${id}] spawn error:`, err.message))

  // 记录启动时间和最后活动时间
  session.startedAt = Date.now()
  session.lastActivity = Date.now()
  session.phase = 'MCP 启动中...'

  // 心跳: 每 30 秒检查一次，如果没有新输出就告知用户还在思考
  session._heartbeat = setInterval(async () => {
    if (session.status !== 'running') {
      clearInterval(session._heartbeat)
      return
    }
    const elapsed = Math.round((Date.now() - session.startedAt) / 1000)
    const idle = Math.round((Date.now() - session.lastActivity) / 1000)
    // 超过 30 秒没有新输出才发心跳
    if (idle >= 30) {
      await replyToSource(replyTarget,
        `[${project}] [会话 #${id}] ${session.phase} (${elapsed}s)\n` +
        `s ${id} !stop 可终止`)
    }
  }, 30000)

  // --json 模式下 stdout 输出 JSONL 事件流
  proc.stdout.on('data', async (data) => {
    const chunk = data.toString()
    console.log(`[${project}] [会话 #${id}] stdout chunk (${chunk.length} bytes): ${chunk.slice(0, 200)}`)
    session.lastActivity = Date.now()
    outputBuffer += chunk
    clearTimeout(session._debounce)
    session._debounce = setTimeout(async () => {
      const raw = outputBuffer.trim()
      outputBuffer = ''
      if (!raw) return

      // 更新阶段状态（从 JSONL 事件推断）
      if (raw.includes('"turn.started"')) session.phase = 'AI 推理中...'
      if (raw.includes('"thread.started"')) session.phase = 'AI 推理中...'

      // 解析 JSONL，提取有意义的文本内容
      const text = parseCodexJsonl(raw)
      if (!text) return

      session.phase = '已有输出'
      session.history.push({ role: 'assistant', content: text })
      session.lastOutput = text

      const formatted = formatSessionOutput(text, 3000)
      const msg =
        `[${project}] [会话 #${id}]\n${formatted}\n---\n` +
        `codex@${project} <新指令> 继续\n` +
        `s ${id} !stop 结束`

      await replyToSource(replyTarget, msg)
    }, 1000)
  })

  proc.stderr.on('data', async (data) => {
    session.lastActivity = Date.now()
    const errText = data.toString().trim()
    if (errText) {
      console.log(`[${project}] [会话 #${id}] stderr: ${errText}`)
      // 更新阶段状态
      if (errText.includes('mcp startup: ready')) {
        session.phase = 'AI 推理中...'
      } else if (errText.includes('mcp:') && errText.includes('starting')) {
        session.phase = 'MCP 启动中...'
      } else if (errText.includes('mcp:') && errText.includes('ready')) {
        // 部分 MCP ready，不更新
      }
    }
  })

  proc.on('close', async (code) => {
    session.status = 'ended'
    clearInterval(session._heartbeat)
    const elapsed = Math.round((Date.now() - session.startedAt) / 1000)
    let msg = `[${project}] [会话 #${id}] 已结束 (退出码: ${code}, 耗时: ${elapsed}s)`
    // 如果有最后输出但还没发过，补发
    if (session.lastOutput) {
      const formatted = formatSessionOutput(session.lastOutput, 3000)
      msg += `\n\n${formatted}`
    }
    console.log(msg)
    await replyToSource(replyTarget, msg)
    // 5 分钟后清理
    setTimeout(() => activeSessions.delete(id), 5 * 60 * 1000)
  })

  return { id, project }
}

/** 向 Codex 会话发送输入 */
function sendToSession(sessionId, input) {
  const session = activeSessions.get(sessionId)
  if (!session) return { error: `会话 #${sessionId} 不存在` }
  if (session.status !== 'running') return { error: `会话 #${sessionId} 已结束` }

  if (input === '!stop') {
    session.process.kill()
    session.status = 'ended'
    return { ok: true, message: `会话 #${sessionId} 已终止` }
  }

  session.history.push({ role: 'user', content: input })

  // codex exec 是非交互式的，stdin 已关闭
  // 用户如需追加指令，建议开新会话
  try {
    if (session.process.stdin.writable) {
      session.process.stdin.write(input + '\n')
      return { ok: true }
    }
  } catch {}
  return { error: `会话 #${sessionId} 为非交互模式，请用 "codex <新指令>" 开新会话` }
}

// ---------- 智能摘要 ----------

/**
 * 从 Codex 输出中提取关键信息，生成结构化摘要
 * 包含：已完成的操作、当前状态、待确认的内容
 */
function summarizeCodexOutput(fullOutput) {
  const lines = fullOutput.split('\n')

  // 提取文件变更信息
  const fileChanges = lines.filter(
    (l) => /^\s*(created|modified|deleted|renamed|wrote|updated|reading|editing)\s/i.test(l) ||
      /^\s*[+-]{3}\s/.test(l) ||
      /^diff\s/.test(l)
  )

  // 提取关键操作
  const actions = lines.filter(
    (l) => /^\s*(running|executing|installing|building|testing|fetching)/i.test(l)
  )

  // 提取错误和警告
  const issues = lines.filter(
    (l) => /error|warning|failed|FAIL/i.test(l) && !/\berror\b.*handling/i.test(l)
  )

  // 提取 Codex 的思考/计划
  const thinking = lines.filter(
    (l) => /^(I'll|I will|Let me|I need to|I'm going to|Next|Plan|Step)/i.test(l.trim())
  )

  // 构建摘要
  const parts = []

  if (thinking.length > 0) {
    parts.push('[计划] ' + thinking.slice(-2).map((l) => l.trim()).join(' | '))
  }

  if (actions.length > 0) {
    parts.push('[操作] ' + actions.slice(-3).map((l) => l.trim()).join(', '))
  }

  if (fileChanges.length > 0) {
    parts.push(`[文件变更] ${fileChanges.length} 处`)
  }

  if (issues.length > 0) {
    parts.push('[注意] ' + issues.slice(-2).map((l) => l.trim()).join(' | '))
  }

  return parts.length > 0 ? parts.join('\n') : null
}

/**
 * 格式化 Codex 会话输出为 QQ 消息
 * 策略: 保留最后部分（最新进度）+ 摘要
 */
/**
 * 解析 codex exec --json 输出的 JSONL 事件流，提取可读文本
 * 只保留 assistant 消息、工具调用结果、错误等关键事件
 */
function parseCodexJsonl(raw) {
  const lines = raw.split('\n').filter(Boolean)
  const parts = []

  for (const line of lines) {
    try {
      const ev = JSON.parse(line)
      const type = ev.type || ev.event

      // assistant 输出的文本
      if (type === 'message' && ev.role === 'assistant') {
        const text = Array.isArray(ev.content)
          ? ev.content.filter(c => c.type === 'text').map(c => c.text).join('')
          : ev.content || ''
        if (text) parts.push(text)
      }

      // 工具调用（执行的命令）
      if (type === 'tool_call' || type === 'function_call') {
        const name = ev.name || ev.function?.name
        const args = ev.arguments || ev.function?.arguments
        if (name) parts.push(`[执行] ${name}(${typeof args === 'string' ? args.slice(0, 200) : JSON.stringify(args || {}).slice(0, 200)})`)
      }

      // 工具结果
      if (type === 'tool_result' || type === 'function_result') {
        const output = ev.output || ev.result || ''
        const text = typeof output === 'string' ? output : JSON.stringify(output)
        if (text) parts.push(`[结果] ${text.slice(0, 500)}`)
      }

      // 错误事件
      if (type === 'error') {
        parts.push(`[错误] ${ev.message || JSON.stringify(ev)}`)
      }
    } catch {
      // 非 JSON 行，直接当文本处理
      if (line.trim()) parts.push(line)
    }
  }

  return parts.join('\n').trim()
}

function formatSessionOutput(output, maxLen) {
  if (output.length <= maxLen) return output

  const summary = summarizeCodexOutput(output)

  // 优先显示最后一段输出（最新进度），而不是开头
  const tail = output.slice(-Math.floor(maxLen * 0.7))
  const tailStart = tail.indexOf('\n')
  const cleanTail = tailStart > 0 ? tail.slice(tailStart + 1) : tail

  let result = ''
  if (summary) {
    result += `--- 摘要 ---\n${summary}\n\n--- 最新输出 ---\n`
  } else {
    result += '...(前部已省略)\n\n'
  }
  result += cleanTail

  return result
}

// ---------- 安全检查 ----------

function isSafe(cmd) {
  if (!cmd) return false
  if (DENY_CMDS.some((d) => cmd.includes(d))) return false
  if (!ALLOWED_CMDS.some((a) => cmd.startsWith(a))) return false
  return true
}

// ---------- 工具函数 ----------

function isAdmin(senderId) {
  if (!ADMIN_ID) return true
  const id = String(senderId)
  return id === ADMIN_ID || id.includes(ADMIN_ID) || ADMIN_ID.includes(id)
}

/**
 * 从 openclaw webhook 事件中提取发送者 ID 和回复目标
 * 事件格式来自 openclaw Hook 的 message:received
 */
function parseWebhookEvent(event) {
  const content = event.content || event.message || ''
  const rawSenderId = event.senderId || event.from || event.metadata?.senderId || ''
  const channelId = event.channelId || 'qqbot'

  // 从 "qqbot:c2c:OPENID" 格式中提取纯 OPENID
  const senderId = extractOpenId(rawSenderId)

  // 构建回复目标（需要纯 OPENID 才能调 QQ API）
  let replyTarget = extractOpenId(event.replyTarget || event.from || '') || ADMIN_ID

  return { content, senderId, channelId, replyTarget }
}

/** 从 "qqbot:c2c:OPENID" / "qqbot:group:ID" 等格式提取最后一段 ID */
function extractOpenId(raw) {
  const str = String(raw || '')
  // 格式: qqbot:c2c:OPENID 或 qqbot:group:OPENID
  const parts = str.split(':')
  if (parts.length >= 3 && parts[0] === 'qqbot') {
    const id = parts.slice(2).join(':')
    // 如果是群消息，保留 group: 前缀
    if (parts[1] === 'group') return `group:${id}`
    return id
  }
  return str
}

// ---------- 日志记录 ----------

function logResult(cmd, stdout, stderr) {
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-')
  const logFile = path.join(LOG_DIR, `${timestamp}.log`)
  const logContent = `CMD: ${cmd}\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}\n`
  fs.writeFileSync(logFile, logContent)
}

// ---------- 解析请求体 ----------

function parseBody(req) {
  return new Promise((resolve, reject) => {
    let body = ''
    req.on('data', (chunk) => (body += chunk))
    req.on('end', () => {
      try {
        resolve(JSON.parse(body))
      } catch {
        reject(new Error('JSON parse error'))
      }
    })
    req.on('error', reject)
  })
}

// ---------- HTTP 服务器 ----------

const server = http.createServer(async (req, res) => {
  res.setHeader('Content-Type', 'application/json')

  try {
    // POST /execute — 执行命令（需审批，支持修改意见反馈）
    if (req.method === 'POST' && req.url === '/execute') {
      const data = await parseBody(req)

      let cmd = data.cmd
      if (data.codex) {
        cmd = `codex run "${data.codex}"`
      }

      if (!isSafe(cmd)) {
        res.end(JSON.stringify({ error: 'unsafe command blocked' }))
        return
      }

      const result = await waitApproval({ cmd, context: data.context })

      // 有修改意见 — 返回 feedback 让调用方调整
      if (result.feedback) {
        res.end(
          JSON.stringify({
            status: 'revision_requested',
            feedback: result.feedback,
            original_cmd: cmd,
          })
        )
        return
      }

      if (!result.approved) {
        res.end(JSON.stringify({ error: 'command not approved' }))
        return
      }

      console.log(`[执行] ${cmd}`)
      exec(cmd, { maxBuffer: 1024 * 1024 * 20 }, (err, stdout, stderr) => {
        logResult(cmd, stdout, stderr)
        res.end(
          JSON.stringify({
            status: 'executed',
            stdout,
            stderr: stderr || err?.message,
          })
        )
      })
      return
    }

    // POST /session — 启动 Codex 交互式会话
    if (req.method === 'POST' && req.url === '/session') {
      const data = await parseBody(req)
      const prompt = data.prompt || data.codex

      if (!prompt) {
        res.end(JSON.stringify({ error: 'missing prompt' }))
        return
      }

      const result = startCodexSession(prompt, ADMIN_ID, data.project)

      if (result.error) {
        res.end(JSON.stringify({ error: result.error }))
        return
      }

      const msg =
        `[${result.project}] [会话 #${result.id} 已启动]\n` +
        `指令: ${prompt}\n` +
        `---\n` +
        `你可以通过 QQ 直接和 Codex 对话:\n` +
        `  回复 "s ${result.id} <消息>" 发送反馈\n` +
        `  回复 "s ${result.id} !stop" 结束会话`

      await sendToAdmin(msg)

      res.end(JSON.stringify({ status: 'session_started', session_id: result.id, project: result.project }))
      return
    }

    // POST /webhook — openclaw Hook 转发的消息事件
    if (req.method === 'POST' && req.url === '/webhook') {
      const event = await parseBody(req)
      res.end(JSON.stringify({ ok: true }))

      const { content, senderId, replyTarget } = parseWebhookEvent(event)
      const text = String(content)

      console.log(`[QQ] ${senderId}: ${text}`)

      // 1) 审批回复: y/n/r
      const approvalResult = handleApprovalReply(text, senderId)
      if (approvalResult?.handled) {
        let reply
        if (approvalResult.approved) {
          reply = `[审批 #${approvalResult.id}] 已批准，正在执行...`
        } else if (approvalResult.feedback) {
          reply = `[审批 #${approvalResult.id}] 已发送修改意见: ${approvalResult.feedback}`
        } else {
          reply = `[审批 #${approvalResult.id}] 已拒绝`
        }
        await replyToSource(replyTarget, reply)
        return
      }
      if (approvalResult && !approvalResult.handled) {
        await replyToSource(replyTarget, approvalResult.reason)
        return
      }

      // 2) 会话交互: s <id> <message>
      const sessionMatch = text.match(/^s\s+(\d+)\s+(.+)$/is)
      if (sessionMatch && isAdmin(senderId)) {
        const sessionId = Number(sessionMatch[1])
        const input = sessionMatch[2].trim()
        const result = sendToSession(sessionId, input)

        if (result.error) {
          await replyToSource(replyTarget, result.error)
        } else if (input === '!stop') {
          await replyToSource(replyTarget, result.message)
        }
        return
      }

      // 3) 直接执行命令: exec <命令>
      const execMatch = text.match(/^exec\s+(.+)$/i)
      if (execMatch && isAdmin(senderId)) {
        const cmd = execMatch[1]
        if (!isSafe(cmd)) {
          await replyToSource(replyTarget, `命令被安全策略阻止: ${cmd}`)
          return
        }

        await replyToSource(replyTarget, `正在执行: ${cmd}`)

        exec(cmd, { maxBuffer: 1024 * 1024 * 20 }, async (_err, stdout, stderr) => {
          logResult(cmd, stdout, stderr)
          const output =
            `[${DEFAULT_PROJECT}] [执行结果]\n` +
            `命令: ${cmd}\n` +
            (stdout ? `输出:\n${stdout.slice(0, 1500)}` : '') +
            (stderr ? `\n错误:\n${stderr.slice(0, 500)}` : '')
          await replyToSource(replyTarget, output)
        })
        return
      }

      // 4) 启动 Codex 会话: codex[@项目] <prompt>
      const codexMatch = text.match(/^codex(?:@(\S+))?\s+(.+)$/is)
      if (codexMatch && isAdmin(senderId)) {
        const projectName = codexMatch[1] || undefined
        const prompt = codexMatch[2].trim()
        const result = startCodexSession(prompt, replyTarget, projectName)

        if (result.error) {
          await replyToSource(replyTarget, result.error)
          return
        }

        await replyToSource(
          replyTarget,
          `[${result.project}] [会话 #${result.id} 已启动]\n` +
            `指令: ${prompt}\n` +
            `回复 "s ${result.id} <消息>" 继续对话\n` +
            `回复 "s ${result.id} !stop" 结束`
        )
        return
      }

      // 4.5) 查看可用项目: projects
      if (text.match(/^projects?$/i) && isAdmin(senderId)) {
        const list = Object.entries(PROJECTS)
          .map(([name, dir]) => `  ${name === DEFAULT_PROJECT ? '* ' : '  '}${name} -> ${dir}`)
          .join('\n')
        await replyToSource(replyTarget, `[可用项目]\n${list}\n\n用法: codex@项目名 <指令>`)
        return
      }

      // 5) 帮助/状态
      if (text.match(/^(help|帮助|状态)$/i)) {
        const pendingList = Array.from(pendingApprovals.entries())
          .map(([id, p]) => `  #${id}: ${p.cmd.slice(0, 80)}`)
          .join('\n')

        const sessionList = Array.from(activeSessions.entries())
          .filter(([, s]) => s.status === 'running')
          .map(([id, s]) => `  #${id} [${s.project}]: ${s.history[0]?.content?.slice(0, 60)}`)
          .join('\n')

        const projectList = Object.keys(PROJECTS).join(', ')

        const helpMsg =
          `[Codex Agent]\n` +
          `\n项目: ${projectList} (默认: ${DEFAULT_PROJECT})\n` +
          `\n审批命令:\n` +
          `  y <id>          批准\n` +
          `  n <id>          拒绝\n` +
          `  r <id> <意见>   提出修改建议\n` +
          `\n会话命令:\n` +
          `  codex <指令>          在默认项目启动会话\n` +
          `  codex@项目名 <指令>   在指定项目启动会话\n` +
          `  s <id> <消息>         向会话发送消息\n` +
          `  s <id> !stop          结束会话\n` +
          `  projects              查看可用项目\n` +
          `\n其他:\n` +
          `  exec <命令>     直接执行命令\n` +
          `  help            显示帮助\n` +
          `\n待审批 (${pendingApprovals.size}):\n` +
          (pendingList || '  (无)') +
          `\n活跃会话 (${activeSessions.size}):\n` +
          (sessionList || '  (无)')

        await replyToSource(replyTarget, helpMsg)
      }
      return
    }

    // GET /health — 健康检查
    if (req.method === 'GET' && req.url === '/health') {
      res.end(
        JSON.stringify({
          status: 'alive',
          projects: Object.keys(PROJECTS),
          default_project: DEFAULT_PROJECT,
          port: PORT,
          pending_approvals: pendingApprovals.size,
          active_sessions: activeSessions.size,
          admin_id: ADMIN_ID || '(未配置)',
          qq_app_id: QQ_APP_ID ? '已配置' : '(未配置)',
        })
      )
      return
    }

    // GET /pending — 查看待审批和活跃会话
    if (req.method === 'GET' && req.url === '/pending') {
      const approvals = Array.from(pendingApprovals.entries()).map(([id, p]) => ({
        id,
        cmd: p.cmd,
      }))
      const sessions = Array.from(activeSessions.entries())
        .filter(([, s]) => s.status === 'running')
        .map(([id, s]) => ({
          id,
          prompt: s.history[0]?.content,
          turns: s.history.length,
        }))
      res.end(JSON.stringify({ pending_approvals: approvals, active_sessions: sessions }))
      return
    }

    res.writeHead(404)
    res.end(JSON.stringify({ error: 'Not Found' }))
  } catch (err) {
    console.error('[错误]', err)
    res.writeHead(500)
    res.end(JSON.stringify({ error: err.message }))
  }
})

// ---------- 启动 ----------

server.listen(PORT, () => {
  console.log(`[启动] Codex Agent 监听端口: ${PORT}`)
  console.log(`[配置] QQ AppID: ${QQ_APP_ID ? '已配置' : '(未配置)'}`)
  console.log(`[配置] 管理员 OPENID: ${ADMIN_ID || '(未配置)'}`)
  console.log(`[配置] 审批超时: ${APPROVAL_TIMEOUT / 1000}秒`)
  console.log('')
  console.log('[路由]')
  console.log('  POST /execute  -- 提交命令（需审批，支持修改意见）')
  console.log('  POST /session  -- 启动 Codex 交互式会话')
  console.log('  POST /webhook  -- openclaw Hook 消息转发')
  console.log('  GET  /health   -- 健康检查')
  console.log('  GET  /pending  -- 查看待审批和活跃会话')
  console.log('')
  console.log('[QQ 命令]')
  console.log('  y <id>          -- 批准审批')
  console.log('  n <id>          -- 拒绝审批')
  console.log('  r <id> <意见>   -- 提出修改建议')
  console.log('  codex <指令>    -- 启动 Codex 交互会话')
  console.log('  s <id> <消息>   -- 向会话发送消息/反馈')
  console.log('  s <id> !stop    -- 结束会话')
  console.log('  exec <命令>     -- 直接执行命令')
  console.log('  help            -- 显示帮助')
})
