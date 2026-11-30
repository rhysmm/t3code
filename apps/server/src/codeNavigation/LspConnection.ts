import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { resolveSpawnCommand } from "@t3tools/shared/shell";

export class LanguageServerError extends Schema.TaggedError<LanguageServerError>()(
  "LanguageServerError",
  {
    /** `spawn`, `read`, `write`, or the JSON-RPC method that failed. */
    operation: Schema.String,
    timedOut: Schema.optional(Schema.Boolean),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.timedOut === true
      ? `Language server ${this.operation} timed out.`
      : `Language server ${this.operation} failed.`;
  }

  /** The process or its pipes broke, so no later request can succeed on it. */
  get transport(): boolean {
    return TRANSPORT_OPERATIONS.has(this.operation);
  }
}

const TRANSPORT_OPERATIONS: ReadonlySet<string> = new Set(["spawn", "read", "write"]);

export interface LspConnection {
  readonly request: (
    method: string,
    params: unknown,
    timeout: Duration.Input,
  ) => Effect.Effect<unknown, LanguageServerError>;
  readonly notify: (method: string, params: unknown) => Effect.Effect<void, LanguageServerError>;
}

const HEADER_END = new Uint8Array([13, 10, 13, 10]);
const SHUTDOWN_TIMEOUT = Duration.seconds(2);

function indexOfHeaderEnd(buffer: Uint8Array): number {
  outer: for (let index = 0; index + HEADER_END.length <= buffer.length; index++) {
    for (let offset = 0; offset < HEADER_END.length; offset++) {
      if (buffer[index + offset] !== HEADER_END[offset]) continue outer;
    }
    return index;
  }
  return -1;
}

/** Splits stdout into JSON-RPC bodies; Content-Length counts UTF-8 bytes, which may span chunks. */
export function makeLspMessageReader(): (chunk: Uint8Array) => ReadonlyArray<string> {
  const decoder = new TextDecoder();
  let buffer = new Uint8Array(0);
  let bodyLength: number | null = null;
  return (chunk) => {
    const next = new Uint8Array(buffer.length + chunk.length);
    next.set(buffer);
    next.set(chunk, buffer.length);
    buffer = next;
    const bodies: Array<string> = [];
    for (;;) {
      if (bodyLength === null) {
        const headerEnd = indexOfHeaderEnd(buffer);
        if (headerEnd < 0) break;
        const length = /content-length:\s*(\d+)/i.exec(
          decoder.decode(buffer.subarray(0, headerEnd)),
        )?.[1];
        buffer = buffer.subarray(headerEnd + HEADER_END.length);
        if (length === undefined) continue;
        bodyLength = Number(length);
      }
      if (buffer.length < bodyLength) break;
      bodies.push(decoder.decode(buffer.subarray(0, bodyLength)));
      buffer = buffer.subarray(bodyLength);
      bodyLength = null;
    }
    return bodies;
  };
}

const UnknownFromJsonString = Schema.fromJsonString(Schema.Unknown);
const decodeMessage = Schema.decodeUnknownOption(UnknownFromJsonString);
const encodeMessage = Schema.encodeSync(UnknownFromJsonString);

function frame(message: unknown): Uint8Array {
  const body = new TextEncoder().encode(encodeMessage(message));
  const header = new TextEncoder().encode(`Content-Length: ${body.length}\r\n\r\n`);
  const framed = new Uint8Array(header.length + body.length);
  framed.set(header);
  framed.set(body, header.length);
  return framed;
}

function replyToServerRequest(
  method: unknown,
  params: unknown,
  pythonInterpreter: string | null,
): unknown {
  if (method === "workspace/configuration" && Predicate.isObject(params)) {
    const items = params["items"];
    if (!Array.isArray(items)) return [];
    return items.map((item: unknown) =>
      pythonInterpreter !== null && Predicate.isObject(item) && item["section"] === "python"
        ? { pythonPath: pythonInterpreter }
        : null,
    );
  }
  return null;
}

