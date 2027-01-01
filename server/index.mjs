// Production server for Render (Node Web Service).
// Serves the built Vite app in dist/ and keeps the same server-side
// proxies that the Vite dev/preview plugin provided:
//   - POST /api/verify-beneficiary   BankLookup verification proxy
//   - POST /api/vietqr/lookup        BankLookup QR/account lookup proxy
//   - /vqr/*                         reverse proxy to the VietQR Reader API
// Falls back to index.html for client-side (SPA) route refreshes.

import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const DIST = path.join(ROOT, 'dist')
const PORT = Number(process.env.PORT || 5173)

// 静态文件与请求体大小上限，避免异常请求打爆内存。
const MAX_JSON_BODY = 8 * 1024
const MAX_PROXY_BODY = 20 * 1024 * 1024

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.traineddata': 'application/octet-stream',
  '.map': 'application/json'
}

const LOOKUP_ERROR_MESSAGES = {
  OUT_OF_CREDIT: 'Tài khoản tra cứu đã hết credit. Vui lòng nạp thêm credit cho dịch vụ BankLookup.',
  IP_NOT_ALLOWED: 'IP hiện tại chưa được cho phép. Vui lòng thêm IP vào whitelist của dịch vụ tra cứu.',
  ACCOUNT_BLACKLIST: 'Số tài khoản này không được phép tra cứu.',
  CANNOT_INVOKE_SERVICE: 'Nhà cung cấp tra cứu tạm thời không phản hồi, vui lòng thử lại sau.',
  TOO_MANY_REQUESTS: 'Quá nhiều yêu cầu tra cứu, vui lòng thử lại sau ít phút.',
  NOT_FOUND: 'Không tìm thấy tên chủ tài khoản cho số tài khoản này.',
  BAD_CREDENTIALS: 'Dịch vụ tra cứu từ chối yêu cầu (BAD_CREDENTIALS). Thường do IP chưa nằm trong whitelist hoặc quyền tra cứu chưa được kích hoạt. Vui lòng kiểm tra tại banklookup.net.',
  API_INFO_NOT_FOUND: 'Không tìm thấy thông tin API Key. Vui lòng kiểm tra lại API Key / API Secret tại banklookup.net.'
}

function mapLookupError(code, msg) {
  const key = String(msg || '').trim().toUpperCase()
  if (LOOKUP_ERROR_MESSAGES[key]) return LOOKUP_ERROR_MESSAGES[key]
  if (code === 402) return LOOKUP_ERROR_MESSAGES.OUT_OF_CREDIT
  if (code === 403) return LOOKUP_ERROR_MESSAGES.IP_NOT_ALLOWED
  if (code === 429) return LOOKUP_ERROR_MESSAGES.TOO_MANY_REQUESTS
  if (code === 422) return LOOKUP_ERROR_MESSAGES.NOT_FOUND
  return 'Không tra cứu được tên chủ tài khoản'
}

const apiKey = String(process.env.BANKLOOKUP_API_KEY || '').trim()
const apiSecret = String(process.env.BANKLOOKUP_API_SECRET || '').trim()
const sandbox = /^(1|true|yes)$/i.test(String(process.env.BANKLOOKUP_SANDBOX || '').trim())
const lookupBase = sandbox ? 'https://api.banklookup.net/sandbox' : 'https://api.banklookup.net'
const readerBase = String(process.env.VIETQR_READER_BASE_URL || 'http://127.0.0.1:8000').replace(/\/+$/, '')

function sendJson(res, status, data, options = {}) {
  // 响应头已发出时再写一次会抛 ERR_HTTP_HEADERS_SENT，导致整个进程退出。
  if (res.headersSent) {
    if (!res.writableEnded) res.end()
    return
  }
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  }
  // 请求体没读完就拒绝时，连接里还残留着未消费的请求数据，
  // 复用该连接的下一次请求会读到错位的数据并一直挂着。
  // 明确要求关闭连接，让客户端另开新连接。
  if (options.close) headers.Connection = 'close'
  res.writeHead(status, headers)
  res.end(JSON.stringify(data))
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = ''
    let size = 0
    let tooLarge = false
    req.setEncoding('utf8')
    req.on('data', (chunk) => {
      size += Buffer.byteLength(chunk)
      if (size > MAX_JSON_BODY) tooLarge = true
      else if (!tooLarge) body += chunk
    })
    req.on('end', () => {
      if (tooLarge) {
        const error = new Error('Request body is too large')
        error.status = 413
        reject(error)
        return
      }
      try {
        resolve(JSON.parse(body || '{}'))
      } catch {
        const error = new Error('Invalid JSON body')
        error.status = 400
        reject(error)
      }
    })
    req.on('error', reject)
  })
}

