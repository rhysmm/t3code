// A stand-in language server. A buffer's first `// def <path> <line> <character> <shape>`
// comment is its answer, read at reply time so a buffer synced meanwhile would leak in.
// `@server` and `@pid` name the server and its process; `error`, `hang`, `crash` and `exits`
// reply with an error, never, by exiting, or normally and then exit.
const { fileURLToPath, pathToFileURL } = require("node:url");
const path = require("node:path");

const documents = new Map();
const pendingReplies = new Map();
let root = "";
let buffer = Buffer.alloc(0);

function send(message) {
  const body = Buffer.from(JSON.stringify(message));
  process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
  process.stdout.write(body);
}

function ask(id, method, params) {
  return new Promise((resolve) => {
    pendingReplies.set(id, resolve);
    send({ jsonrpc: "2.0", id, method, params });
  });
}

function definition(uri) {
  const marker = /\/\/ def (\S+) (\d+) (\d+) (\w+)/.exec(documents.get(uri) ?? "");
  if (!marker) return null;
  const [, written, line, character, shape] = marker;
  const target =
    written === "@server"
      ? `${globalThis.fakeLanguageServerName}__${process.argv.slice(2).join("_")}.ts`
      : written === "@pid"
        ? `${process.pid}.ts`
        : written;
  const targetUri = pathToFileURL(path.resolve(root, target)).href;
  const start = { line: Number(line), character: Number(character) };
  const range = { start, end: { line: start.line, character: start.character + 3 } };
  if (shape === "link") {
    const whole = { start: { line: 0, character: 0 }, end: range.end };
    return [{ targetUri, targetRange: whole, targetSelectionRange: range }];
  }
  if (shape === "location") return { uri: targetUri, range };
  return [{ uri: targetUri, range }];
}

async function handle(message) {
  if (message.method === undefined) {
    pendingReplies.get(message.id)?.(message);
    return;
  }
  switch (message.method) {
    case "initialize": {
      root = fileURLToPath(message.params.rootUri);
      const [configuration, registration] = await Promise.all([
        ask("configuration", "workspace/configuration", { items: [{}, {}] }),
        ask("registration", "client/registerCapability", { registrations: [] }),
      ]);
      const answered =
        process.env.WATCH_REPORT_DEPENDENCIES === undefined &&
        Array.isArray(configuration.result) &&
        configuration.result.length === 2 &&
        "result" in registration;
      send(
        answered
          ? {
              jsonrpc: "2.0",
              id: message.id,
              result: { capabilities: { definitionProvider: true } },
            }
          : { jsonrpc: "2.0", id: message.id, error: { code: -32603, message: "unanswered" } },
      );
      return;
    }
    case "textDocument/didOpen":
      documents.set(message.params.textDocument.uri, message.params.textDocument.text);
      return;
    case "textDocument/didClose":
      documents.delete(message.params.textDocument.uri);
      return;
    case "textDocument/definition": {
      const { uri } = message.params.textDocument;
      const shape = /\/\/ def \S+ \d+ \d+ (\w+)/.exec(documents.get(uri) ?? "")?.[1];
      if (shape === "crash") process.exit(1);
      if (shape === "hang") return;
      if (shape === "error") {
        send({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: "refused" } });
        return;
      }
      setTimeout(() => {
        send({ jsonrpc: "2.0", id: message.id, result: definition(uri) });
        if (shape === "exits") process.stdout.end(() => process.exit(0));
      }, 20);
      return;
    }
    case "shutdown":
      send({ jsonrpc: "2.0", id: message.id, result: null });
      return;
    case "exit":
      process.exit(0);
  }
}

process.stdin.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const headerEnd = buffer.indexOf("\r\n\r\n");
    if (headerEnd < 0) return;
    const length = Number(/Content-Length: (\d+)/i.exec(buffer.subarray(0, headerEnd))[1]);
    if (buffer.length < headerEnd + 4 + length) return;
    const body = buffer.subarray(headerEnd + 4, headerEnd + 4 + length).toString();
    buffer = buffer.subarray(headerEnd + 4 + length);
    void handle(JSON.parse(body));
  }
});
