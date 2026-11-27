# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [0.1.1] - 2026-11-27

### Added

- npm search keywords for Scala, CodeMirror, Lezer and Metals.
- GitHub release publishing through npm trusted publishing.

## [0.1.0] - 2026-11-27

### Added

- Metals `serverSettings` and a playground build-server choice (Bloop or sbt), with compiler-target readiness checks after build import. Real-server tests support explicit launch arguments for direct Java launch on Windows.

- Snippet completions with selectable fields, alongside bare keyword completions.
- Folding for multi-line block and doc comments, parenthesised and bracketed groups, and brace
  import groups.
- Enter indents after every block opener (`:`, `=`, `=>`, `then`, `do`, `match`, `with`, control
  headers, trailing operators), and typing `else`, `catch`, `finally`, `case`, or a named `end`
  moves the line back to its opener.
- `connectScalaLsp(...).onClose` reports a Metals connection that drops after it opened, with the
  bridge's close code and reason. The playground restores local completion when that happens.
- Standalone bridge CLI, `codemirror-scala-metals-bridge`, with `--help`, strict option parsing,
  and `METALS_BRIDGE_TOKEN` to keep the token out of `ps` output.
- Bridge limits: at most four sessions by default (`maxSessions`), bounded inbound queues
  (`maxPendingBytes`), and message size caps (`maxMessageBytes`).
- Playground: a lint gutter for Metals diagnostics, a production build (`bun run build:demo`), and
  `bun run preview`.
- Syntactic type highlighting: identifiers in type positions (after `:`, inside type argument
  brackets, after `extends`/`with`/`derives`/`new`, and on the right of `type X =`) carry the
  type-name tag. Enum case names are highlighted as class definitions, and `inline` before a
  `match` scrutinee is a modifier.
- Interpolated strings expose `$name` and `${ ... }` parts as nodes, so the marks, braces, and
  interpolated names are styled separately and completion works inside `${ }`.
- Runs of two or more adjacent `import`/`export` lines fold as a group.
- `connectScalaLsp` reports the buffer as saved after a second of inactivity (`saveOnIdle`) and
  exposes `save(view)` for explicit saves.
- Authenticated bridge file loading (`loadDocument()`) and opt-in disk persistence
  (`saveToDisk`, bridge `writeFiles` / `--write-files`), with workspace boundaries, atomic writes,
  permission preservation, and conflicts when another editor changes the file. The playground
  loads the selected file and supports a Save file button and Command-S / Control-S.
- `importBuild()` and a playground Import build action, plus opt-in real-server browser coverage
  for loading, build import, persistence, and compiler-error markers.
- Standalone Lezer deep-context reproducer and a runtime patch preserving metadata
  and reused trees; consumer setup is documented in [patches/README.md](patches/README.md).
- `onSaveError` reports idle-save failures; pending idle timers are cancelled on editor teardown.
- Semantic highlighting from Metals: `connectScalaLsp` requests full semantic tokens when the
  server advertises them and paints them with the editor's existing highlight styles on top of the
  syntax colors. Edits keep colors on untouched tokens, outdated responses are discarded, compiler
  refreshes are debounced, and disconnecting restores syntax colors. `semanticHighlighting: false`
  turns it off.
- Standalone semantic API for hosts with their own LSP connection: `scalaSemanticHighlighting`,
  `semanticTokenCapabilities`, `refreshScalaSemanticTokens`, and `decodeSemanticTokens`, exported
  from `codemirror-lang-scala/semantic` (no language-server adapter required) and re-exported from
  `codemirror-lang-scala/lsp`.
- Expression-role highlighting without type information: called names (`CallName`), uppercase
  constructor calls (`ConstructorName`), other uppercase references (`CapitalizedName`), member
  selections (`MemberName`), and alphabetic infix methods (`InfixName`), including calls written
  with type arguments, brace blocks, colon lambdas, or comments before the argument list.

- `safeLspDocumentation(...)`, `renderDocumentationMarkdown`, and `documentationMarkdownToHtml` in
  `codemirror-lang-scala/lsp`, for hosts that call `languageServerWithClient` themselves.
- `codemirror-lang-scala/semantic` entry: the semantic-highlighting API without the optional
  language-server adapter. The same objects are still re-exported from `/lsp`.
- `prepack` rebuilds `dist/`; `CHANGELOG.md` ships in the package. `bun run test:min-deps` (opt-in,
  needs network) runs the unit tests against the declared minimum dependency versions.
- Playground: a "Save edits to disk" option, prefilled from whether the dev server was started with
  `--write-files`.

### Changed

- Update dependencies to their latest stable releases, including TypeScript 7, Vite 8, and
  Playwright 1.65. Build library ESM bundles with Vite and emit declarations with TypeScript.
