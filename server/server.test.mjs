// Regression tests for the production server (server/index.mjs).
//
// These cover the crash paths that previously took the whole process down:
//   - malformed request targets made `new URL()` throw outside the try block
//   - the error handler wrote JSON after headers were already sent
//   - the static file resolver allowed sibling directories such as dist-secret
//
// Run with: npm test

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SERVER = path.join(__dirname, 'index.mjs')
const ROOT = path.resolve(__dirname, '..')
const DIST = path.join(ROOT, 'dist')

const PORT = 18000 + Math.floor(Math.random() * 2000)
const BASE = `http://127.0.0.1:${PORT}`

let child
const serverLog = []

function startServer() {
  child = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env,
      PORT: String(PORT),
      // Provide credentials so the request-body limit is reachable:
      // without them the endpoint short-circuits with 503.
      BANKLOOKUP_API_KEY: 'test-key',
      BANKLOOKUP_API_SECRET: 'test-secret'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  child.stdout.unref()
  child.stderr.unref()
  child.stderr.on('data', (chunk) => serverLog.push(String(chunk)))
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server did not start in time')), 15000)
    child.stdout.on('data', (chunk) => {
      if (String(chunk).includes('listening')) {
        clearTimeout(timer)
        resolve()
      }
    })
    child.on('error', reject)
    child.on('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`server exited early with code ${code}: ${serverLog.join('')}`))
    })
  })
}

// Sends a raw request line over a socket so we can exercise request targets
// that fetch() and http.request() refuse to send.
function sendRaw(requestLine) {
  return new Promise((resolve) => {
    const socket = net.connect(PORT, '127.0.0.1')
    let data = ''
    socket.on('connect', () => socket.write(`${requestLine}\r\nHost: localhost\r\nConnection: close\r\n\r\n`))
    socket.on('data', (chunk) => { data += chunk })
    socket.on('close', () => resolve(data))
    socket.on('error', () => resolve(data))
    setTimeout(() => { socket.destroy(); resolve(data) }, 5000)
  })
}

function isAlive() {
  return child.exitCode === null && child.signalCode === null
}

before(async () => {
  // The server serves dist/; make sure a build exists for the static tests.
  if (!fs.existsSync(path.join(DIST, 'index.html'))) {
    await new Promise((resolve, reject) => {
      const build = spawn('npm', ['run', 'build'], { cwd: ROOT, stdio: 'ignore' })
      build.on('exit', (code) => (code === 0 ? resolve() : reject(new Error('build failed'))))
      build.on('error', reject)
    })
  }
  await startServer()
})

after(() => {
  if (child && isAlive()) child.kill('SIGKILL')
})

test('survives malformed request targets that break URL parsing', async () => {
  // Each of these made `new URL(req.url, ...)` throw an uncaught TypeError
  // and terminated the process.
  for (const target of ['//', 'http://[', 'http://%', 'http://a b']) {
    await sendRaw(`GET ${target} HTTP/1.1`)
    assert.ok(isAlive(), `server died after request target ${JSON.stringify(target)}`)
  }
})

test('still serves the app after malformed request targets', async () => {
  const res = await fetch(`${BASE}/`)
  assert.equal(res.status, 200)
  assert.match(await res.text(), /<div id="root">/)
})

test('does not leak files from directories that merely share the dist prefix', async () => {
  const sibling = path.join(ROOT, 'dist-secret')
  fs.mkdirSync(sibling, { recursive: true })
  fs.writeFileSync(path.join(sibling, 'creds.txt'), 'top-secret')
  try {
    // Raw socket: fetch() normalises ".." segments before sending.
    // The percent-encoded form is the one that survives URL normalisation and
    // reaches the path resolver, so it is the variant that actually mattered.
    const raw = await sendRaw('GET /..%2fdist-secret/creds.txt HTTP/1.1')
    assert.ok(!raw.includes('top-secret'), 'sibling directory file was served')
    assert.ok(isAlive())
  } finally {
    fs.rmSync(sibling, { recursive: true, force: true })
  }
})

test('rejects path traversal attempts', async () => {
  const raw = await sendRaw('GET /..%2f..%2fetc/passwd HTTP/1.1')
  assert.ok(!raw.includes('root:'), 'a file outside dist was served')
  assert.ok(isAlive())
})

test('rejects an oversized JSON body on the lookup endpoint', async () => {
  const res = await fetch(`${BASE}/api/verify-beneficiary`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: 'x'.repeat(64 * 1024) })
  })
  assert.equal(res.status, 413)
  assert.ok(isAlive())
})

test('rejects an oversized body on the reader proxy', async () => {
  const res = await fetch(`${BASE}/vqr/api/v1/parse`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: Buffer.alloc(25 * 1024 * 1024, 0x61)
  })
  assert.equal(res.status, 413)
  assert.ok(isAlive())
})

test('keeps serving later requests after an oversized body was rejected', async () => {
  // The rejected upload leaves unread bytes in the socket. If the connection
  // were reused, the next request would read misaligned data and hang.
  const res = await fetch(`${BASE}/api/verify-beneficiary`, { method: 'GET' })
  assert.equal(res.status, 405)
  const root = await fetch(`${BASE}/`)
  assert.equal(root.status, 200)
})

test('keeps serving after an upstream connection is refused', async () => {
  // VIETQR_READER_BASE_URL points nowhere, so the proxy must answer 502
  // instead of taking the process down.
  const res = await fetch(`${BASE}/vqr/api/v1/banks`)
  assert.equal(res.status, 502)
  assert.ok(isAlive())
})

test('keeps serving after the upstream resets the connection mid-response', async () => {
  // The upstream sends headers and part of the body, then destroys the socket.
  // Reading the body before writing the response headers keeps this from
  // producing ERR_HTTP_HEADERS_SENT, which used to terminate the process.
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.write('{"partial":')
    setTimeout(() => res.socket.destroy(), 50)
  })
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  const upstreamPort = upstream.address().port

  const port = 20000 + Math.floor(Math.random() * 2000)
  const child2 = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env,
      PORT: String(port),
      VIETQR_READER_BASE_URL: `http://127.0.0.1:${upstreamPort}`
    },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  const stderr = []
  child2.stderr.on('data', (chunk) => stderr.push(String(chunk)))
  child2.stdout.resume()
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('second server did not start')), 15000)
    child2.stdout.on('data', (chunk) => {
      if (String(chunk).includes('listening')) {
        clearTimeout(timer)
        resolve()
      }
    })
    child2.on('error', reject)
  })

  try {
    const res = await fetch(`http://127.0.0.1:${port}/vqr/api/v1/banks`)
    assert.ok(res.status === 502 || res.status === 200, `unexpected status ${res.status}`)
    assert.equal(child2.exitCode, null, `server died: ${stderr.join('')}`)
    const root = await fetch(`http://127.0.0.1:${port}/`)
    assert.equal(root.status, 200)
  } finally {
    child2.kill('SIGKILL')
    upstream.close()
    upstream.closeAllConnections?.()
  }
})

test('reports a clear error for unsupported methods on the lookup endpoint', async () => {
  const res = await fetch(`${BASE}/api/verify-beneficiary`, { method: 'GET' })
  assert.equal(res.status, 405)
  assert.ok(isAlive())
})

test('server log stays clean', () => {
  assert.equal(serverLog.join('').trim(), '', `server wrote to stderr:\n${serverLog.join('')}`)
})
