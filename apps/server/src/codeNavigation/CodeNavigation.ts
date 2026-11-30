// @effect-diagnostics nodeBuiltinImport:off -- createRequire finds the shipped language server scripts on disk.
import * as NodeModule from "node:module";

import {
  goToDefinitionLanguageId,
  type ProjectGoToDefinitionInput,
  type ProjectGoToDefinitionResult,
  type ProjectTextPosition,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isNetworkPath } from "@t3tools/shared/path";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as RcMap from "effect/RcMap";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import {
  type LanguageServerError,
  type LspConnection,
  makeLspConnection,
} from "./LspConnection.ts";
import * as PythonInterpreters from "./PythonInterpreters.ts";

const IDLE_TIMEOUT = Duration.minutes(5);

/** How long one lookup waits; the first in a large repository also waits for the project to load. */
export const DefinitionRequestTimeout = Context.Reference<Duration.Input>(
  "t3/codeNavigation/DefinitionRequestTimeout",
  { defaultValue: () => Duration.seconds(60) },
);

class LanguageServerUnavailableError extends Schema.TaggedError<LanguageServerUnavailableError>()(
  "LanguageServerUnavailableError",
  { realRoot: Schema.String },
) {
  override get message(): string {
    return "No language server was found for the workspace.";
  }
}

interface LanguageServerCommand {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: NodeJS.ProcessEnv;
  readonly initializationOptions?: unknown;
}

class SessionKey extends Data.Class<{
  readonly realRoot: string;
  readonly pythonInterpreter: string | null;
}> {}

interface Session {
  readonly connection: LspConnection;
  /** One document sync and lookup at a time, so concurrent buffers cannot answer for each other. */
  readonly lock: Semaphore.Semaphore;
}

export class CodeNavigation extends Context.Service<
  CodeNavigation,
  {
    readonly goToDefinition: (
      input: ProjectGoToDefinitionInput,
    ) => Effect.Effect<
      ProjectGoToDefinitionResult,
      | LanguageServerError
      | KnownWorkspaces.UnknownWorkspaceError
      | WorkspacePaths.WorkspacePathOutsideRootError
    >;
  }
>()("t3/codeNavigation/CodeNavigation") {}

function positionOf(value: unknown): ProjectTextPosition | undefined {
  if (!Predicate.isObject(value)) return undefined;
  const { line, character } = value;
  return Predicate.isNumber(line) && Predicate.isNumber(character) && line >= 0 && character >= 0
    ? { line, character }
    : undefined;
}

/** The first target of a `Location`, `Location[]` or `LocationLink[]` answer. */
function firstDefinitionTarget(
  result: unknown,
): { readonly uri: string; readonly position: ProjectTextPosition } | undefined {
  const first: unknown = Array.isArray(result) ? result[0] : result;
  if (!Predicate.isObject(first)) return undefined;
  const uri = first["targetUri"] ?? first["uri"];
  const range = first["targetSelectionRange"] ?? first["targetRange"] ?? first["range"];
  const position = Predicate.isObject(range) ? positionOf(range["start"]) : undefined;
  return Predicate.isString(uri) && position !== undefined ? { uri, position } : undefined;
}

const requireFromServer = NodeModule.createRequire(import.meta.url);
function shippedScript(name: string): string | undefined {
  try {
    return requireFromServer.resolve(name);
  } catch {
    return undefined;
  }
}

