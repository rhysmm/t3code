import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as PythonInterpreters from "./PythonInterpreters.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as CodeNavigation from "./CodeNavigation.ts";
import { makeLspMessageReader } from "./LspConnection.ts";

// Project registration lives in the database; a `.known` file stands in for it here.
const knownWorkspaces = Layer.effect(
  KnownWorkspaces.KnownWorkspaces,
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const contains = (cwd: string) =>
      fileSystem.exists(`${cwd}/.known`).pipe(Effect.orElseSucceed(() => false));
    return KnownWorkspaces.KnownWorkspaces.of({
      contains,
      assertContains: (cwd) =>
        contains(cwd).pipe(
          Effect.flatMap((known) =>
            known ? Effect.void : Effect.fail(new KnownWorkspaces.UnknownWorkspaceError({ cwd })),
          ),
        ),
    });
  }),
);

const layer = CodeNavigation.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      WorkspacePaths.layer,
      knownWorkspaces,
      Layer.succeed(PythonInterpreters.PythonInterpreters, {
        resolve: () => Effect.succeed({ _tag: "Selected", path: "python3" }),
      }),
    ),
  ),
  Layer.provideMerge(NodeServices.layer),
);

const fakeServer = new URL("./fixtures/fakeLanguageServer.cjs", import.meta.url);

type ServerLayout = "typescript7" | "native-preview" | "effect-tsgo";
const serverScripts: Record<ServerLayout, string> = {
  typescript7: "typescript/bin/tsc",
  "native-preview": "@typescript/native-preview/bin/tsgo.js",
  "effect-tsgo": "@effect/tsgo/dist/effect-tsgo.cjs",
};

const makeWorkspace = (servers: ReadonlyArray<ServerLayout> = ["typescript7"], known = true) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-code-navigation-" });
    if (known) yield* fileSystem.writeFileString(path.join(root, ".known"), "");
    const fixturePath = yield* path.fromFileUrl(fakeServer);
    for (const server of servers) {
      const script = path.join(root, "node_modules", serverScripts[server]);
      yield* fileSystem.makeDirectory(path.dirname(script), { recursive: true });
      yield* fileSystem.writeFileString(
        script,
        `globalThis.fakeLanguageServerName = ${JSON.stringify(server)};\nrequire(${JSON.stringify(fixturePath)});\n`,
      );
    }
    if (servers.includes("typescript7")) {
      yield* fileSystem.writeFileString(
        path.join(root, "node_modules", "typescript", "package.json"),
        JSON.stringify({ version: "7.0.0" }),
      );
    }
    return root;
  });

const lookup = (cwd: string, contents: string, relativePath = "src/app.ts") =>
  Effect.gen(function* () {
    const navigation = yield* CodeNavigation.CodeNavigation;
    return yield* navigation.goToDefinition({
      cwd,
      relativePath,
      position: { line: 0, character: 0 },
      contents,
    });
  });

const found = (relativePath: string, line = 0, character = 0) => ({
  _tag: "Found",
  relativePath,
  position: { line, character },
});

describe("makeLspMessageReader", () => {
  it("frames messages wherever the stream splits them, including inside a UTF-8 character", () => {
    const bodies = [JSON.stringify({ id: 1, result: "café" }), JSON.stringify({ id: 2 })];
    const bytes = new TextEncoder().encode(
      bodies
        .map((body) => `Content-Length: ${new TextEncoder().encode(body).length}\r\n\r\n${body}`)
        .join(""),
    );
    for (let split = 0; split <= bytes.length; split++) {
      const read = makeLspMessageReader();
      expect([...read(bytes.subarray(0, split)), ...read(bytes.subarray(split))]).toEqual(bodies);
    }
  });
});

