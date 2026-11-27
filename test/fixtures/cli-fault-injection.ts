// bun --preload injects CLI failures without adding hooks to the shipped code.
process.on("SIGUSR1", () => {
  throw new Error("fixture uncaught exception")
})
process.on("SIGUSR2", () => {
  void Promise.reject(new Error("fixture unhandled rejection"))
})
