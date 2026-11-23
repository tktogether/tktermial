#!/usr/bin/env node
// DeepSeek 网页搜索/抓取 MCP 服务器（零依赖，stdio JSON-RPC）。
// 工具：web_search（POST /v1/tools/search）、web_fetch（POST /v1/tools/fetch）。
// 环境变量：DEEPSEEK_API_KEY（必需）；DEEPSEEK_BASE_URL（可选，默认 https://api.deepseek.com）。

import { createInterface } from 'node:readline'

const API_KEY = process.env.DEEPSEEK_API_KEY || ''
const BASE_URL = (process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com').replace(/\/+$/, '')
const PROTOCOL_VERSION = '2024-11-05'
const SERVER_INFO = { name: 'deepseek-search', version: '1.0.0' }

const TOOLS = [
  {
    name: 'web_search',
    description:
      'Search the web via DeepSeek Search API. Returns ranked results with title, URL, snippet, summary, site and date. Supports site:, -site:, quoted phrases in query.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 128, description: 'Search query (1-128 chars).' },
        count: { type: 'integer', minimum: 1, maximum: 50, default: 10, description: 'Number of results (1-50).' },
        ori_question: { type: 'string', maxLength: 128, description: 'Optional original user question for better intent.' },
        localization: { type: 'string', description: 'Optional IP to prefer localized results.' },
        need_content: { type: 'boolean', default: false, description: 'If true, include page content in results.' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'web_fetch',
    description: 'Fetch a web page via DeepSeek Fetch API and return its title and Markdown content.',
    inputSchema: {
      type: 'object',
      properties: { url: { type: 'string', description: 'HTTP/HTTPS URL with host, no credentials.' } },
      required: ['url'],
      additionalProperties: false,
    },
  },
]

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n')
}

function reply(id, result) {
  send({ jsonrpc: '2.0', id, result })
}
function replyError(id, code, message, data) {
  send({ jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) } })
}

function toolText(text, structured) {
  return { content: [{ type: 'text', text }], ...(structured ? { structuredContent: structured } : {}) }
}

function toolError(text) {
  return { isError: true, content: [{ type: 'text', text }] }
}

async function callApi(path, body) {
  if (!API_KEY) throw new Error('DEEPSEEK_API_KEY is not set for deepseek-search MCP server')
  const res = await fetch(`${BASE_URL}${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60000),
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`DeepSeek ${path} HTTP ${res.status}: ${text.slice(0, 300)}`)
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`DeepSeek ${path} returned non-JSON: ${text.slice(0, 300)}`)
  }
}

function formatSearchResults(payload) {
  const results = (payload && payload.results) || []
  if (results.length === 0) return '（无搜索结果）'
  const lines = []
  let budget = 24000
  results.forEach((r, i) => {
    lines.push(`[${i + 1}] ${r.title}`)
    lines.push(`URL: ${r.url}`)
    if (r.site_name) lines.push(`站点: ${r.site_name}${r.date ? ` · ${r.date}` : ''}`)
    if (r.summary) lines.push(`摘要: ${r.summary}`)
    if (r.snippet && r.snippet !== r.summary) lines.push(`片段: ${r.snippet}`)
    if (r.content) {
      const cap = Math.max(0, Math.min(4000, budget))
      const body = r.content.slice(0, cap)
      budget -= body.length
      lines.push(`正文: ${body}${r.content.length > cap ? '…' : ''}`)
    }
    lines.push('')
  })
  return lines.join('\n')
}

async function handleToolCall(name, args) {
  if (name === 'web_search') {
    if (!args || typeof args.query !== 'string' || args.query.trim().length === 0) {
      return toolError('参数错误：query 必填且非空')
    }
    const body = { query: args.query, count: args.count ?? 10, need_content: args.need_content ?? false }
    if (args.ori_question) body.ori_question = args.ori_question
    if (args.localization) body.localization = args.localization
    const payload = await callApi('/v1/tools/search', body)
    const text = formatSearchResults(payload)
    return toolText(text, payload)
  }
  if (name === 'web_fetch') {
    if (!args || typeof args.url !== 'string' || !/^https?:\/\//i.test(args.url)) {
      return toolError('参数错误：url 必须是 http/https 地址')
    }
    const payload = await callApi('/v1/tools/fetch', { url: args.url })
    const title = payload.title || ''
    const content = payload.content || ''
    const cap = content.slice(0, 40000)
    return toolText(`标题: ${title}\n\n${cap}${content.length > cap.length ? '\n…（正文已截断）' : ''}`, payload)
  }
  return toolError(`未知工具：${name}`)
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', async (line) => {
  pending++
  const trimmed = line.trim()
  if (!trimmed) return
  let msg
  try {
    msg = JSON.parse(trimmed)
  } catch {
    return replyError(null, -32700, 'Parse error')
  }
  const { id, method, params } = msg
  try {
    switch (method) {
      case 'initialize':
        return reply(id, {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        })
      case 'notifications/initialized':
        return
      case 'ping':
        return reply(id, {})
      case 'tools/list':
        return reply(id, { tools: TOOLS })
      case 'tools/call': {
        const name = params?.name
        const args = params?.arguments || {}
        const result = await handleToolCall(name, args)
        return reply(id, result)
      }
      case 'shutdown':
        return reply(id, {})
      case 'exit':
        process.exit(0)
      default:
        if (id !== undefined) return replyError(id, -32601, `Method not found: ${method}`)
        return
    }
  } catch (err) {
    const message = err && err.message ? err.message : String(err)
    if (id !== undefined) return replyError(id, -32603, message)
  } finally {
    pending--
  }
})

// stdin 关闭时等待在途调用完成再退出（避免截断 tools/call 的响应）
let pending = 0
rl.on('close', () => {
  const started = Date.now()
  const tick = () => {
    if (pending === 0 || Date.now() - started > 5000) process.exit(0)
    setTimeout(tick, 50)
  }
  tick()
})
process.on('uncaughtException', (e) => {
  process.stderr.write(`deepseek-search fatal: ${e && e.stack ? e.stack : e}\n`)
  process.exit(1)
})