describe("CodeNavigation.goToDefinition", () => {
  it.live(
    "answers the server's own requests, then maps each answer shape to a workspace-relative target",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const root = yield* makeWorkspace();
        const outside = path.join(path.dirname(root), "elsewhere.ts");

        expect(yield* lookup(root, "// def src/lib/util.ts 4 2 link")).toEqual(
          found("src/lib/util.ts", 4, 2),
        );
        expect(yield* lookup(root, "// def other.ts 1 0 location")).toEqual(found("other.ts", 1));
        expect(yield* lookup(root, "// def src/app.ts 3 9 locations")).toEqual(
          found("src/app.ts", 3, 9),
        );
        expect(yield* lookup(root, `// def ${outside} 0 0 locations`)).toEqual({
          _tag: "OutsideWorkspace",
        });
        expect(yield* lookup(root, "const noMarker = 1;")).toEqual({ _tag: "NotFound" });
        expect(yield* lookup(root, "// def other.ts 1 0 location", "README.md")).toEqual({
          _tag: "NotFound",
        });
      }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live(
    "uses Pyright alongside TypeScript and returns external Python definitions as host files",
    () =>
      Effect.gen(function* () {
        const root = yield* makeWorkspace();
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const external = yield* fs.makeTempDirectoryScoped({ prefix: "t3-external-package-" });
        const externalFile = path.join(external, "fixture_package.py");
        yield* fs.writeFileString(externalFile, "def calculate(): pass\n");
        yield* fs.writeFileString(
          path.join(root, "pyrightconfig.json"),
          JSON.stringify({ extraPaths: [external] }),
        );
        yield* fs.writeFileString(path.join(root, "library.py"), "def local(): pass\n");
        yield* fs.writeFileString(path.join(root, "app.py"), "");
        const navigation = yield* CodeNavigation.CodeNavigation;
        const definition = (contents: string) =>
          navigation.goToDefinition({
            cwd: root,
            relativePath: "app.py",
            contents,
            position: { line: 1, character: 2 },
          });

        expect(yield* definition("from library import local\nlocal()")).toEqual(
          found("library.py", 0, 4),
        );
        expect(yield* lookup(root, "// def app.ts 1 0 location")).toEqual(found("app.ts", 1));
        expect(yield* definition("from fixture_package import calculate\ncalculate()")).toEqual({
          _tag: "FoundExternal",
          absolutePath: yield* fs.realPath(externalFile),
          position: { line: 0, character: 4 },
        });
      }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live("starts the first language server the workspace has, in order", () =>
    Effect.gen(function* () {
      for (const [servers, expected] of [
        [["typescript7", "native-preview", "effect-tsgo"], "typescript7__--lsp_--stdio.ts"],
        [["native-preview", "effect-tsgo"], "native-preview__--lsp_--stdio.ts"],
        [["effect-tsgo"], "effect-tsgo__tsc_--lsp_--stdio.ts"],
      ] as const) {
        const root = yield* makeWorkspace(servers);
        expect(yield* lookup(root, "// def @server 0 0 location")).toEqual(found(expected));
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(layer),
      // `node --watch` sets this for the server; a language server must not inherit it.
      Effect.provideService(HostProcess.Environment, { WATCH_REPORT_DEPENDENCIES: "1" }),
    ),
  );

  it.live("answers concurrent lookups from their own buffers", () =>
    Effect.gen(function* () {
      const root = yield* makeWorkspace();
      const results = yield* Effect.all(
        [lookup(root, "// def first.ts 1 0 locations"), lookup(root, "// def second.ts 2 0 link")],
        { concurrency: "unbounded" },
      );
      expect(results).toEqual([found("first.ts", 1), found("second.ts", 2)]);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live("starts the shipped typescript-language-server on the workspace's TypeScript 6", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      // A TypeScript 7 `tsc` beside a tsserver must not be taken for TypeScript 7's server.
      const root = yield* makeWorkspace(["typescript7"]);
      const lib = path.join(root, "node_modules", "typescript", "lib");
      yield* fileSystem.makeDirectory(lib, { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(root, "node_modules", "typescript", "package.json"),
        JSON.stringify({ version: "6.0.0" }),
      );
      // Records that it was started, then never answers.
      yield* fileSystem.writeFileString(
        path.join(lib, "tsserver.js"),
        `require("node:fs").writeFileSync(${JSON.stringify(path.join(root, "tsserver-started"))}, "");\nprocess.stdin.resume();\n`,
      );

      const result = yield* lookup(root, "// def @server 0 0 location").pipe(Effect.result);
      expect(result).not.toMatchObject({ success: { _tag: "Found" } });
      expect(yield* fileSystem.exists(path.join(root, "tsserver-started"))).toBe(true);
    }).pipe(
      Effect.scoped,
      Effect.provide(layer),
      Effect.provideService(CodeNavigation.DefinitionRequestTimeout, "3 seconds"),
    ),
  );

  it.live("keeps a server that timed out or refused, and replaces one that exited", () =>
    Effect.gen(function* () {
      const root = yield* makeWorkspace();
      const server = () =>
        lookup(root, "// def @pid 0 0 location").pipe(
          Effect.map((result) => (result._tag === "Found" ? result.relativePath : result._tag)),
        );
      const first = yield* server();

      expect(yield* lookup(root, "// def x.ts 0 0 hang").pipe(Effect.flip)).toMatchObject({
        timedOut: true,
      });
      expect(yield* lookup(root, "// def x.ts 0 0 error").pipe(Effect.flip)).toMatchObject({
        operation: "textDocument/definition",
      });
      expect(yield* server()).toBe(first);

      // Exiting after an answer leaves a dead server for the next lookup, which still succeeds.
      expect(yield* lookup(root, "// def x.ts 0 0 exits")).toEqual(found("x.ts"));
      const second = yield* server();
      expect(second).not.toBe(first);

      expect(yield* lookup(root, "// def x.ts 0 0 crash").pipe(Effect.flip)).toMatchObject({
        transport: true,
      });
      expect(yield* server()).not.toBe(second);
    }).pipe(
      Effect.scoped,
      Effect.provide(layer),
      Effect.provideService(CodeNavigation.DefinitionRequestTimeout, "500 millis"),
    ),
  );

  it.live("refuses a folder that is not a known workspace before starting anything", () =>
    Effect.gen(function* () {
      const root = yield* makeWorkspace(["typescript7"], false);
      expect(yield* lookup(root, "// def other.ts 1 0 location").pipe(Effect.flip)).toMatchObject({
        _tag: "UnknownWorkspaceError",
      });
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live("reports a workspace without a language server as unavailable", () =>
    Effect.gen(function* () {
      const root = yield* makeWorkspace([]);
      expect(yield* lookup(root, "const value = 1;")).toEqual({ _tag: "Unavailable" });
    }).pipe(
      Effect.scoped,
      Effect.provide(layer),
      // Servers start inside the service, which reads the environment it was built in.
      Effect.provideService(HostProcess.Environment, { PATH: "" }),
    ),
  );
});