- Validate compiler and Metals fixtures against Scala 3.10.1 and sbt 2.1.1.
- Include the Lezer runtime patch and its consumer setup guide in the published package.

- **Breaking:** the package is ESM-only. The CommonJS `require` entry points were removed.
- `@codemirror/view` is an optional peer dependency for the LSP entry and a development dependency; published packages include `src/` so
  source maps resolve.
- The dev server binds the bridge to port 5037 by default (`--bridge-port` overrides). The
  redundant `dev:metals` script was removed; use `bun run dev --workspace <dir>`.
- On POSIX, each Metals process runs in its own process group, and the bridge stops the whole group
  (SIGTERM, then SIGKILL). `stop()` finishes within three seconds.
- The bridge library no longer prints the endpoint or token. Logs go to stderr.
- Bridge token checks are constant-time.
- The build runs Rollup with Bun, avoiding a Node process that stayed alive after emitting the bundle on this machine.
- `'` no longer auto-closes, and keyword completion is not offered after a member `.`, inside
  backticks, or in comments and strings.
- Uppercase names in expression positions, such as `foo(Bar)` and the type of an anonymous
  `given Ord[Int]`, are now highlighted as types rather than variables.

- Dependency minimums raised to what the code needs: `@lezer/lr` 1.4.0, `@codemirror/language`
  6.4.0, `@codemirror/state` 6.1.0.
- Raw HTML in hover, completion, and signature documentation is shown as text (except
  attribute-free basic formatting tags); images are not loaded, and GFM tables are not formatted.
- The adapter no longer advertises `workspace.semanticTokens.refreshSupport`; it refreshes tokens
  after diagnostics, saves, and build import.
- `==`, `<=`, `>=`, `!=`, and operators starting with `=` are `Operator` nodes rather than
  `OperatorAssign`.
- Arguments continue one indent unit from the opening line (two for parameter clauses) instead of
  aligning under the first argument. Re-indenting a selection keeps existing body widths,
  continuation lines, and comments in place.
- `else`, `catch`, `finally`, and end markers re-indent once complete (next character or Enter)
  rather than while the word is still being typed.
- Bridge: files that are not valid UTF-8 are refused; read-only files are not replaced; a save keeps
  the file's owner and group; a symlinked directory inside the workspace is not followed; file
  errors no longer include host paths or system error text (details go to the bridge log); a
  loaded file's text no longer includes a leading byte order mark (it is kept on disk).
- Bridge CLI: SIGHUP stops Metals like SIGINT and SIGTERM.

### Security

- Documentation tooltips no longer pass server HTML to the DOM. Hover, completion, and
  signature-help documentation is rendered from Markdown through an element allowlist without an
  HTML parser; the previous denylist sanitizer let `<meta http-equiv=refresh>`, `javascript:` form
  actions, and remote stylesheets through.
- Bridge: `scala/readFile` and `scala/writeFile` no longer reveal whether paths outside the
  workspace exist.
- Playground dev server: the `.lsp-session.json` download block is case-insensitive and covers
  the `?raw` and `/@fs/` forms.

### Fixed

- Apply a reproducible Lezer 1.5.7 patch for extreme nesting; preserve context/lookahead/reused trees and activate the former deep-highlighting todo. Consumer roots must apply the patch too; see `patches/README.md`.

- Cancel abandoned LSP build/token requests on timeout or session close, so stale server work does not compete with later editor interactions. Bridge-owned file-write recovery is unchanged.

- A Metals disconnect during initial file loading is now reported with its close reason and
  restores local completion, including the slower Windows initialization path.
- Type checking builds the entry points imported by tests before checking them, fixing
  `bun run check` in a fresh checkout.
- Biome is pinned to 2.5.9, which fixes the reproduced Windows ARM64 analysis crash.
  File-save tests compare the filesystem’s reported permissions rather than assuming POSIX bits.

- Metals hover tooltips render Markdown signatures and Scaladoc instead of showing literal code
  fences. Tooltip content has padding, a bounded width/height, wrapping, and light/dark styling.
  `formatDocumentation: false` retains plain-text documentation.

- Playground launch settings now prefill the actual workspace/file rather than leaving the
  example `/tmp/scala-project` URI. `--document` selects the initial file. Local credentials are
  served only to same-origin requests, excluded from lint/version control, and blocked from direct file downloads.

- Highlighting for definitions, modifiers, annotation names, soft keywords, and Unicode operators.
  Symbolic names such as `<:<`, `<=>`, and `==>` stay single tokens.
- String scanning: escaped `$$`, extra closing triple quotes, and character literals such as `'{'`.
  An unfinished interpolation no longer swallows the rest of the file.
- Error recovery: an unclosed `(` or `[` no longer removes every later definition.
- Incremental re-parses now build the same trees and fold ranges as fresh parses.
- `end` inside expressions is no longer treated as an end marker, and column-0 comments no longer
  close indented regions.
