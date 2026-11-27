export {}

const writer = Bun.stdout.writer()
const text = "x".repeat(64 * 1024)
for (let id = 0; id < 1024; id++) {
  const body = JSON.stringify({ jsonrpc: "2.0", id, result: text })
  await writer.write(`Content-Length: ${body.length}\r\n\r\n${body}`)
  await writer.flush()
  console.error(`sent ${id}`)
}
setInterval(() => {}, 1000)