async function handleLookup(req, res, verifyEndpoint) {
  const reject = (status, message) => sendJson(
    res,
    status,
    verifyEndpoint ? { verified: false, error: message } : { message },
    // 请求体没读完就返回时，连接里还留着未消费的数据，
    // 复用该连接的下一次请求会读到错位数据并一直挂着，必须关闭连接。
    { close: !req.complete }
  )
  if (req.method !== 'POST') return reject(405, 'Chỉ hỗ trợ POST')
  if (!apiKey || !apiSecret) {
    return reject(503, 'Thiếu cấu hình tra cứu tên tài khoản ở máy chủ. Hãy đặt BANKLOOKUP_API_KEY và BANKLOOKUP_API_SECRET trong Render environment.')
  }

  let input
  try {
    input = await readJsonBody(req)
  } catch (error) {
    return reject(error.status || 400, error.status === 413
      ? 'Dữ liệu gửi lên quá lớn'
      : 'Dữ liệu yêu cầu không hợp lệ')
  }

  const content = String(input.content || '').trim()
  const bankCode = String(input.bankCode || '').trim()
  const accountNumber = String(input.accountNumber || '').trim()

  let endpoint = ''
  let payload = null
  if (content) {
    endpoint = `${lookupBase}/qr-content`
    payload = { content }
  } else if (bankCode && /^\d{6,30}$/.test(accountNumber)) {
    endpoint = lookupBase
    payload = { bank: bankCode, account: accountNumber }
  }
  if (!payload) {
    return reject(400, 'Thiếu nội dung QR hoặc thông tin tài khoản để tra cứu')
  }

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 10000)
  try {
    const upstream = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'x-api-key': apiKey,
        'x-api-secret': apiSecret
      },
      body: JSON.stringify(payload),
      signal: controller.signal
    })
    const result = await upstream.json().catch(() => ({}))
    const code = Number(result?.code) || upstream.status
    const msg = String(result?.msg || '').trim()
    const accountName = String(result?.data?.ownerName || '').trim()

    if (upstream.ok && result?.success !== false && code === 200 && accountName) {
      const data = { accountName, bankName: String(result?.data?.bank || '') }
      if (verifyEndpoint) return sendJson(res, 200, { verified: true, ...data })
      return sendJson(res, 200, data)
    }

    const status = code === 402 || code === 403 || code === 429 || code === 422 ? code : 502
    return reject(status, mapLookupError(code, msg))
  } catch {
    return reject(502, 'Không thể kết nối dịch vụ tra cứu tên tài khoản')
  } finally {
    clearTimeout(timeout)
  }
}

// Reverse proxy for /vqr/* -> readerBase/*
async function proxyReader(req, res, pathname) {
  const targetPath = pathname.replace(/^\/vqr/, '') || '/'
  const target = `${readerBase}${targetPath}${req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : ''}`
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 20000)
  try {
    const headers = { ...req.headers }
    delete headers.host
    delete headers.connection
    let body
    if (!['GET', 'HEAD'].includes(req.method)) {
      const chunks = []
      let size = 0
      for await (const chunk of req) {
        size += chunk.length
        if (size > MAX_PROXY_BODY) {
          const error = new Error('Request body is too large')
          error.status = 413
          throw error
        }
        chunks.push(chunk)
      }
      body = Buffer.concat(chunks)
      headers['content-length'] = String(body.length)
    }
    const upstream = await fetch(target, {
      method: req.method,
      headers,
      body,
      signal: controller.signal
    })
    // 先把响应体读完，再写响应头：否则上游中途断开时，
    // 响应头已发出，再走 catch 分支写 JSON 会抛 ERR_HTTP_HEADERS_SENT。
    const buf = Buffer.from(await upstream.arrayBuffer())
    res.writeHead(upstream.status, {
      'Content-Type': upstream.headers.get('content-type') || 'application/json; charset=utf-8'
    })
    res.end(buf)
  } catch (error) {
    if (error?.status === 413) {
      // 请求体没读完，连接里残留着未消费的数据，
      // 复用该连接的下一次请求会读到错位的数据并一直挂着。
      // 回 413 并声明关闭连接，响应发完后直接断开 socket。
      return sendJson(res, 413, { detail: 'Dữ liệu gửi lên quá lớn' }, { close: true })
    }
    sendJson(res, 502, { detail: 'Không thể kết nối dịch vụ VietQR Reader' })
  } finally {
    clearTimeout(timeout)
  }
}

function safeJoin(distDir, urlPath) {
  let decoded
  try {
    decoded = decodeURIComponent(urlPath.split('?')[0])
  } catch {
    // 非法百分号编码（如 %zz）
    return null
  }
  const filePath = path.resolve(distDir, `.${path.posix.sep}${decoded}`)
  // 用 path.relative 判断是否真的在 dist 之内，
  // 直接 startsWith 会把同级目录（如 dist-secret）误判为合法路径。
  const rel = path.relative(distDir, filePath)
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null
  return filePath
}

function serveStatic(req, res, pathname) {
  let filePath = safeJoin(DIST, pathname)
  if (!filePath) {
    res.writeHead(403)
    return res.end('Forbidden')
  }
  if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
    filePath = path.join(filePath, 'index.html')
  }
  if (!fs.existsSync(filePath)) {
    // SPA fallback
    const index = path.join(DIST, 'index.html')
    // 先读文件再写响应头：读取失败时才能返回 500，而不是在响应头已发出后崩溃。
    let body
    try {
      body = fs.readFileSync(index)
    } catch {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' })
      return res.end('Internal Server Error')
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' })
    return res.end(body)
  }
  const ext = path.extname(filePath).toLowerCase()
  let body
  try {
    body = fs.readFileSync(filePath)
  } catch {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' })
    return res.end('Internal Server Error')
  }
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=31536000, immutable'
  })
  res.end(body)
}

const server = http.createServer(async (req, res) => {
  try {
    // new URL() 对畸形请求行（如 "//"）会抛 Invalid URL，
    // 必须在 try 内解析，否则未捕获异常会让整个进程退出。
    const pathname = new URL(req.url || '/', 'http://localhost').pathname
    if (pathname === '/api/verify-beneficiary') return await handleLookup(req, res, true)
    if (pathname === '/api/vietqr/lookup') return await handleLookup(req, res, false)
    if (pathname.startsWith('/vqr/') || pathname === '/vqr') return await proxyReader(req, res, pathname)
    return serveStatic(req, res, pathname)
  } catch (error) {
    sendJson(res, error.status || 500, { message: 'Lỗi máy chủ' })
  }
})

server.listen(PORT, '0.0.0.0', () => {
  console.log(`VCB server listening on 0.0.0.0:${PORT}`)
})
