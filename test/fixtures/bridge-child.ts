import { writeFileSync } from "node:fs"

const file = Bun.argv[2]
if (!file) throw new Error("Missing PID file")
writeFileSync(file, String(process.pid))
setInterval(() => {}, 1000)
