/**
 * dsh-pikpak-drive — host half.
 *
 * Serves `/api/pikpak-drive/*` for the browser half:
 *   GET  /api/pikpak-drive/status            tool availability + target session info
 *   GET  /api/pikpak-drive/list?parent=&token=  one PikPak folder page
 *   POST /api/pikpak-drive/import            pull one file into a conversation
 *
 * PikPak itself is reached through the already-wired MCP tools
 * (`mcp__pikpak__ls` / `mcp__pikpak__get`) via the host tools service, so this
 * plugin owns no credentials and adds no second MCP connection.
 *
 * @module dsh-pikpak-drive
 */

import { createReadStream, createWriteStream } from 'node:fs'
import { access, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { randomUUID } from 'node:crypto'

export const name = 'pikpak-drive'
export const version = '0.1.2'

/** Route namespace owned by this plugin. */
const PREFIX = '/api/pikpak-drive'
const TOOL_LS = 'mcp__pikpak__ls'
const TOOL_GET = 'mcp__pikpak__get'
const MAX_JSON_BODY = 64 * 1024
/** Sub-folder created under the session workspace for editable copies. */
const WORKSPACE_SUBDIR = 'PikPak'
/** PikPak folder page size requested from the MCP tool. */
const PAGE_SIZE = 100

/**
 * Register the HTTP surface once the host web server exists.
 * @param ctx - Cordis context of this plugin fiber.
 */
export function apply(ctx) {
  ctx.inject(['webServer'], scoped => {
    const web = scoped.webServer
    if (!web || typeof web.register !== 'function') return undefined
    const dispose = web.register({
      kind: 'prefix',
      path: PREFIX,
      handler: (req, res) => handleRequest(ctx, req, res),
    })
    return dispose
  })
}

/**
 * Dispatch one request under {@link PREFIX}.
 * @param ctx - plugin context (used to resolve host services lazily).
 * @param req - incoming HTTP request.
 * @param res - outgoing HTTP response.
 * @returns nothing; the response is written here.
 */
async function handleRequest(ctx, req, res) {
  const controller = new AbortController()
  const abort = () => controller.abort()
  res.on('close', abort)

  let route = '/'
  try {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    route = url.pathname.slice(PREFIX.length) || '/'
    const method = (req.method ?? 'GET').toUpperCase()

    if (method === 'GET' && route === '/status') {
      sendJson(res, 200, await buildStatus(ctx, url))
      return
    }
    if (method === 'GET' && route === '/list') {
      sendJson(res, 200, await handleList(ctx, url, controller.signal))
      return
    }
    if (method === 'POST' && route === '/import') {
      const body = await readJsonBody(req)
      sendJson(res, 200, await handleImport(ctx, body, controller.signal))
      return
    }
    sendJson(res, 404, { ok: false, error: `未知路由: ${method} ${route}` })
  } catch (error) {
    if (controller.signal.aborted) return
    const status = Number(error?.statusCode) || 500
    sendJson(res, status, { ok: false, route, error: describeError(error) })
  } finally {
    res.off('close', abort)
  }
}

/**
 * Report whether the PikPak MCP tools are reachable, plus the workspace of the
 * session the panel is pointed at.
 * @param ctx - plugin context.
 * @param url - request URL carrying an optional `sessionId`.
 * @returns the status payload.
 */
async function buildStatus(ctx, url) {
  const tools = service(ctx, 'tools')
  const availability = {}
  for (const [key, toolName] of [['ls', TOOL_LS], ['get', TOOL_GET]]) {
    availability[key] = hasTool(tools, toolName)
  }
  const sessionId = url.searchParams.get('sessionId') ?? ''
  const resolved = sessionId ? await resolveWorkspace(ctx, sessionId) : { agent: undefined, cwd: undefined }
  return {
    ok: true,
    plugin: name,
    version,
    tools: availability,
    sessionId: sessionId || null,
    sessionReady: Boolean(resolved.agent),
    workspace: resolved.cwd ?? null,
  }
}

/**
 * List one PikPak folder page.
 * @param ctx - plugin context.
 * @param url - request URL (`parent`, `token`).
 * @param signal - abort signal tied to the HTTP connection.
 * @returns the folder page in the panel's entry shape.
 */
async function handleList(ctx, url, signal) {
  const parent = url.searchParams.get('parent') ?? ''
  const token = url.searchParams.get('token') ?? ''
  const sessionId = url.searchParams.get('sessionId') ?? ''
  const args = { parent_id: parent, limit: PAGE_SIZE, raw: true }
  if (token) args.token = token

  const payload = await callTool(ctx, TOOL_LS, args, signal)
  const root = payload.json ?? {}
  const items = pickEntries(root)
  const nextToken = firstString(root, ['next_page_token', 'nextPageToken', 'next_token', 'nextToken']) ?? null
  return {
    ok: true,
    parent,
    entries: items.map(mapEntry).filter(entry => entry.id),
    nextToken,
  }
}

/**
 * Download one PikPak file and deliver it into a conversation.
 *
 * `mode: 'attach'` stages the bytes as a read-only conversation attachment;
 * `mode: 'workspace'` writes an editable copy under `<session cwd>/PikPak/`.
 * With `attach: true` in workspace mode the copy is attached as well.
 * @param ctx - plugin context.
 * @param body - request body (`sessionId`, `fileId`, `mode`, `attach`, `note`).
 * @param signal - abort signal tied to the HTTP connection.
 * @returns the delivery receipt.
 */
async function handleImport(ctx, body, signal) {
  const sessionId = String(body?.sessionId ?? '').trim()
  const fileId = String(body?.fileId ?? '').trim()
  const mode = body?.mode === 'workspace' ? 'workspace' : 'attach'
  const attachCopy = mode === 'workspace' ? body?.attach === true : true
  if (!sessionId) throw httpError(400, '缺少 sessionId：找不到目前對話')
  if (!fileId) throw httpError(400, '缺少 fileId')
  const resolved = await resolveWorkspace(ctx, sessionId)
  const agent = resolved.agent

  const payload = await callTool(ctx, TOOL_GET, { id: fileId, url_type: 'download' }, signal)
  let source = pickFileInfo(payload.json ?? {})
  if (!source.downloadUrl) {
    const all = await callTool(ctx, TOOL_GET, { id: fileId, url_type: 'all' }, signal)
    source = { ...pickFileInfo(all.json ?? {}), downloadUrl: source.downloadUrl ?? pickFileInfo(all.json ?? {}).downloadUrl }
  }
  const name = source.name || `pikpak-${fileId.slice(0, 8) || 'file'}`
  if (!source.downloadUrl) throw httpError(502, `PikPak 沒有回傳「${name}」的下載連結`)
  if (source.kind === 'folder') throw httpError(400, `「${name}」是資料夾，請選擇檔案`)

  const response = await fetchDownload(source.downloadUrl, signal)
  const total = Number(response.headers.get('content-length')) || source.size || 0

  if (mode === 'attach') {
    const receipt = await attachToConversation(ctx, {
      sessionId,
      name,
      data: Readable.fromWeb(response.body),
      signal,
    })
    const note = String(body?.note ?? '').trim()
      || `已從 PikPak 附加檔案「${name}」${total ? `（${formatSize(total)}）` : ''}，作為唯讀參考。`
    await sendPrompt(ctx, sessionId, [{ type: 'text', text: note }, { type: 'file', receiptId: receipt.receiptId }], signal)
    return { ok: true, mode, name, size: total, receiptId: receipt.receiptId, sessionId }
  }

  if (!agent) throw httpError(404, '找不到指定的對話（sessionId）')
  const cwd = resolved.cwd
  if (!cwd) throw httpError(400, '此對話尚未指定工作區，無法儲存可編輯副本')
  const dir = join(cwd, WORKSPACE_SUBDIR)
  await mkdir(dir, { recursive: true })
  const target = await uniquePath(dir, name)
  await pipeline(Readable.fromWeb(response.body), createWriteStream(target))

  const relative = target.slice(cwd.length).replace(/^[\\/]+/, '').replace(/\\/g, '/')
  const note = String(body?.note ?? '').trim()
    || `已將 PikPak 檔案「${name}」${total ? `（${formatSize(total)}）` : ''}下載到工作區：${relative}。請直接讀取並修改這個檔案。`
  const content = [{ type: 'text', text: note }]
  let receiptId
  if (attachCopy) {
    const receipt = await attachToConversation(ctx, {
      sessionId,
      name,
      data: createReadStream(target),
      signal,
    })
    receiptId = receipt.receiptId
    content.push({ type: 'file', receiptId })
  }
  await sendPrompt(ctx, sessionId, content, signal)
  return { ok: true, mode, name, size: total, savedPath: target, savedRelative: relative, receiptId, sessionId }
}

/**
 * Stage one download as a conversation attachment.
 * @param ctx - plugin context.
 * @param options - session, display name, response stream and abort signal.
 * @returns the upload receipt (`receiptId` + stored file reference).
 */
async function attachToConversation(ctx, { sessionId, name, data, signal }) {
  const uploads = service(ctx, 'fileUploads')
  if (!uploads || typeof uploads.uploadStream !== 'function') {
    throw httpError(503, 'DSH 檔案上傳服務不可用（fileUploads.uploadStream）')
  }
  const value = await uploads.uploadStream({
    sessionId,
    name,
    data,
    signal,
  })
  if (!value?.receiptId) throw httpError(502, '附件暫存失敗：沒有取得 receiptId')
  return value
}

/**
 * Queue one prompt made of already-staged content parts.
 * @param ctx - plugin context.
 * @param sessionId - target conversation.
 * @param content - prompt parts (text / file receipts).
 * @param signal - abort signal.
 */
async function sendPrompt(ctx, sessionId, content, signal) {
  const controller = service(ctx, 'sessionController')
  if (!controller || typeof controller.prompt !== 'function') {
    throw httpError(503, 'DSH 對話服務不可用（sessionController.prompt）')
  }
  await controller.prompt({ requestId: randomUUID(), sessionId, mode: 'queue', content }, signal)
}

/**
 * Invoke one MCP tool and decode its payload.
 *
 * The tool definition is executed directly instead of through `tools.execute(...)`: the
 * agent-facing pipeline (permissions, auto-review) expects a pending tool call in a
 * conversation log, which a panel request never has. The definition only needs its
 * abort signal, so a bare execution context is enough.
 * @param ctx - plugin context.
 * @param toolName - registered tool name.
 * @param args - tool arguments.
 * @param signal - abort signal.
 * @returns the tool text, decoded JSON (when the text is JSON) and raw value.
 */
async function callTool(ctx, toolName, args, signal) {
  const tools = service(ctx, 'tools')
  if (!tools || typeof tools.get !== 'function') {
    throw httpError(503, 'DSH 工具服務不可用（tools.get）')
  }
  const definition = lookupTool(tools, toolName)
  if (!definition) {
    throw httpError(503, `找不到 PikPak MCP 工具 ${toolName}：請確認 PikPak MCP 已連線`)
  }
  if (typeof definition.execute !== 'function') {
    throw httpError(503, `工具 ${toolName} 沒有可執行的實作`)
  }
  const invocation = args ?? {}
  const execution = {
    callId: `pikpak-drive-${randomUUID()}`,
    name: toolName,
    arguments: invocation,
    signal,
  }
  let value
  try {
    value = await definition.execute(invocation, execution)
  } catch (error) {
    throw httpError(502, `工具 ${toolName} 執行失敗：${describeError(error)}`)
  }
  const content = Array.isArray(value?.content) ? value.content : []
  const text = collectText(content)
  return { text, json: parseJsonLoose(text), value }
}

/**
 * Fetch a PikPak download URL as a byte stream.
 * @param url - signed download URL.
 * @param signal - abort signal.
 * @returns the successful response (body still unread).
 */
async function fetchDownload(url, signal) {
  let response
  try {
    response = await fetch(url, {
      signal,
      redirect: 'follow',
      headers: { 'user-agent': 'dsh-pikpak-drive/0.1' },
    })
  } catch (error) {
    throw httpError(502, `PikPak 下載連線失敗：${describeError(error)}`)
  }
  if (!response.ok) throw httpError(502, `PikPak 下載失敗：HTTP ${response.status}`)
  if (!response.body) throw httpError(502, 'PikPak 回傳空內容')
  return response
}

/**
 * Resolve a host service by name without assuming it already mounted.
 * @param ctx - plugin context.
 * @param serviceName - Cordis service name.
 * @returns the service instance or undefined.
 */
function service(ctx, serviceName) {
  try {
    const viaGet = typeof ctx?.get === 'function' ? ctx.get(serviceName) : undefined
    if (viaGet) return viaGet
  } catch {
    // A service can be declared later; fall through to the property lookup.
  }
  try {
    return ctx?.[serviceName]
  } catch {
    return undefined
  }
}

/**
 * Find a registered tool, preferring the direct lookup and falling back to the listing.
 * @param tools - host tools service.
 * @param toolName - tool name to resolve.
 * @returns the definition or undefined.
 */
function lookupTool(tools, toolName) {
  if (!tools) return undefined
  try {
    const direct = typeof tools.get === 'function' ? tools.get(toolName) : undefined
    if (direct) return direct
  } catch {
    // Scoped lookups may reject; fall back to the flat listing.
  }
  try {
    const all = typeof tools.getAll === 'function' ? tools.getAll() : []
    return Array.isArray(all) ? all.find(tool => tool?.name === toolName) : undefined
  } catch {
    return undefined
  }
}

/**
 * Whether the tools registry currently exposes a tool by name.
 * @param tools - host tools service.
 * @param toolName - tool name to look for.
 * @returns true when callable.
 */
function hasTool(tools, toolName) {
  if (!tools) return false
  try {
    if (typeof tools.get === 'function' && tools.get(toolName)) return true
  } catch {
    // Scoped lookups may reject; fall back to the flat listing.
  }
  try {
    const all = typeof tools.getAll === 'function' ? tools.getAll() : []
    return Array.isArray(all) && all.some(tool => tool?.name === toolName)
  } catch {
    return false
  }
}

/**
 * Resolve the Agent of a session, when that session is awake.
 * @param ctx - plugin context.
 * @param sessionId - session id.
 * @returns the Agent or undefined.
 */
function resolveAgent(ctx, sessionId) {
  const agents = service(ctx, 'agents')
  try {
    return typeof agents?.get === 'function' ? agents.get(sessionId) : undefined
  } catch {
    return undefined
  }
}

/**
 * Resolve a session's workspace directory, resuming a sleeping session when needed.
 * @param ctx - plugin context.
 * @param sessionId - session id.
 * @returns the live Agent (when resolvable) and its working directory.
 */
async function resolveWorkspace(ctx, sessionId) {
  const awake = resolveAgent(ctx, sessionId)
  const awakeCwd = sessionCwd(awake)
  if (awakeCwd) return { agent: awake, cwd: awakeCwd }
  const controller = service(ctx, 'sessionController')
  if (controller && typeof controller.resolveAgent === 'function') {
    try {
      const found = await controller.resolveAgent(sessionId)
      if (found && found.agent) return { agent: found.agent, cwd: sessionCwd(found.agent) }
    } catch {
      // A session that cannot be resumed has no workspace to write into.
    }
  }
  return { agent: awake, cwd: undefined }
}

/**
 * Read a session's workspace directory from its header.
 * @param agent - session agent, when awake.
 * @returns the absolute cwd or undefined.
 */
function sessionCwd(agent) {
  const session = agent?.session
  const cwd = session?.header?.cwd ?? session?.meta?.cwd ?? session?.cwd
  return typeof cwd === 'string' && cwd ? cwd : undefined
}

/**
 * Concatenate the text blocks of one tool result.
 * @param content - result content blocks.
 * @returns joined text.
 */
function collectText(content) {
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
    .trim()
}

/**
 * Decode JSON that may arrive bare or wrapped in prose.
 * @param text - tool output.
 * @returns the decoded value, or undefined.
 */
function parseJsonLoose(text) {
  if (!text) return undefined
  try {
    return JSON.parse(text)
  } catch {
    // Accept fenced or prose-wrapped JSON by slicing at the outer braces.
  }
  const start = text.search(/[[{]/)
  if (start < 0) return undefined
  const end = Math.max(text.lastIndexOf('}'), text.lastIndexOf(']'))
  if (end <= start) return undefined
  try {
    return JSON.parse(text.slice(start, end + 1))
  } catch {
    return undefined
  }
}

/**
 * Find the entry array of a PikPak listing payload.
 * @param root - decoded listing payload.
 * @returns raw entry objects.
 */
function pickEntries(root) {
  if (Array.isArray(root)) return root
  if (!root || typeof root !== 'object') return []
  const candidates = ['items', 'files', 'list', 'entries', 'children', 'data', 'result']
  for (const key of candidates) {
    const value = root[key]
    if (Array.isArray(value)) return value
    if (value && typeof value === 'object') {
      const nested = pickEntries(value)
      if (nested.length) return nested
    }
  }
  for (const value of Object.values(root)) {
    if (Array.isArray(value) && value.every(item => item && typeof item === 'object')) return value
  }
  return []
}

/**
 * Normalize one PikPak entry for the panel.
 * @param item - raw entry.
 * @returns the panel entry.
 */
function mapEntry(item) {
  const kindRaw = String(item?.kind ?? item?.type ?? item?.file_type ?? '')
  const isFolder = /folder/i.test(kindRaw) || item?.is_folder === true || item?.folder === true
  const sizeValue = parseSizeValue(item?.size ?? item?.size_bytes ?? 0)
  const mimeType = firstString(item, ['mime_type', 'mimeType']) ?? null
  return {
    id: String(item?.id ?? item?.file_id ?? item?.fileId ?? ''),
    name: String(item?.name ?? item?.file_name ?? item?.fileName ?? item?.title ?? '(未命名)'),
    kind: isFolder ? 'folder' : 'file',
    size: sizeValue,
    mimeType,
    mediaType: mediaCategory(mimeType, isFolder),
    thumbnail: safeHttpUrl(firstString(item, ['thumbnail_link', 'thumbnailLink', 'thumbnail', 'thumb'])),
    icon: safeHttpUrl(firstString(item, ['icon_link', 'iconLink', 'icon'])),
    modified: item?.modified ?? item?.modified_time ?? item?.modifiedTime ?? null,
  }
}

/**
 * Bucket a MIME type into a coarse media category for icon/thumbnail selection.
 * @param mimeType - raw MIME type.
 * @param isFolder - whether the entry is a folder.
 * @returns 'folder' | 'image' | 'video' | 'audio' | 'file'.
 */
function mediaCategory(mimeType, isFolder) {
  if (isFolder) return 'folder'
  if (!mimeType || typeof mimeType !== 'string') return 'file'
  if (mimeType.startsWith('image/')) return 'image'
  if (mimeType.startsWith('video/')) return 'video'
  if (mimeType.startsWith('audio/')) return 'audio'
  return 'file'
}

/**
 * Keep only absolute http(s) URLs so the browser never renders a broken src.
 * @param value - candidate URL.
 * @returns the URL or null.
 */
function safeHttpUrl(value) {
  return typeof value === 'string' && /^https?:\/\//i.test(value) ? value : null
}

/**
 * Extract the download URL, name and size of one file payload.
 * @param root - decoded `get` payload.
 * @returns the file facts.
 */
function pickFileInfo(root) {
  const info = {
    downloadUrl: firstString(root, ['download_url', 'downloadUrl', 'download_url_url']),
    name: firstString(root, ['name', 'file_name', 'fileName', 'title']) ?? '',
    size: parseSizeValue(firstString(root, ['size', 'size_bytes', 'file_size'])),
    kind: 'file',
  }
  const kindText = firstString(root, ['kind', 'type', 'file_type'])
  if (kindText) info.kind = /folder/i.test(kindText) ? 'folder' : 'file'
  if (!info.downloadUrl) {
    const play = firstString(root, ['play_url', 'playUrl'])
    const href = firstUrl(root)
    info.downloadUrl = play ?? href ?? undefined
  }
  return info
}

/**
 * Parse a byte count that may arrive as a number or as a human size string
 * ("56.34 MB", "-", "1.59 GB").
 * @param value - raw size value.
 * @returns bytes, or 0 when unknown.
 */
function parseSizeValue(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : 0
  if (typeof value !== 'string') return 0
  const text = value.trim()
  const match = /^([\d.]+)\s*([KMGT]?B?)$/i.exec(text)
  if (!match) return 0
  const amount = Number(match[1])
  if (!Number.isFinite(amount)) return 0
  const unit = match[2].toUpperCase()
  const scale = { '': 1, B: 1, KB: 1024, K: 1024, MB: 1024 ** 2, M: 1024 ** 2, GB: 1024 ** 3, G: 1024 ** 3, TB: 1024 ** 4, T: 1024 ** 4 }[unit]
  return scale ? Math.round(amount * scale) : 0
}

/**
 * Depth-first lookup of the first string under one of the given keys.
 * @param root - payload to walk.
 * @param keys - candidate property names, in priority order.
 * @returns the value or undefined.
 */
function firstString(root, keys) {
  const stack = [root]
  const seen = new Set()
  while (stack.length) {
    const current = stack.pop()
    if (!current || typeof current !== 'object' || seen.has(current)) continue
    seen.add(current)
    for (const key of keys) {
      const value = current[key]
      if (typeof value === 'string' && value) return value
    }
    for (const value of Object.values(current)) {
      if (value && typeof value === 'object') stack.push(value)
    }
  }
  return undefined
}

/**
 * Depth-first lookup of the first absolute URL in a payload.
 * @param root - payload to walk.
 * @returns the URL or undefined.
 */
function firstUrl(root) {
  const stack = [root]
  const seen = new Set()
  while (stack.length) {
    const current = stack.pop()
    if (!current || typeof current !== 'object' || seen.has(current)) continue
    seen.add(current)
    for (const value of Object.values(current)) {
      if (typeof value === 'string' && /^https?:\/\//i.test(value)) return value
      if (value && typeof value === 'object') stack.push(value)
    }
  }
  return undefined
}

/**
 * Pick a free file path inside a directory.
 * @param dir - target directory.
 * @param name - desired file name.
 * @returns an unused absolute path.
 */
async function uniquePath(dir, name) {
  const safe = sanitizeFileName(name)
  const dot = safe.lastIndexOf('.')
  const stem = dot > 0 ? safe.slice(0, dot) : safe
  const ext = dot > 0 ? safe.slice(dot) : ''
  let candidate = join(dir, safe)
  for (let index = 2; ; index += 1) {
    try {
      await access(candidate)
    } catch {
      return candidate
    }
    candidate = join(dir, `${stem} (${index})${ext}`)
  }
}

/**
 * Make a file name safe on Windows and POSIX.
 * @param name - remote file name.
 * @returns the sanitized name.
 */
function sanitizeFileName(name) {
  const cleaned = String(name)
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/^\.+/, '')
    .replace(/[. ]+$/, '')
    .trim()
  return cleaned || 'pikpak-file'
}

/**
 * Human-readable byte size.
 * @param bytes - size in bytes.
 * @returns formatted size.
 */
function formatSize(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value >= 10 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`
}

/**
 * Build a request error carrying an HTTP status.
 * @param statusCode - HTTP status.
 * @param message - user-facing message.
 * @returns the error.
 */
function httpError(statusCode, message) {
  const error = new Error(message)
  error.statusCode = statusCode
  return error
}

/**
 * Flatten an unknown error into a message.
 * @param error - thrown value.
 * @returns message text.
 */
function describeError(error) {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  return String(error)
}

/**
 * Read a small JSON request body.
 * @param req - incoming request.
 * @returns the decoded body.
 */
async function readJsonBody(req) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > MAX_JSON_BODY) throw httpError(413, '請求內容過大')
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text) return {}
  try {
    return JSON.parse(text)
  } catch {
    throw httpError(400, '請求內容不是合法 JSON')
  }
}

/**
 * Write one JSON response.
 * @param res - outgoing response.
 * @param status - HTTP status.
 * @param body - JSON-serializable body.
 */
function sendJson(res, status, body) {
  if (res.writableEnded) return
  const text = JSON.stringify(body)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(text)
}