/** A minimal JSON-RPC client over a language server's stdio, alive until the scope closes. */
export const makeLspConnection = Effect.fn("LspConnection.make")(function* (options: {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly pythonInterpreter: string | null;
  readonly env: NodeJS.ProcessEnv;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const scope = yield* Effect.scope;
  const spawnCommand = yield* resolveSpawnCommand(options.command, options.args, {
    env: options.env,
  });
  const child = yield* spawner
    .spawn(
      ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        cwd: options.cwd,
        env: options.env,
        extendEnv: false,
        shell: spawnCommand.shell,
        stdin: { stream: "pipe", endOnDone: false },
        forceKillAfter: Duration.seconds(2),
      }),
    )
    .pipe(Effect.mapError((cause) => new LanguageServerError({ operation: "spawn", cause })));

  const pending = new Map<
    number,
    { readonly method: string; readonly deferred: Deferred.Deferred<unknown, LanguageServerError> }
  >();
  const outgoing = yield* Queue.unbounded<Uint8Array, LanguageServerError>();
  const transportDown = yield* Deferred.make<never, LanguageServerError>();
  let nextId = 1;

  const failTransport = Effect.fn("LspConnection.failTransport")(function* (
    error: LanguageServerError,
  ) {
    if (!(yield* Deferred.fail(transportDown, error))) return;
    for (const [id, request] of pending) {
      pending.delete(id);
      yield* Deferred.fail(request.deferred, error);
    }
    yield* Queue.fail(outgoing, error);
  });

  const send = (message: unknown) =>
    Queue.offer(outgoing, frame(message)).pipe(
      Effect.flatMap((accepted) => (accepted ? Effect.void : Deferred.await(transportDown))),
    );

  // Runs per message; the request that is waiting owns the span.
  const route = Effect.fnUntraced(function* (body: string) {
    const decoded = decodeMessage(body);
    if (decoded._tag === "None" || !Predicate.isObject(decoded.value)) return;
    const message = decoded.value;
    const id = message["id"];
    if (Predicate.isString(message["method"])) {
      if (id === undefined || id === null) return;
      yield* send({
        jsonrpc: "2.0",
        id,
        result: replyToServerRequest(
          message["method"],
          message["params"],
          options.pythonInterpreter,
        ),
      }).pipe(Effect.ignore);
      return;
    }
    if (!Predicate.isNumber(id)) return;
    const request = pending.get(id);
    if (request === undefined) return;
    pending.delete(id);
    if (message["error"] !== undefined) {
      yield* Deferred.fail(
        request.deferred,
        new LanguageServerError({ operation: request.method, cause: message["error"] }),
      );
    } else {
      yield* Deferred.succeed(request.deferred, message["result"] ?? null);
    }
  });

  const read = makeLspMessageReader();
  yield* child.stdout.pipe(
    Stream.runForEach((chunk) => Effect.forEach(read(chunk), route, { discard: true })),
    Effect.matchCauseEffect({
      onFailure: (cause) =>
        failTransport(new LanguageServerError({ operation: "read", cause: Cause.squash(cause) })),
      onSuccess: () => failTransport(new LanguageServerError({ operation: "read" })),
    }),
    Effect.forkIn(scope),
  );
  // An unread stderr pipe fills and blocks the server; its text may hold source, so it is not logged.
  yield* child.stderr.pipe(Stream.runDrain, Effect.ignore, Effect.forkIn(scope));
  yield* Stream.fromQueue(outgoing).pipe(
    Stream.run(child.stdin),
    Effect.catchCause((cause) =>
      failTransport(new LanguageServerError({ operation: "write", cause: Cause.squash(cause) })),
    ),
    Effect.forkIn(scope),
  );

  const notify = (method: string, params: unknown) => send({ jsonrpc: "2.0", method, params });

  const request = Effect.fn("LspConnection.request")(function* (
    method: string,
    params: unknown,
    timeout: Duration.Input,
  ) {
    const id = nextId++;
    const deferred = yield* Deferred.make<unknown, LanguageServerError>();
    pending.set(id, { method, deferred });
    yield* send({ jsonrpc: "2.0", id, method, params });
    // The server keeps working on an abandoned request unless told to stop.
    const cancel = notify("$/cancelRequest", { id }).pipe(Effect.ignore);
    return yield* Effect.raceFirst(Deferred.await(deferred), Deferred.await(transportDown)).pipe(
      Effect.timeoutOrElse({
        duration: timeout,
        orElse: () =>
          cancel.pipe(
            Effect.andThen(
              Effect.fail(new LanguageServerError({ operation: method, timedOut: true })),
            ),
          ),
      }),
      Effect.onInterrupt(() => cancel),
      Effect.ensuring(Effect.sync(() => pending.delete(id))),
    );
  });

  // Added last so it runs first on close, while the reader and writer still run.
  yield* Scope.addFinalizer(
    scope,
    request("shutdown", null, SHUTDOWN_TIMEOUT).pipe(
      Effect.andThen(notify("exit", null)),
      Effect.ignore,
    ),
  );

  return { request, notify } satisfies LspConnection;
});
