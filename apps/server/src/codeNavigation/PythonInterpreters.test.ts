import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as PythonInterpreters from "./PythonInterpreters.ts";

it.effect(
  "prefers a project-associated PET environment and remembers an explicit choice across restarts",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const host = yield* fs.makeTempDirectoryScoped();
      const root = path.join(host, "project");
      const poetry = path.join(host, "poetry-env", "python");
      const other = path.join(host, "system", "python");
      yield* fs.makeDirectory(root);
      for (const file of [poetry, other]) {
        yield* fs.makeDirectory(path.dirname(file));
        yield* fs.writeFileString(file, "", { mode: 0o700 });
      }
      const pet = path.join(host, "pet");
      // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- Models a project-specific PET response without relying on the host IDE.
      const processes = Layer.mock(ChildProcessSpawner.ChildProcessSpawner)({
        string: (command) =>
          Effect.sync(() => {
            if (command._tag === "StandardCommand" && command.command === other) return "3\n";
            expect(command).toMatchObject({ command: pet, args: ["find", "--json", root] });
            return JSON.stringify({
              environments: [
                { executable: other },
                { executable: poetry, project: root },
                { executable: "/broken", error: "broken symlink" },
              ],
            });
          }),
      });
      const layer = PythonInterpreters.layer.pipe(Layer.provide(processes));
      yield* Effect.gen(function* () {
        yield* Effect.gen(function* () {
          const { resolve } = yield* PythonInterpreters.PythonInterpreters;
          expect(yield* resolve(root)).toEqual({ _tag: "Selected", path: poetry });
          const options = { _tag: "SelectPythonInterpreter", interpreters: [poetry, other] };
          expect(yield* resolve(root, null)).toEqual(options);
          expect(yield* resolve(root, path.join(host, "unlisted"))).toEqual(options);
          expect(yield* resolve(root, other)).toEqual({ _tag: "Selected", path: other });
        }).pipe(Effect.provide(layer));
        const next = yield* PythonInterpreters.PythonInterpreters.use((service) =>
          service.resolve(root),
        ).pipe(Effect.provide(layer));
        expect(next).toEqual({ _tag: "Selected", path: other });
      }).pipe(
        Effect.provide(ServerConfig.layerTest(root, path.join(host, "t3"))),
        Effect.provideService(HostProcess.Environment, { T3CODE_PET_PATH: pet }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("discovers a local virtualenv on a host without PET and handles an empty host", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const host = yield* fs.makeTempDirectoryScoped();
    const root = path.join(host, "project");
    const python = path.join(root, ".venv", "bin", "python");
    yield* fs.makeDirectory(path.dirname(python), { recursive: true });
    yield* fs.writeFileString(python, "", { mode: 0o700 });
    yield* Effect.gen(function* () {
      const { resolve } = yield* PythonInterpreters.PythonInterpreters;
      const empty = { _tag: "SelectPythonInterpreter", interpreters: [] };
      expect(yield* resolve(host)).toEqual(empty);
      expect(yield* resolve(host, "python")).toEqual(empty);
      const invalid = path.join(host, "unrelated");
      yield* fs.writeFileString(invalid, "", { mode: 0o700 });
      expect(yield* resolve(host, invalid)).toEqual(empty);
      expect(yield* resolve(host, python)).toEqual({ _tag: "Selected", path: python });
      expect(yield* resolve(host)).toEqual({ _tag: "Selected", path: python });
      expect(yield* resolve(root)).toEqual({ _tag: "Selected", path: python });
    }).pipe(
      Effect.provide(
        PythonInterpreters.layer.pipe(
          Layer.provide(ServerConfig.layerTest(root, path.join(host, "t3"))),
          Layer.provide(
            // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- Models an interpreter probe without relying on a host Python installation.
            Layer.mock(ChildProcessSpawner.ChildProcessSpawner)({
              string: (command) =>
                Effect.succeed(
                  command._tag === "StandardCommand" && command.command === python ? "3\n" : "",
                ),
            }),
          ),
        ),
      ),
      Effect.provideService(HostProcess.Environment, { PATH: "" }),
      Effect.provideService(HostProcess.HomeDirectory, host),
      Effect.provideService(HostProcess.Platform, "darwin"),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);