// Shipped as a runtime dependency of the server, so it works without a global install.
function shippedTypeScriptLanguageServer(path: Path.Path): string | undefined {
  const manifest = shippedScript("typescript-language-server/package.json");
  return manifest === undefined ? undefined : path.join(path.dirname(manifest), "lib", "cli.mjs");
}

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
  const knownWorkspaces = yield* KnownWorkspaces.KnownWorkspaces;
  const pythonInterpreters = yield* PythonInterpreters.PythonInterpreters;

  const exists = (file: string) => fileSystem.exists(file).pipe(Effect.orElseSucceed(() => false));

  // TypeScript 7 ships a language server and no tsserver, so typescript-language-server cannot
  // drive it; TypeScript 6 and older have only tsserver, which it can.
  const resolveLanguageServer = Effect.fn("CodeNavigation.resolveLanguageServer")(function* ({
    realRoot,
    pythonInterpreter,
  }: SessionKey) {
    // Under `node --watch` this asks every Node child to report its module loads over IPC, and
    // tsserver's IPC parent, typescript-language-server, exits on the unknown message.
    const {
      ELECTRON_RUN_AS_NODE: _runAsNode,
      WATCH_REPORT_DEPENDENCIES: _watchReport,
      ...env
    } = yield* HostProcess.Environment;
    // A single-executable server cannot run scripts, so it borrows the user's node.
    const node = (yield* HostProcess.IsExecutable)
      ? {
          command: yield* resolveCommandPath("node", { env }).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
          ),
          env,
        }
      : {
          command: yield* HostProcess.ExecutablePath,
          env: { ...env, ELECTRON_RUN_AS_NODE: "1" },
        };
    if (node.command === null) return yield* new LanguageServerUnavailableError({ realRoot });
    if (pythonInterpreter !== null) {
      // Electron resolves the archived name even when the package lives in its .unpacked sibling.
      const resolved = shippedScript("pyright/langserver.index.js");
      const script = process.versions.electron
        ? resolved?.replace(
            /([\\/](?:app|server)\.asar)([\\/]node_modules[\\/]pyright[\\/])/,
            "$1.unpacked$2",
          )
        : resolved;
      if (!script) return yield* new LanguageServerUnavailableError({ realRoot });
      return {
        command: node.command,
        args: [script, "--stdio"],
        env: node.env,
      };
    }
    const modules = path.join(realRoot, "node_modules");
    const tsserver = path.join(modules, "typescript", "lib", "tsserver.js");
    const hasTsserver = yield* exists(tsserver);
    const shipped = hasTsserver ? shippedTypeScriptLanguageServer(path) : undefined;
    const candidates: ReadonlyArray<{
      readonly script: string;
      readonly args: ReadonlyArray<string>;
      readonly initializationOptions?: unknown;
    }> = [
      ...(hasTsserver
        ? []
        : [{ script: path.join(modules, "typescript", "bin", "tsc"), args: ["--lsp", "--stdio"] }]),
      {
        script: path.join(modules, "@typescript", "native-preview", "bin", "tsgo.js"),
        args: ["--lsp", "--stdio"],
      },
      {
        script: path.join(modules, "@effect", "tsgo", "dist", "effect-tsgo.cjs"),
        args: ["tsc", "--lsp", "--stdio"],
      },
      ...(shipped === undefined
        ? []
        : [
            {
              script: shipped,
              args: ["--stdio"],
              initializationOptions: {
                // Typing acquisition runs `npm install` of @types packages in the background.
                disableAutomaticTypingAcquisition: true,
                // Its syntax-only server answers while the project loads, resolving an imported
                // name to its import line.
                tsserver: { path: tsserver, useSyntaxServer: "never" },
              },
            },
          ]),
    ];
    for (const candidate of candidates) {
      if (!(yield* exists(candidate.script))) continue;
      return {
        command: node.command,
        args: [candidate.script, ...candidate.args],
        env: node.env,
        initializationOptions: candidate.initializationOptions,
      } satisfies LanguageServerCommand;
    }
    return yield* new LanguageServerUnavailableError({ realRoot });
  });

  const startSession = Effect.fn("CodeNavigation.startSession")(function* (key: SessionKey) {
    const { realRoot, pythonInterpreter } = key;
    const server = yield* resolveLanguageServer(key);
    const rootUri = (yield* path.toFileUrl(realRoot).pipe(Effect.orDie)).href;
    const connection = yield* makeLspConnection({ ...server, cwd: realRoot, pythonInterpreter });
    yield* connection.request(
      "initialize",
      {
        processId: process.pid,
        rootUri,
        workspaceFolders: [{ uri: rootUri, name: path.basename(realRoot) }],
        capabilities: {
          workspace: { configuration: pythonInterpreter !== null },
          textDocument: { definition: { linkSupport: true } },
        },
        initializationOptions: server.initializationOptions,
      },
      yield* DefinitionRequestTimeout,
    );
    yield* connection.notify("initialized", {});
    return { connection, lock: yield* Semaphore.make(1) } satisfies Session;
  });

  // Each interpreter has its own import paths; simultaneous clients may use different environments.
  const sessions = yield* RcMap.make({ lookup: startSession, idleTimeToLive: IDLE_TIMEOUT });

  const lookup = Effect.fn("CodeNavigation.lookup")(function* (
    session: Session,
    realRoot: string,
    relativePath: string,
    languageId: string,
    input: ProjectGoToDefinitionInput,
  ) {
    const { connection } = session;
    const uri = (yield* path.toFileUrl(path.join(realRoot, relativePath)).pipe(Effect.orDie)).href;
    const timeout = yield* DefinitionRequestTimeout;
    // Closing hands the file back to disk, so an agent's later edits are not hidden by this buffer.
    const answer = yield* Effect.acquireUseRelease(
      connection.notify("textDocument/didOpen", {
        textDocument: { uri, languageId, version: 1, text: input.contents },
      }),
      () =>
        connection.request(
          "textDocument/definition",
          { textDocument: { uri }, position: input.position },
          timeout,
        ),
      () =>
        connection.notify("textDocument/didClose", { textDocument: { uri } }).pipe(Effect.ignore),
    );
    const target = firstDefinitionTarget(answer);
    if (target === undefined) return { _tag: "NotFound" } as const;
    const url = URL.canParse(target.uri) ? new URL(target.uri) : undefined;
    const targetPath =
      url === undefined ? undefined : yield* path.fromFileUrl(url).pipe(Effect.option);
    if (targetPath?._tag !== "Some") return { _tag: "OutsideWorkspace" } as const;
    if (
      isNetworkPath(targetPath.value) &&
      !KnownWorkspaces.isWithinRoot(path, targetPath.value, realRoot)
    ) {
      return { _tag: "OutsideWorkspace" } as const;
    }
    const canonical = yield* fileSystem.realPath(targetPath.value).pipe(Effect.option);
    const realTarget = canonical._tag === "Some" ? canonical.value : targetPath.value;
    if (realTarget === realRoot || !KnownWorkspaces.isWithinRoot(path, realTarget, realRoot)) {
      if (
        canonical._tag === "Some" &&
        !isNetworkPath(realTarget) &&
        languageId === "python" &&
        goToDefinitionLanguageId(realTarget) === "python"
      ) {
        return {
          _tag: "FoundExternal",
          absolutePath: realTarget,
          position: target.position,
        } as const;
      }
      return { _tag: "OutsideWorkspace" } as const;
    }
    return {
      _tag: "Found",
      relativePath: path.relative(realRoot, realTarget).replaceAll(path.sep, "/"),
      position: target.position,
    } as const;
  });

  const goToDefinition: CodeNavigation["Service"]["goToDefinition"] = Effect.fn(
    "CodeNavigation.goToDefinition",
  )(function* (input) {
    const languageId = goToDefinitionLanguageId(input.relativePath);
    if (languageId === undefined) return { _tag: "NotFound" } as const;
    yield* knownWorkspaces.assertContains(input.cwd);
    const realRoot = yield* fileSystem
      .realPath(path.resolve(input.cwd))
      .pipe(
        Effect.mapError(
          (cause) => new KnownWorkspaces.UnknownWorkspaceError({ cwd: input.cwd, cause }),
        ),
      );
    const target = yield* workspacePaths.resolveRelativePathWithinRoot({
      workspaceRoot: realRoot,
      relativePath: input.relativePath,
    });
    const interpreter =
      languageId === "python"
        ? yield* pythonInterpreters.resolve(realRoot, input.pythonInterpreterPath)
        : null;
    if (interpreter !== null && interpreter._tag !== "Selected") return interpreter;
    if (interpreter !== null && input.pythonInterpreterOnly) {
      return { _tag: "PythonInterpreterSelected" } as const;
    }
    const key = new SessionKey({ realRoot, pythonInterpreter: interpreter?.path ?? null });
    return yield* Effect.gen(function* () {
      // A failed start stays in the map until it idles out, so it is dropped for the next try.
      const session = yield* RcMap.get(sessions, key).pipe(
        Effect.tapError(() => RcMap.invalidate(sessions, key)),
      );
      return yield* lookup(session, realRoot, target.relativePath, languageId, input).pipe(
        session.lock.withPermits(1),
        // A slow or refused answer leaves a working server; a broken one is replaced.
        Effect.tapError((error) =>
          error.transport ? RcMap.invalidate(sessions, key) : Effect.void,
        ),
      );
    }).pipe(
      Effect.scoped,
      // A server that died while idle fails the first request; a fresh one answers it.
      Effect.retry({
        times: 1,
        while: (error) => error._tag === "LanguageServerError" && error.transport,
      }),
      Effect.catchTags({
        LanguageServerUnavailableError: () => Effect.succeed({ _tag: "Unavailable" } as const),
      }),
    );
  });

  return CodeNavigation.of({ goToDefinition });
});

export const layer = Layer.effect(CodeNavigation, make);
