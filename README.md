# codemirror-lang-scala

Scala 3 language support for CodeMirror 6, with syntax highlighting, indentation, folding and completion. Connect [Metals](https://scalameta.org/metals/) for compiler diagnostics, semantic highlighting, hover, navigation and refactoring.

## Install

```sh
bun add codemirror-lang-scala codemirror @codemirror/view
```

The package uses ES modules. Apply the bundled [dependency patch](patches/README.md) in your application.

```ts
import { basicSetup } from "codemirror"
import { EditorView } from "@codemirror/view"
import { scala } from "codemirror-lang-scala"

const editor = new EditorView({
  doc: "enum Color:\n  case Red, Green, Blue",
  extensions: [basicSetup, scala()],
  parent: document.querySelector("#editor")!,
})
```

Use `scalaLanguage` when you need the language object directly. Set `scala({ localCompletion: false })` when another completion provider owns the editor.

## Metals

Install Metals on your machine and add the optional adapter to your application.

```sh
bun add @marimo-team/codemirror-languageserver
bun run codemirror-scala-metals-bridge --workspace /absolute/path/to/project --port 5037 --write-files
```

The bridge requires Bun. Copy the token printed at startup into your connection settings. Choose an existing Scala file in the project's build.

```ts
import { basicSetup } from "codemirror"
import { EditorView } from "@codemirror/view"
import { scala } from "codemirror-lang-scala"
import { connectScalaLsp } from "codemirror-lang-scala/lsp"

const metals = connectScalaLsp({
  serverUri: "ws://127.0.0.1:5037/metals",
  token: "token-printed-by-the-bridge",
  rootUri: "file:///absolute/path/to/project",
  documentUri: "file:///absolute/path/to/project/src/main/scala/Main.scala",
  saveToDisk: true,
})

const editor = new EditorView({
  doc: await metals.loadDocument(),
  extensions: [basicSetup, scala({ localCompletion: false }), metals.extension],
  parent: document.querySelector("#editor")!,
})

await metals.importBuild()
```

With these settings, edits save to disk after one second of inactivity. Call `await metals.save(editor)` to save immediately. Leave out `--write-files` and `saveToDisk` for read-only file access. Compiler diagnostics require a successful build import.

Call `metals.close()` when the editor is disposed. Use `metals.onClose(...)` to handle a dropped connection. Create a new session to reconnect.

For applications with an existing LSP client, `codemirror-lang-scala/semantic` provides semantic-highlighting extensions. `codemirror-lang-scala/lsp` also exports `safeLspDocumentation` for rendering server documentation.

## Demo

From this repository, run:

```sh
bun install
bun run dev
```

To connect the demo to a local Scala project and enable file saves:

```sh
bun run dev --workspace /absolute/path/to/project --write-files
```

The demo fills in the connection settings and loads a Scala file. Use **Import build** to enable compiler diagnostics. The Scastie button copies the editor contents and opens Scastie so you can run the code.

Build the static demo with `bun run build:demo`. The output is in `demo/dist`. Run `bun run preview` to try that build locally. Static hosting provides the editor features. Metals requires a local bridge and connection settings.

## Development

Use Bun 1.4.5.

```sh
bun install --frozen-lockfile
bun run check
```

`check` builds the package and runs type checking, lint, unit tests and browser tests. Additional checks are available as `test:min-deps`, `test:scalac`, `test:metals` and `test:tree-sitter`. Compiler checks require Scala CLI. Real-server checks require Metals.

CI runs the checks on Linux, macOS and Windows. It also checks minimum dependencies, compiler fixtures, the upstream syntax corpus and the static demo. Real-Metals tests remain available locally.

For GitHub Pages, choose **GitHub Actions** in the repository's **Settings → Pages**. Successful runs on `main` publish the demo at `https://jaakkonakaza.github.io/codemirror-scala/`. Pull requests build and test the demo without deploying it.

Run `bun run build` to build the library. `npm pack` rebuilds it before creating the package. See [CHANGELOG.md](CHANGELOG.md) for release notes.

## License

MIT. See [NOTICE](NOTICE) for attribution.
