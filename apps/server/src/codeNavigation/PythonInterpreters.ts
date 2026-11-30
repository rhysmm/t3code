import * as HostProcess from "@t3tools/shared/HostProcess";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { isNetworkPath } from "@t3tools/shared/path";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import { LanguageServerError } from "./LspConnection.ts";

const petOutput = Schema.fromJsonString(
  Schema.Struct({
    environments: Schema.Array(
      Schema.Struct({
        executable: Schema.optional(Schema.NullOr(Schema.String)),
        project: Schema.optional(Schema.NullOr(Schema.String)),
        error: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
  }),
);
const decodePet = Schema.decodeUnknownOption(petOutput);

type Selection =
  | { readonly _tag: "Selected"; readonly path: string }
  | { readonly _tag: "SelectPythonInterpreter"; readonly interpreters: readonly string[] };

export class PythonInterpreters extends Context.Service<
  PythonInterpreters,
  {
    readonly resolve: (
      root: string,
      requested?: string | null,
    ) => Effect.Effect<Selection, LanguageServerError>;
  }
>()("t3/codeNavigation/PythonInterpreters") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const env = yield* HostProcess.Environment;
  const home = yield* HostProcess.HomeDirectory;
  const platform = yield* HostProcess.Platform;
  const executable = platform === "win32" ? "pet.exe" : "pet";
  const isFile = (file: string) =>
    fs.stat(file).pipe(
      Effect.map(
        (info) => info.type === "File" && (platform === "win32" || (info.mode & 0o111) !== 0),
      ),
      Effect.orElseSucceed(() => false),
    );

  const isInterpreter = Effect.fn("PythonInterpreters.isInterpreter")(function* (
    file: string,
    root: string,
  ) {
    if (!path.isAbsolute(file) || isNetworkPath(file) || !(yield* isFile(file))) return false;
    return yield* spawner
      .string(
        ChildProcess.make(file, ["-I", "-S", "-c", "import sys; print(sys.version_info.major)"], {
          cwd: root,
        }),
      )
      .pipe(
        Effect.timeout("5 seconds"),
        Effect.map((value) => value.trim() === "3"),
        Effect.orElseSucceed(() => false),
      );
  });

  // Microsoft's extensions ship PET for the host platform. A bare `pet` on PATH can be a snippet manager.
  const findPet = Effect.gen(function* () {
    if (env.T3CODE_PET_PATH && path.isAbsolute(env.T3CODE_PET_PATH)) return env.T3CODE_PET_PATH;
    for (const base of [
      ".vscode",
      ".vscode-server",
      ".vscode-insiders",
      ".vscode-server-insiders",
    ]) {
      const directory = path.join(home, base, "extensions");
      const names = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []));
      const extensions = names
        .filter((name) => /^ms-python\.(python|vscode-python-envs)-\d/.test(name))
        .sort((a, b) => b.localeCompare(a, "en", { numeric: true }));
      for (const extension of extensions) {
        const file = path.join(directory, extension, "python-env-tools", "bin", executable);
        if (yield* isFile(file)) return file;
      }
    }
    return undefined;
  });

  const discover = Effect.fn("PythonInterpreters.discover")(function* (root: string) {
    const choices = new Map<string, boolean>();
    const pet = yield* findPet;
    if (pet !== undefined) {
      const output = yield* spawner
        .string(ChildProcess.make(pet, ["find", "--json", root], { cwd: root }))
        .pipe(
          Effect.timeout("15 seconds"),
          Effect.map(decodePet),
          Effect.orElseSucceed(() => Option.none()),
        );
      if (Option.isSome(output)) {
        for (const candidate of output.value.environments) {
          const file = candidate.executable;
          if (!file || !path.isAbsolute(file) || candidate.error) continue;
          const local =
            (candidate.project && path.relative(root, candidate.project) === "") ||
            isWithinRoot(path, file, root);
          choices.set(file, choices.get(file) === true || local);
        }
      }
    }
    if (choices.size === 0) {
      for (const directory of [".venv", "venv"]) {
        const file =
          platform === "win32"
            ? path.join(root, directory, "Scripts", "python.exe")
            : path.join(root, directory, "bin", "python");
        if (yield* isFile(file)) choices.set(file, true);
      }
      for (const name of ["python3", "python"]) {
        const file = yield* resolveCommandPath(name, { env });
        if (file !== null) {
          if (!choices.has(file)) choices.set(file, false);
          break;
        }
      }
    }
    const local = [...choices]
      .filter(([, belongs]) => belongs)
      .map(([file]) => file)
      .sort();
    const global = [...choices]
      .filter(([, belongs]) => !belongs)
      .map(([file]) => file)
      .sort();
    return { paths: [...local, ...global], local };
  });

  const discovery = yield* Cache.make({
    capacity: 32,
    timeToLive: "2 minutes",
    lookup: discover,
  });
  const resolve: PythonInterpreters["Service"]["resolve"] = Effect.fn("PythonInterpreters.resolve")(
    function* (root, requested) {
      const digest = yield* Effect.promise(() =>
        crypto.subtle.digest("SHA-256", new TextEncoder().encode(root)),
      );
      const filePath = path.join(
        stateDir,
        "python-interpreters",
        Buffer.from(digest).toString("hex"),
      );
      if (requested === undefined) {
        const saved = yield* fs.readFileString(filePath).pipe(Effect.orElseSucceed(() => ""));
        if (saved && path.isAbsolute(saved) && (yield* isFile(saved)))
          return { _tag: "Selected", path: saved } as const;
      }
      if (requested === null) yield* Cache.invalidate(discovery, root);
      const { paths, local } = yield* Cache.get(discovery, root);
      if (typeof requested === "string") {
        if (!(yield* isInterpreter(requested, root))) {
          return { _tag: "SelectPythonInterpreter", interpreters: paths } as const;
        }
        yield* writeFileStringAtomically({ filePath, contents: requested }).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
          Effect.mapError(
            (cause) => new LanguageServerError({ operation: "remember Python interpreter", cause }),
          ),
        );
        return { _tag: "Selected", path: requested } as const;
      }
      const preferred = local.length === 1 ? local[0] : paths.length === 1 ? paths[0] : undefined;
      if (requested === undefined && preferred !== undefined)
        return { _tag: "Selected", path: preferred } as const;
      return { _tag: "SelectPythonInterpreter", interpreters: paths } as const;
    },
  );
  return PythonInterpreters.of({ resolve });
});

export const layer = Layer.effect(PythonInterpreters, make);
