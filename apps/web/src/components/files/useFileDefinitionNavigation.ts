import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  goToDefinitionLanguageId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { isHostPath } from "@t3tools/shared/path";
import { useGT, useMessages } from "gt-react";
import { useEffect, useRef, useState } from "react";
import { create } from "zustand";

import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { type FileLocation, useRightPanelStore } from "~/rightPanelStore";
import { projectEnvironment } from "~/state/projects";
import { useStableCallback } from "~/hooks/useStableCallback";
import { useAtomCommand } from "~/state/use-atom-command";

/** Workspaces whose server found no language server; mod-click goes back to Pierre's carets there. */
export const useUnavailableWorkspaces = create<{ readonly keys: ReadonlySet<string> }>(() => ({
  keys: new Set(),
}));
const workspaceKey = (environmentId: EnvironmentId, cwd: string) =>
  JSON.stringify([environmentId, cwd]);

const LOADING_TOAST_DELAY_MS = 1_000;

export function isGoToDefinitionKey(event: KeyboardEvent): boolean {
  return (
    event.key === "F12" && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey
  );
}

/** VS Code's Go Back: Ctrl+- on macOS, Alt+Left elsewhere. */
export function isGoBackKey(event: KeyboardEvent, mac: boolean): boolean {
  if (event.shiftKey || event.metaKey) return false;
  return mac
    ? event.ctrlKey && !event.altKey && event.key === "-"
    : event.altKey && !event.ctrlKey && event.key === "ArrowLeft";
}

/** Looks up definitions for one file and moves the right panel to them, remembering the way back. */
export function useFileDefinitionNavigation(target: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly relativePath: string;
  readonly threadRef: ScopedThreadRef;
}) {
  const gt = useGT();
  const m = useMessages();
  const command = projectEnvironment.goToDefinition;
  const permitted = useAtomValue(command.permissionAtom(target.environmentId));
  const lookUp = useAtomCommand(command, { reportFailure: false });
  const requestRef = useRef(0);
  const languageId = isHostPath(target.relativePath)
    ? undefined
    : goToDefinitionLanguageId(target.relativePath);
  const python = languageId === "python";
  const [interpreterPicker, setInterpreterPicker] = useState<{
    readonly interpreters: ReadonlyArray<string>;
    readonly rejectedPath: string | null;
    readonly select: (path: string) => void;
    readonly cancel: () => void;
  } | null>(null);
  const unavailable = useUnavailableWorkspaces((state) =>
    state.keys.has(workspaceKey(target.environmentId, target.cwd)),
  );

  // A first lookup waits for the project to load; past a second it says so.
  const loadingRef = useRef<{
    readonly timer: ReturnType<typeof setTimeout>;
    toastId?: string;
  } | null>(null);
  const settleLoading = () => {
    const loading = loadingRef.current;
    loadingRef.current = null;
    if (loading === null) return;
    clearTimeout(loading.timer);
    if (loading.toastId !== undefined) toastManager.close(loading.toastId);
  };
  const cancel = () => {
    requestRef.current += 1;
    settleLoading();
  };

  const cancelOnUnmount = useStableCallback(cancel);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a lookup that answers after this file closed must not move the panel
  useEffect(() => cancelOnUnmount, [cancelOnUnmount]);

  const goToDefinition = async (
    origin: FileLocation,
    contents: string,
    pythonInterpreterPath?: string | null,
    selectingOnly = false,
  ): Promise<void> => {
    settleLoading();
    const request = ++requestRef.current;
    const loading: NonNullable<typeof loadingRef.current> = {
      timer: setTimeout(() => {
        loading.toastId = toastManager.add(
          stackedThreadToast({ type: "loading", title: gt("Looking up definition…") }),
        );
      }, LOADING_TOAST_DELAY_MS),
    };
    loadingRef.current = loading;
    const result = await lookUp({
      environmentId: target.environmentId,
      input: {
        cwd: target.cwd,
        relativePath: target.relativePath,
        position: { line: origin.line - 1, character: origin.character },
        contents: selectingOnly ? "" : contents,
        ...(selectingOnly ? { pythonInterpreterOnly: true } : {}),
        ...(pythonInterpreterPath === undefined ? {} : { pythonInterpreterPath }),
      },
    });
    if (loadingRef.current === loading) settleLoading();
    if (request !== requestRef.current || isAtomCommandInterrupted(result)) return;
    if (result._tag !== "Success") {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Could not go to definition"),
          description:
            thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt("An error occurred."),
        }),
      );
      return;
    }
    const answer = result.value;
    switch (answer._tag) {
      case "PythonInterpreterSelected":
        return;
      case "SelectPythonInterpreter":
        setInterpreterPicker({
          interpreters: answer.interpreters,
          rejectedPath: pythonInterpreterPath ?? null,
          cancel: () => setInterpreterPicker(null),
          select: (path) => {
            setInterpreterPicker(null);
            if (request === requestRef.current)
              void goToDefinition(origin, contents, path, selectingOnly);
          },
        });
        return;
      case "FoundExternal":
      case "Found": {
        const panels = useRightPanelStore.getState();
        panels.pushDefinitionOrigin(target.threadRef, origin);
        panels.openFile(
          target.threadRef,
          answer._tag === "FoundExternal" ? answer.absolutePath : answer.relativePath,
          answer.position.line + 1,
          answer.position.character,
          answer._tag === "FoundExternal",
        );
        return;
      }
      case "NotFound":
        toastManager.add(stackedThreadToast({ type: "info", title: gt("No definition found") }));
        return;
      case "OutsideWorkspace":
        toastManager.add(
          stackedThreadToast({ type: "info", title: gt("The definition is outside this project") }),
        );
        return;
      case "Unavailable": {
        if (python) {
          toastManager.add(
            stackedThreadToast({
              type: "warning",
              title: gt("Python language server unavailable"),
              description: gt(
                "If you run the standalone T3 CLI, install Node.js on the machine running T3 Code and make sure node is on its PATH.",
              ),
            }),
          );
          return;
        }
        const key = workspaceKey(target.environmentId, target.cwd);
        const { keys } = useUnavailableWorkspaces.getState();
        if (keys.has(key)) return;
        useUnavailableWorkspaces.setState({ keys: new Set(keys).add(key) });
        toastManager.add(
          stackedThreadToast({
            type: "warning",
            title: gt("No TypeScript language server found"),
            description: gt(
              "Go to definition needs TypeScript installed in the project's node_modules. Install it, then reload T3 Code.",
            ),
          }),
        );
        return;
      }
    }
  };

  return {
    enabled: permitted && (python || !unavailable) && languageId !== undefined,
    interpreterPicker,
    choosePythonInterpreter: () =>
      goToDefinition({ relativePath: target.relativePath, line: 1, character: 0 }, "", null, true),
    goToDefinition,
    /** Drops the pending lookup's answer, as the user has moved on. */
    cancel,
  };
}
