process.send({ type: "fixture-ready" });
process.on("message", message => {
  if (message === "finish") process.disconnect();
});
