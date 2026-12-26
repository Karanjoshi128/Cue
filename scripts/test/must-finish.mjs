// Preloaded into each suite by scripts/run-tests.mjs. A suite ends itself, with
// process.exit(). One that waits for something that never comes just runs out
// of work, and Node then stops with code 0: that must not look like a pass.
process.once("beforeExit", () => {
  console.log("FAIL  the suite stopped before its end: it waits for something that never happens");
  process.exit(1);
});
