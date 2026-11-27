process.stderr.write("first stderr line\n")
await Bun.sleep(25)
process.stderr.write("x".repeat(100_000))
await Bun.sleep(25)
process.exit(17)

export {}
