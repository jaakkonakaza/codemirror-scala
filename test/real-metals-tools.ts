import { join } from "node:path"

/** Stop only the sbt server belonging to a disposable real-test workspace. */
export async function stopFixtureSbt(workspace: string) {
  if (process.env.CODEMIRROR_SCALA_REAL_BUILD_SERVER !== "sbt") return
  const launcher = join(workspace, ".bsp/sbt-launch.jar")
  if (!(await Bun.file(launcher).exists())) return
  const child = Bun.spawn(["java", "-jar", launcher, "--client", "shutdown"], {
    cwd: workspace,
    stdout: "ignore",
    stderr: "ignore",
  })
  const timer = setTimeout(() => child.kill(), 30_000)
  try {
    if ((await child.exited) !== 0) throw new Error("Could not stop the fixture sbt server")
  } finally {
    clearTimeout(timer)
  }
}