- Quadratic slowdowns on long comment runs, malformed strings, and deep delimiter nesting.
- Re-indentation leaves the contents of multi-line strings and comments alone, and folds no longer
  swallow trailing blank lines.
- Bridge: no hang or leaked session when a Metals descendant keeps stdout open. Signal deaths are
  reported by name, and asynchronous stdin failures are caught.
- Bridge: messages are no longer dropped under backpressure. Slow readers receive every message in
  order.
- Bridge CLI: SIGINT and SIGTERM now stop Metals, and invalid ports and unknown flags are rejected.
- Explicit `save(view)` calls reject for a closed session and for an editor that is not attached
  to that session, instead of reporting success. Detaching or replacing the editor's
  language-server plugin while the save handshake is in flight no longer writes the file.
- Bridge: `stop()` also kills descendants left behind by a Metals process that had already exited
  and released its session.
- Bridge: saving restores the file's exact permission bits; the process umask no longer narrows
  them (for example `0666` becoming `0644`).
- Enter continues the expression after a trailing `*`, `!`, or `~` (but not after a wildcard
  `import a.*` or `export a.*`).
- Keyword completion is not offered inside an unfinished or multi-word backtick identifier, or
  after a member `.` that is followed by whitespace or a comment.
- An unterminated block or doc comment folds to the end of its text instead of dropping its last
  two characters.
- Playground: the clipboard is written before Scastie opens, so Chrome no longer rejects the copy
  after focus moves to the new tab. URIs with queries, fragments, or a filesystem-root workspace are
  rejected.

- A stray `}` or other syntax error inside an indentation-based block no longer corrupts the rest
  of the file (later lines losing their first character and their bodies).
- A block whose only content is a comment before an indented closing brace no longer produces a
  syntax error. Code inside braces or `${…}` that is indented less than the surrounding
  indentation-based block parses correctly, and brace blocks keep their own indentation base.
- Snippets whose first line is indented parse as ordinary top-level statements.
- `yield`, `then`, and `do` on their own line stay part of their `for`, `if`, or `while`; `case`
  clauses at the indentation of their `match` or `catch` form its body; a modifier line followed
  by its definition on the next line parses without an error.
- An operator directly followed by a comment (`a +// note`) no longer swallows the comment, and a
  backslash at the end of a line in an unfinished string no longer swallows the next line.
- Highlighting: types in `val f: A => B = x =>`, after `=:=`, and on the line after `type T =`;
  names after `new Foo { … }.` are no longer types; pattern binders, self-types, and Scala 2
  lambda parameters (`case e: Exception =>`) are no longer calls; alphabetic infix methods are
  highlighted only in operator position; package names before `{` are not calls; every segment of
  a package or import path is a namespace.
- Folding a braceless body no longer hides the doc comment of the next member.
- Enter keeps the body's indentation at the end of the document, after blank lines, and after
  trailing comments; it no longer indents after `end if`/`end match`/… or a one-line `extension`;
  a body after a header continued over several lines is indented from the header's first line.
- Identifiers such as `elseBranch` and end-marker names sharing a prefix are no longer dedented
  mid-word. `case` no longer pulls nested clause lists, `case class`, or `case object` out of
  their body. `end if`/`for`/`while`/`try` find their opener after `else`/`yield`/`do`/`finally`
  bodies. Closing `)`/`]`/`}` return to the line that opened them.
- A vararg `*`, splice `xs*`, and postfix `.!` no longer continue the line.
- Keyword completion is not offered while naming a definition or annotation.
- Compiler diagnostics were interpreted as Markdown/HTML (`<init>`, `__init__`, indented lines);
  they are now plain text.
- `importBuild()` could fail with "Internal error." against Metals when called before a document
  was open, and now reports missing build targets at its deadline instead of a request timeout.
- A timed-out disk write no longer makes every later save fail with a false conflict; `save()` no
  longer rejects editors that also have another language server attached; idle saves no longer
  report errors after an intentional `close()`.
- `semanticHighlighting: false` disables all semantic-token capabilities and handlers;
  `workspace/workspaceFolders` requests are answered. Semantic decorations are mapped through
  edits instead of being rebuilt on every keystroke.
- Bridge: a workspace passed through a symlinked path accepts both spellings of a file URI;
  malformed file requests (no id, or a non-string/number id) are ignored instead of closing the
  Metals session; no signal or timer is issued for a process group after it has been killed.
- Bridge CLI: a second signal or an internal crash kills Metals instead of orphaning it.
- Playground: undo after connecting can no longer autosave the previous buffer over the loaded
  file; it no longer claims disk saves against a read-only bridge; Scastie results clear a stale
  error state.
