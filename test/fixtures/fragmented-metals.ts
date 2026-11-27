export {}

const encoder = new TextEncoder()
const writer = Bun.stdout.writer()
for (let id = 0; id < 10; id++) {
  const body = JSON.stringify({ jsonrpc: "2.0", id, result: "日本語" })
  const bytes = encoder.encode(`Content-Length: ${encoder.encode(body).length}\r\n\r\n${body}`)
  if (id === 0) {
    for (const byte of bytes) {
      await writer.write(new Uint8Array([byte]))
      await writer.flush()
      await Bun.sleep(1)
    }
  } else await writer.write(bytes)
}
await writer.flush()
setInterval(() => {}, 1000)
