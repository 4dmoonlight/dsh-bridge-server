// Lease-scoped multiplexing. HTTP/2 supplies ordered streams, independent
// flow-control windows, cancellation and an aggregate connection window.
import { connect, constants, performServerHandshake } from 'node:http2'
import { Duplex } from 'node:stream'

export const BINARY_CHUNK = 64 * 1024
const WINDOW = 256 * 1024
export const MAX_BUFFER = 2 * 1024 * 1024
export const MAX_STREAMS = 8
const settings = { initialWindowSize: WINDOW, maxConcurrentStreams: MAX_STREAMS, enablePush: false }
const options = { settings, maxSessionMemory: 8, maxHeaderListPairs: 8 }

export function binaryCarrier(send, close) {
  const raw = new Duplex({
    read() {},
    write(bytes, _encoding, done) {
      try {
        for (let i = 0; i < bytes.length; i += BINARY_CHUNK) send(bytes.subarray(i, i + BINARY_CHUNK))
        done()
      } catch (error) { done(error) }
    },
    destroy(error, done) { close(); done(error) },
  })
  raw.on('error', () => {})
  return raw
}

export function receiveBinary(raw, bytes) {
  if (!bytes.length || bytes.length > BINARY_CHUNK || raw.readableLength + bytes.length > MAX_BUFFER) {
    raw.destroy(new Error('relay_binary_limit'))
    return
  }
  raw.push(bytes)
}

function track(session, socket) {
  session.on('error', () => {})
  session.once('close', () => socket.destroy())
  socket.once('close', () => session.destroy())
  const setWindow = () => { if (!session.destroyed) session.setLocalWindowSize(MAX_BUFFER / 2) }
  if (session.connecting) session.once('connect', setWindow)
  else setWindow()
  return session
}

export function acceptMux(socket, admit) {
  // The manually admitted server TLSSocket emits 'secure', while the HTTP/2
  // socket adapter waits for client-style 'secureConnect'. Pass its secured bytes.
  const admitted = Duplex.from({ readable: socket, writable: socket })
  const session = track(performServerHandshake(admitted, options), socket)
  session.on('stream', (stream, headers) => {
    stream.on('error', () => {})
    if (headers[':method'] !== 'CONNECT' || headers[':authority'] !== 'dsh' || Object.keys(headers).length !== 2) {
      stream.close(constants.NGHTTP2_REFUSED_STREAM)
      return
    }
    stream.respond({ ':status': 200 })
    admit(stream)
  })
}

// The caller provides a fresh authenticated carrier on reconnect. A request
// already assigned to a failed session is never replayed.
export function createMuxClient(dial) {
  const lifetime = new AbortController()
  let session, opening
  async function ready() {
    lifetime.signal.throwIfAborted()
    if (!session || session.closed || session.destroyed) {
      opening ??= (async () => {
        const socket = await dial(lifetime.signal)
        try {
          lifetime.signal.throwIfAborted()
          session = track(connect('https://dsh', { ...options, createConnection: () => socket }), socket)
        } catch (error) { socket.destroy(); throw error }
      })().finally(() => { opening = undefined })
      await opening
    }
  }
  async function open(signal) {
    signal.throwIfAborted()
    await ready()
    signal.throwIfAborted()
    lifetime.signal.throwIfAborted()
    // Register cancellation before the stream can emit anything: a signal
    // aborted while `request()` was still starting must still reset this
    // stream only, never the shared session (Node 22 drops late listeners).
    let stream
    let aborted = false
    // Closing the stream locally is not enough: Node 22 never sends RST_STREAM
    // for a plain destroy(), so the peer keeps the request open. Cancel first.
    const cancel = () => {
      if (!stream) return
      try { stream.close(constants.NGHTTP2_CANCEL) } catch {}
      stream.destroy()
    }
    const abort = () => {
      aborted = true
      cancel()
    }
    if (signal.aborted) throw signal.reason ?? new Error('aborted')
    signal.addEventListener('abort', abort, { once: true })
    try {
      stream = session.request({ ':method': 'CONNECT', ':authority': 'dsh' }, { endStream: false })
    } catch (error) {
      signal.removeEventListener('abort', abort)
      throw error
    }
    if (aborted) cancel()
    stream.once('close', () => signal.removeEventListener('abort', abort))
    stream.on('error', () => {})
    // CONNECT and the first request bytes can travel together. Both peers
    // already authenticated the carrier, and the target is a fixed local parser.
    stream.once('response', headers => { if (headers[':status'] !== 200) stream.destroy() })
    return stream
  }
  return { ready, open, close() { lifetime.abort(); session?.destroy() } }
}
