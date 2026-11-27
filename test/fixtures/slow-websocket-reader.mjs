import assert from "node:assert/strict"
import { createConnection } from "node:net"

const [port, token] = process.argv.slice(2)
const socket = createConnection({ host: "127.0.0.1", port: Number(port) })
let buffer = Buffer.alloc(0)
let upgraded = false
let count = 0
const timeout = setTimeout(() => {
  console.error(
    `Only ${count} frames arrived; buffered=${buffer.length}, read=${socket.bytesRead}, paused=${socket.isPaused()}, head=${buffer.subarray(0, 10).toString("hex")}`,
  )
  process.exit(1)
}, 10000)
socket.on("error", (error) => {
  console.error(error)
  process.exit(1)
})
socket.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk])
  if (!upgraded) {
    const end = buffer.indexOf("\r\n\r\n")
    if (end < 0) return
    assert.match(buffer.subarray(0, end).toString(), /101 Switching Protocols/)
    buffer = buffer.subarray(end + 4)
    upgraded = true
    socket.pause()
    console.log("paused")
    setTimeout(() => socket.resume(), 500)
  }
  while (buffer.length >= 2) {
    const opcode = buffer[0] & 15
    let length = buffer[1] & 127
    let header = 2
    if (length === 126) {
      if (buffer.length < 4) return
      length = buffer.readUInt16BE(2)
      header = 4
    } else if (length === 127) {
      if (buffer.length < 10) return
      length = Number(buffer.readBigUInt64BE(2))
      header = 10
    }
    if (buffer.length < header + length) return
    assert.equal(opcode, 1)
    const message = JSON.parse(buffer.subarray(header, header + length).toString())
    assert.equal(message.id, count++)
    assert.equal(message.result.length, 64 * 1024)
    buffer = buffer.subarray(header + length)
    if (count === 1024) {
      clearTimeout(timeout)
      socket.destroy()
      console.log("received 1024 messages in order")
    }
  }
})
socket.on("connect", () => {
  socket.write(
    `GET /metals HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: MDEyMzQ1Njc4OWFiY2RlZg==\r\nOrigin: http://localhost:5173\r\nSec-WebSocket-Protocol: codemirror-scala.metals.v1.${token}\r\n\r\n`,
  )
})
