const decoder = new TextDecoder()
const encoder = new TextEncoder()

export {}

let buffer = new Uint8Array()
let targetRequests = 0

function join(left: Uint8Array, right: Uint8Array) {
  const result = new Uint8Array(left.length + right.length)
  result.set(left)
  result.set(right, left.length)
  return result
}

function headerEnd(bytes: Uint8Array) {
  for (let index = 0; index <= bytes.length - 4; index += 1) {
    if (
      bytes[index] === 13 &&
      bytes[index + 1] === 10 &&
      bytes[index + 2] === 13 &&
      bytes[index + 3] === 10
    ) {
      return index
    }
  }
  return -1
}

// `--exit-after-initialized <code>` simulates Metals dying after the handshake.
const exitFlag = Bun.argv.indexOf("--exit-after-initialized")
const exitAfterInitialized = exitFlag < 0 ? undefined : Number(Bun.argv[exitFlag + 1] ?? 1)

// `--semantic-tokens` advertises semantic highlighting with the legend Metals
// uses, and classifies the first `def name(parameter: Type)` it finds in the
// synchronized document text.
const semanticTokens = Bun.argv.includes("--semantic-tokens")
const semanticLegend = {
  tokenTypes: [
    "namespace",
    "type",
    "class",
    "enum",
    "interface",
    "struct",
    "typeParameter",
    "parameter",
    "variable",
    "property",
    "enumMember",
    "event",
    "function",
    "method",
    "macro",
    "keyword",
    "modifier",
    "comment",
    "string",
    "number",
    "regexp",
    "operator",
    "decorator",
  ],
  tokenModifiers: [
    "declaration",
    "definition",
    "readonly",
    "static",
    "deprecated",
    "abstract",
    "async",
    "modification",
    "documentation",
    "defaultLibrary",
  ],
}
const documents = new Map<string, string>()

function semanticData(text: string) {
  const lines = text.split("\n")
  for (let line = 0; line < lines.length; line += 1) {
    const match = /^def (\w+)\((\w+): (\w+)\)/.exec(lines[line] ?? "")
    if (!match) continue
    const [, method = "", parameter = "", type = ""] = match
    const tokenType = (name: string) => semanticLegend.tokenTypes.indexOf(name)
    const modifier = (name: string) => 1 << semanticLegend.tokenModifiers.indexOf(name)
    // Relative encoding: deltaLine, deltaStart, length, tokenType, tokenModifiers.
    return [
      ...[line, 4, method.length, tokenType("method"), modifier("definition")],
      ...[0, method.length + 1, parameter.length, tokenType("parameter"), modifier("declaration")],
      ...[0, parameter.length + 2, type.length, tokenType("class"), 0],
    ]
  }
  return []
}

const reader = Bun.stdin.stream().getReader()
const writer = Bun.stdout.writer()

async function send(message: unknown) {
  const body = JSON.stringify(message)
  const bytes = encoder.encode(body)
  writer.write(`Content-Length: ${bytes.length}\r\n\r\n`)
  writer.write(bytes)
  await writer.flush()
}

for (;;) {
  const result = await reader.read()
  if (result.done) break
  buffer = join(buffer, result.value)

  for (;;) {
    const end = headerEnd(buffer)
    if (end < 0) break
    const header = decoder.decode(buffer.slice(0, end))
    const match = /Content-Length:\s*(\d+)/i.exec(header)
    if (!match?.[1]) throw new Error("Missing Content-Length")
    const length = Number(match[1])
    const start = end + 4
    if (buffer.length < start + length) break
    const request = JSON.parse(decoder.decode(buffer.slice(start, start + length)))
    buffer = buffer.slice(start + length)

    if (request.method === "initialized" && exitAfterInitialized !== undefined) {
      await writer.flush()
      process.exit(exitAfterInitialized)
    } else if (request.method === "textDocument/didChange") {
      // With full document sync, the last change carries the whole text.
      const text = request.params?.contentChanges?.at(-1)?.text
      if (typeof text === "string") documents.set(request.params?.textDocument?.uri, text)
    } else if (request.method === "textDocument/didOpen") {
      const uri = request.params?.textDocument?.uri
      documents.set(uri, String(request.params?.textDocument?.text ?? ""))
      await send({
        jsonrpc: "2.0",
        method: "textDocument/publishDiagnostics",
        params: {
          uri,
          diagnostics: [
            {
              range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } },
              severity: 2,
              source: "fake-metals",
              message: "Adapter diagnostic",
            },
          ],
        },
      })
    } else if (request.method === "textDocument/didSave") {
      // Metals compiles the saved document after didSave.
      await send({
        jsonrpc: "2.0",
        method: "textDocument/publishDiagnostics",
        params: {
          uri: request.params?.textDocument?.uri,
          diagnostics: [
            {
              range: { start: { line: 1, character: 0 }, end: { line: 1, character: 4 } },
              severity: 1,
              source: "fake-metals",
              message: "Saved diagnostic",
            },
          ],
        },
      })
    } else if (request.id !== undefined) {
      if (request.method === "workspace/executeCommand" && Bun.argv.includes("--delay-command"))
        await Bun.sleep(2000)
      const result =
        request.method === "initialize"
          ? {
              capabilities: {
                textDocumentSync: { openClose: true, change: 1, save: { includeText: true } },
                hoverProvider: true,
                completionProvider: { triggerCharacters: ["."] },
                ...(semanticTokens
                  ? { semanticTokensProvider: { legend: semanticLegend, full: true, range: false } }
                  : {}),
                ...(Bun.argv.includes("--slow-build-targets")
                  ? { executeCommandProvider: { commands: ["list-build-targets"] } }
                  : {}),
              },
            }
          : request.method === "textDocument/semanticTokens/full"
            ? { data: semanticData(documents.get(request.params?.textDocument?.uri) ?? "") }
            : request.method === "workspace/executeCommand" &&
                (request.params as { command?: string })?.command === "list-build-targets"
              ? ++targetRequests > 1
                ? ["fixture"]
                : []
              : request.method === "textDocument/hover"
                ? {
                    contents: {
                      kind: "markdown",
                      value:
                        "```scala\nenum Greeting\n```\n\nProvides **greetings**.\n\n<img src=x onerror=alert(1)><script>alert(1)</script>",
                    },
                  }
                : request.method === "textDocument/completion"
                  ? [{ label: "adapterCompletion", kind: 6 }]
                  : null
      await send({
        jsonrpc: "2.0",
        id: request.id,
        result,
      })
    }
  }
}

await writer.end()
