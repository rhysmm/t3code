import { DEFAULT_THEMES, preloadHighlighter, VirtualizedFile } from "@pierre/diffs";
import {
  EnvironmentId,
  ProjectGoToDefinitionError,
  ThreadId,
  type ProjectReadFileResult,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { StrictMode, type ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";
import { act, fakeTimers, render } from "../../../test/render";
import appCss from "~/index.css?inline";
import { isMacPlatform } from "~/lib/utils";
import { ToastProvider, toastManager } from "~/components/ui/toast";
import {
  createWorkspaceFocusController,
  startWorkspaceFocus,
  workspaceAreaProps,
} from "~/lib/workspaceFocus";

const state = vi.hoisted(() => ({
  file: null as ProjectReadFileResult | null,
  optimistic: null as ProjectReadFileResult | null,
  writeFile: vi.fn(),
  localEnvironment: true,
  localFileConfig: false,
  desktopFileBridge: undefined as ReturnType<
    typeof import("./useLocalTextFile").getLocalTextFileBridge
  >,
  goToDefinition: vi.fn(),
  canWriteFiles: true,
  assetUrl: { _tag: "Loading" } as import("~/assets/assetUrls").AssetUrlState,
  assetResources: [] as Array<import("@t3tools/contracts").AssetResource>,
  mintUrl: vi.fn<() => Promise<string | null>>(),
  browserAssetMints: 0,
  openedBrowserUrls: [] as string[],
  diffWorkersReady: true,
}));

vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => ({
  ...(await original()),
  runAtomCommand: ((_registry: unknown, _command: unknown, request: unknown) =>
    state.writeFile(request)) as never,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
  useEnvironmentScope: ((_environmentId: unknown, scope: string) =>
    scope !== "filesystem:write" || state.canWriteFiles) as never,
}));
vi.mock(import("~/state/filesystem"), async (original) => ({
  ...(await original()),
  useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
}));
vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: { label: string }) =>
    command.label === "environment-data:projects:go-to-definition"
      ? state.goToDefinition
      : state.writeFile) as never,
}));
vi.mock(import("~/state/projects"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const permitted = Atom.make(true);
  return {
    ...actual,
    projectEnvironment: {
      ...actual.projectEnvironment,
      goToDefinition: {
        ...actual.projectEnvironment.goToDefinition,
        permissionAtom: () => permitted,
      },
    },
  };
});
vi.mock(import("~/state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const noConfig = Atom.make(null);
  const config = Atom.make({ environment: { platform: { os: "darwin" } } });
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      configValueAtom: (() => (state.localFileConfig ? config : noConfig)) as never,
    },
  };
});
vi.mock(import("~/remoteOpen"), async (original) => ({
  ...(await original()),
  useRemoteOpenState: () => ({ mode: "local-exec" }) as never,
  useRemoteOpenResolution: () =>
    ({
      state: { mode: state.localEnvironment ? "local-exec" : "remote-unavailable" },
      isResolved: true,
    }) as never,
}));
vi.mock(import("./useLocalTextFile"), async (original) => ({
  ...(await original()),
  getLocalTextFileBridge: () => state.desktopFileBridge,
}));
vi.mock(import("~/hooks/useTheme"), async (original) => ({
  ...(await original()),
  useTheme: () => ({ resolvedTheme: "dark" }) as never,
  useRenderedAppearance: () => "dark",
}));
vi.mock(import("~/hooks/useWorkspaceMutationRefresh"), () => ({
  useWorkspaceMutationRefresh: vi.fn(),
}));
vi.mock(import("~/assets/assetUrls"), async (original) => ({
  ...(await original()),
  useAssetUrlRefresh: () => state.mintUrl,
  useAssetUrlState: (
    _environmentId: unknown,
    resource: import("@t3tools/contracts").AssetResource | null,
  ) => {
    if (resource) state.assetResources.push(resource);
    return state.assetUrl;
  },
}));
vi.mock(import("~/browser/previewRuntime"), async (original) => ({
  ...(await original()),
  usePreviewAvailable: () => true,
}));
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironmentHttpBaseUrl: () => "http://environment.test",
}));
vi.mock(import("~/state/assets"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const Effect = await import("effect/Effect");
  // Like the real query family, a minted URL stays cached until the atom is refreshed.
  const createUrl = Atom.family((_key: string) =>
    Atom.make(
      Effect.sync(() => ({
        relativeUrl: `/api/assets/mint-${++state.browserAssetMints}/page.html`,
        expiresAt: Number.MAX_SAFE_INTEGER,
      })),
    ).pipe(Atom.keepAlive),
  );
  return {
    ...actual,
    assetEnvironment: {
      ...actual.assetEnvironment,
      createUrl: ((target: { input: { resource: { path: string } } }) =>
        createUrl(target.input.resource.path)) as never,
    },
  };
});
vi.mock(import("~/browser/openFileInPreview"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    openFileInPreview: (async (input: Parameters<typeof actual.openFileInPreview>[0]) => {
      const result = await input.createAssetUrl({
        environmentId: input.threadRef.environmentId,
        input: {
          resource: {
            _tag: "workspace-file",
            threadId: input.threadRef.threadId,
            path: input.filePath,
          },
        },
      });
      if (result._tag === "Success") state.openedBrowserUrls.push(result.value.relativeUrl);
      return AsyncResult.success(undefined);
    }) as never,
  };
});
// The Word engine compiles a large WebAssembly bundle; these tests only need the URL it loads.
vi.mock(import("./OfficeFilePreview"), () => ({
  OfficeFilePreview: ({ src }: { src: string }) => <div data-testid="office-preview">{src}</div>,
}));
vi.mock(import("./FileBreadcrumbs"), () => ({ FileBreadcrumbs: () => <></> }));
vi.mock(import("./FileBrowserPanel"), () => ({
  default: () => (
    <div role="tree">
      <button type="button" role="treeitem" data-item-path="src/">
        src
      </button>
      <button type="button" role="treeitem" data-item-path="server.ts">
        server.ts
      </button>
    </div>
  ),
}));
vi.mock(import("../DiffWorkerPoolProvider"), () => ({
  // Like the real provider, a pool that is still starting unmounts the viewer it wraps.
  DiffWorkerPoolProvider: ({ children }: { children?: ReactNode }) => (
    <>{state.diffWorkersReady ? children : null}</>
  ),
}));
vi.mock(import("./projectFilesQueryState"), async (original) => ({
  ...(await original()),
  useProjectFileQuery: () => ({
    data: state.file,
    error: null,
    isPending: false,
    readError: null,
    isNotFile: false,
    isFile: true,
    refresh: vi.fn(),
  }),
  getOptimisticProjectFileQueryData: () => state.optimistic,
  getUnsavedProjectFileQueryData: () => null,
  setProjectFileQueryData: (
    _environmentId: EnvironmentId,
    _cwd: string,
    relativePath: string,
    contents: string,
  ) => {
    state.optimistic = { relativePath, contents, truncated: false, byteLength: contents.length };
  },
  confirmProjectFileQueryData: () => true,
}));

import FilePreviewPanel from "./FilePreviewPanel";
import { ChunkedMarkdown } from "./ChunkedMarkdown";
import { splitMarkdown } from "@t3tools/shared/markdownChunks";
import { useRightPanelStore } from "~/rightPanelStore";
import { useUnavailableWorkspaces } from "./useFileDefinitionNavigation";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";

const environmentId = EnvironmentId.make("markdown-preview-test");
const threadRef = { environmentId, threadId: ThreadId.make("thread") };
function setup() {
  const keys = ["t3code.fileExplorerOpen", "t3code.renderMarkdown"];
  const previous = keys.map((key) => localStorage.getItem(key));
  localStorage.setItem(keys[0]!, "false");
  localStorage.setItem(keys[1]!, "true");
  state.file = null;
  state.optimistic = null;
  state.localEnvironment = true;
  state.localFileConfig = false;
  state.desktopFileBridge = undefined;
  state.assetUrl = { _tag: "Loading" };
  state.assetResources = [];
  state.openedBrowserUrls = [];
  state.diffWorkersReady = true;
  let mints = 0;
  state.mintUrl.mockReset().mockImplementation(async () => `/assets/report.docx?mint=${++mints}`);
  state.writeFile.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.goToDefinition.mockReset();
  state.canWriteFiles = true;
  return {
    [Symbol.dispose]() {
      useRightPanelStore.setState({
        byThreadKey: {},
        definitionOriginsByThreadKey: {},
        revealRequestIdByPath: {},
      });
      useRightPanelStore.persist.clearStorage();
      useUnavailableWorkspaces.setState({ keys: new Set() });
      for (const [index, key] of keys.entries()) {
        const value = previous[index];
        if (value == null) localStorage.removeItem(key);
        else localStorage.setItem(key, value);
      }
    },
  };
}

function markdownPreview(
  truncated: boolean,
  contents = "- [ ] Keep the rest of this file\n",
  relativePath = "tasks.md",
) {
  state.file = {
    relativePath,
    contents,
    byteLength: truncated ? 1_200_000 : contents.length,
    truncated,
  };
  return filePreview(relativePath);
}

function filePreview(
  relativePath: string,
  workspaceMutationId: string | null = null,
  reveal: { line: number | null; character?: number | null; requestId: number } | null = null,
  readOnlyDefinition = false,
) {
  return (
    <FilePreviewPanel
      environmentId={environmentId}
      cwd="/workspace"
      projectName="Project"
      relativePath={relativePath}
      threadRef={threadRef}
      composerDraftTarget={threadRef}
      keybindings={[]}
      availableEditors={[]}
      openInShortcutEnabled={false}
      readOnlyDefinition={readOnlyDefinition}
      revealLine={reveal?.line ?? null}
      revealCharacter={reveal?.character ?? null}
      revealRequestId={reveal?.requestId ?? 0}
      onOpenFile={vi.fn()}
      onNavigateFolder={vi.fn()}
      folderTrail={undefined}
      onPendingChange={vi.fn()}
      selectedFilePending={false}
      workspaceMutationId={workspaceMutationId}
    />
  );
}

function documentPreview(workspaceMutationId: string, fileRevision: string) {
  state.file = null;
  state.assetUrl = {
    _tag: "Success",
    url: "/assets/report.docx",
    expiresAt: Number.MAX_SAFE_INTEGER,
    fileRevision,
  };
  return filePreview("report.docx", workspaceMutationId);
}

function deepActiveElement() {
  let active = document.activeElement;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  return active;
}

describe("desktop files outside the workspace", () => {
  it("reveals the linked line in the editor when the read-only viewer is still scrolling", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["text"] });
    const absolutePath = "/other/local-file.txt";
    const contents = Array.from({ length: 400 }, (_, i) => `Line ${i + 1}`).join("\n");
    const file = { key: "file", absolutePath, contents };
    const opening = Promise.withResolvers<typeof file>();
    state.localFileConfig = true;
    state.desktopFileBridge = {
      openLocalTextFile: () => opening.promise,
      saveLocalTextFile: vi.fn(),
      getClientPlatform: () => "darwin",
    };
    state.file = {
      relativePath: absolutePath,
      contents,
      byteLength: contents.length,
      truncated: false,
    };
    // Hold the read-only viewer's scroll until the desktop bridge supplies the editable file.
    using readOnlyScroll = vi
      .spyOn(VirtualizedFile.prototype, "scrollToLine")
      .mockImplementation(() => {});
    await using screen = await render(
      <div style={{ height: 400, display: "flex", flexDirection: "column" }}>
        {filePreview(absolutePath, null, { line: 240, requestId: 1 })}
      </div>,
    );
    await vi.waitFor(() => expect(readOnlyScroll).toHaveBeenCalled());
    await act(() => opening.resolve(file));
    await expect.element(screen.getByRole("button", { name: "Save changes" })).toBeDisabled();
    await vi.waitFor(() => {
      const scroller = screen.container.querySelector(".file-preview-virtualizer");
      const row = screen.container
        .querySelector("diffs-container")
        ?.shadowRoot?.querySelector('[data-line="240"]');
      expect(scroller).not.toBeNull();
      expect(row).not.toBeNull();
      const viewport = scroller!.getBoundingClientRect();
      const line = row!.getBoundingClientRect();
      expect(Math.abs((viewport.top + viewport.bottom - line.top - line.bottom) / 2)).toBeLessThan(
        3,
      );
    });
  });

  it("saves with the editor shortcut and keeps the draft on a disk conflict", async () => {
    using _settings = setup();
    state.localFileConfig = true;
    const absolutePath = "/other/local-file.txt";
    const contents = "original\n";
    const openLocalTextFile = vi.fn(async () => ({ key: "file", absolutePath, contents }));
    const saveLocalTextFile = vi
      .fn<() => Promise<"saved" | "conflict">>()
      .mockResolvedValueOnce("saved")
      .mockResolvedValueOnce("conflict");
    state.desktopFileBridge = {
      openLocalTextFile,
      saveLocalTextFile,
      getClientPlatform: () => "darwin",
    };
    state.file = {
      relativePath: absolutePath,
      contents,
      byteLength: contents.length,
      truncated: false,
    };
    await using screen = await render(filePreview(absolutePath));

    await expect.element(screen.getByRole("button", { name: "Save changes" })).toBeDisabled();
    const focus = screen.getByLabelText("File contents");
    (focus.element() as HTMLElement).focus();
    await vi.waitFor(() => expect(deepActiveElement()?.matches("[data-content]")).toBe(true));
    await userEvent.keyboard("x");
    expect(saveLocalTextFile).not.toHaveBeenCalled();
    const saveShortcut = isMacPlatform(navigator.platform)
      ? "{Meta>}s{/Meta}"
      : "{Control>}s{/Control}";
    await userEvent.keyboard(saveShortcut);
    await expect.element(screen.getByRole("button", { name: "Save changes" })).toBeDisabled();
    expect(openLocalTextFile).toHaveBeenCalledWith({ absolutePath });
    expect(saveLocalTextFile).toHaveBeenCalledExactlyOnceWith({
      key: "file",
      contents: `x${contents}`,
    });

    await userEvent.keyboard("y");
    state.file = null;
    await screen.rerender(filePreview(absolutePath));
    await userEvent.keyboard(saveShortcut);
    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent("The file changed on disk. Your edits are still here.");
    expect(saveLocalTextFile).toHaveBeenLastCalledWith({ key: "file", contents: `xy${contents}` });
    expect(deepActiveElement()?.textContent).toContain("xyoriginal");
    expect(state.writeFile).not.toHaveBeenCalled();
  });

  it.each([
    { kind: "remote", local: false, platform: "darwin" },
    { kind: "non-native", local: true, platform: "win32" },
    { kind: "package definition", local: true, platform: "darwin" },
  ])("keeps $kind files read-only", async ({ kind, local, platform }) => {
    using _settings = setup();
    state.localEnvironment = local;
    state.localFileConfig = true;
    const absolutePath = "/other/preview-only.txt";
    const contents = "preview only\n";
    const openLocalTextFile = vi.fn();
    state.desktopFileBridge = {
      openLocalTextFile,
      saveLocalTextFile: vi.fn(),
      getClientPlatform: () => platform,
    };
    state.file = {
      relativePath: absolutePath,
      contents,
      byteLength: contents.length,
      truncated: false,
    };
    await using screen = await render(
      filePreview(absolutePath, null, null, kind === "package definition"),
    );

    await expect.element(screen.getByText("preview only", { exact: true })).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Save changes" }))
      .not.toBeInTheDocument();
    expect(openLocalTextFile).not.toHaveBeenCalled();
  });
});

describe("source file focus", () => {
  it("hands panel focus to the file's editor, which owns mod+f", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const panel = () => (
      <div {...workspaceAreaProps("panel", 1, "Workspace panel")}>
        <div data-right-panel-surface-content>{filePreview("server.ts")}</div>
      </div>
    );
    const editorHasFocus = () => expect(deepActiveElement()?.matches("[data-content]")).toBe(true);

    await using screen = await render(panel());
    const focus = createWorkspaceFocusController(document);
    using _focus = { [Symbol.dispose]: focus.dispose };
    expect(focus.focus("panel")).toBe(true);
    state.file = {
      relativePath: "server.ts",
      contents: "const server = 1;\n",
      byteLength: 18,
      truncated: false,
    };
    await screen.rerender(panel());
    await vi.waitFor(editorHasFocus);
    await userEvent.keyboard("x");
    await vi.waitFor(() => expect(deepActiveElement()?.textContent).toContain("xconst server"));

    (deepActiveElement() as HTMLElement).blur();
    expect(focus.focus("panel", false)).toBe(true);
    await vi.waitFor(editorHasFocus);
    await userEvent.keyboard(
      isMacPlatform(navigator.platform) ? "{Meta>}f{/Meta}" : "{Control>}f{/Control}",
    );
    await vi.waitFor(() => expect(deepActiveElement()).toBeInstanceOf(HTMLInputElement));

    const findField = deepActiveElement() as HTMLInputElement;
    await userEvent.keyboard("server");
    findField.blur();
    expect(focus.focus("panel", false)).toBe(true);
    await vi.waitFor(editorHasFocus);
    const editor = deepActiveElement() as HTMLElement;
    await userEvent.keyboard("ab");
    await vi.waitFor(() => expect(editor.textContent).toContain("xabconst server"));
    expect(findField.value).toBe("server");
    editorHasFocus();
  });

  it("focuses the editor when a file row is clicked or activated with Enter", async () => {
    using _settings = setup();
    localStorage.setItem("t3code.fileExplorerOpen", "true");
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    state.file = {
      relativePath: "server.ts",
      contents: "const server = 1;\n",
      byteLength: 18,
      truncated: false,
    };
    await using screen = await render(
      <div {...workspaceAreaProps("panel", 1, "Workspace panel")} style={{ width: 900 }}>
        <div data-right-panel-surface-content>{filePreview("server.ts")}</div>
      </div>,
    );
    using _focus = {
      [Symbol.dispose]: startWorkspaceFocus({ subscribe: () => () => {} } as never),
    };
    const editorHasFocus = () => expect(deepActiveElement()?.matches("[data-content]")).toBe(true);
    // The explorer measures its parent row; a wrapper without a box would cap it at the minimum.
    await expect
      .element(screen.getByRole("separator", { name: "Resize file explorer" }))
      .toHaveAttribute("aria-valuemax", "560");
    const folderRow = screen.getByRole("treeitem", { name: "src" });
    const fileRow = screen.getByRole("treeitem", { name: "server.ts" });

    (folderRow.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    expect(document.activeElement).toBe(folderRow.element());

    await userEvent.click(fileRow);
    await vi.waitFor(editorHasFocus);

    (fileRow.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(editorHasFocus);
  });
});

describe("go to definition", () => {
  // Renders the active file tab the way the right panel does, so jumps and Go Back reach it.
  function RightPanelFile() {
    const panel = useRightPanelStore((store) => store.byThreadKey[scopedThreadKey(threadRef)]);
    const surface = panel?.surfaces.find((entry) => entry.id === panel.activeSurfaceId);
    if (surface?.kind !== "file") return null;
    return (
      <div style={{ width: 520, height: 400, display: "flex", flexDirection: "column" }}>
        {filePreview(surface.relativePath, null, {
          line: surface.revealLine,
          character: surface.revealCharacter ?? null,
          requestId: surface.revealRequestId,
        })}
      </div>
    );
  }

  it("jumps from a mod-clicked token on a wrapped line and from F12, then goes back through both", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const wrapped = `const value = "${"wrap ".repeat(40)}" + bar(foo);`;
    const contents = `const foo = 1;\n${wrapped}\n`;
    state.file = {
      relativePath: "app.ts",
      contents,
      byteLength: contents.length,
      truncated: false,
    };
    const found = (line: number, character: number) =>
      AsyncResult.success({ _tag: "Found", relativePath: "app.ts", position: { line, character } });
    state.goToDefinition
      .mockResolvedValueOnce(found(0, 6))
      .mockResolvedValueOnce(found(1, wrapped.indexOf("foo")));
    const mac = isMacPlatform(navigator.platform);
    const mod = mac ? "Meta" : "Control";
    useRightPanelStore.getState().openFile(threadRef, "app.ts");

    await using _screen = await render(<RightPanelFile />);
    const shadow = () =>
      [...document.querySelectorAll(".file-preview-virtualizer *")].find((el) => el.shadowRoot)
        ?.shadowRoot ?? null;
    const token = (text: string, line: number) =>
      [
        ...(shadow()?.querySelectorAll<HTMLElement>(`[data-line="${line}"] [data-char]`) ?? []),
      ].find((element) => element.textContent === text);
    const carets = () => shadow()?.querySelectorAll("[data-caret]").length ?? 0;
    await vi.waitFor(() => expect(shadow()?.querySelector("[data-content]")).toBeTruthy());
    await vi.waitFor(() => expect(token("bar", 2)).toBeDefined());
    const bar = token("bar", 2)!;
    expect(
      bar.getBoundingClientRect().top,
      "bar must sit on a wrapped row of its line",
    ).toBeGreaterThan(token("const", 2)!.getBoundingClientRect().bottom);

    await userEvent.click(token("foo", 1)!);
    await userEvent.keyboard(`{${mod}>}`);
    await userEvent.hover(bar);
    expect(getComputedStyle(bar).cursor).toBe("pointer");
    await userEvent.keyboard(`{/${mod}}`);
    expect(getComputedStyle(bar).textDecorationLine).not.toContain("underline");
    await userEvent.keyboard(`{${mod}>}`);
    expect(getComputedStyle(bar).textDecorationLine).toContain("underline");
    expect(state.goToDefinition).not.toHaveBeenCalled();
    await userEvent.click(bar);
    await userEvent.keyboard(`{/${mod}}`);

    expect(state.goToDefinition).toHaveBeenCalledWith({
      environmentId,
      input: {
        cwd: "/workspace",
        relativePath: "app.ts",
        position: { line: 1, character: wrapped.indexOf("bar") },
        contents,
      },
    });
    await vi.waitFor(() =>
      expect(useRightPanelStore.getState().definitionOriginsByThreadKey).toEqual({
        [scopedThreadKey(threadRef)]: [
          { relativePath: "app.ts", line: 2, character: wrapped.indexOf("bar") },
        ],
      }),
    );
    expect(carets(), "the mod-click left its extra caret behind").toBe(1);

    await userEvent.keyboard("{F12}");
    await vi.waitFor(() =>
      expect(state.goToDefinition).toHaveBeenLastCalledWith({
        environmentId,
        input: expect.objectContaining({ position: { line: 0, character: 6 } }),
      }),
    );
    await vi.waitFor(() =>
      expect(
        useRightPanelStore.getState().definitionOriginsByThreadKey[scopedThreadKey(threadRef)],
      ).toHaveLength(2),
    );

    const goBack = mac ? "{Control>}-{/Control}" : "{Alt>}{ArrowLeft}{/Alt}";
    await userEvent.keyboard(goBack);
    await userEvent.keyboard(goBack);
    await vi.waitFor(() =>
      expect(
        useRightPanelStore.getState().definitionOriginsByThreadKey[scopedThreadKey(threadRef)],
      ).toEqual([]),
    );
    await userEvent.keyboard("Z");
    await vi.waitFor(() => expect(state.optimistic?.contents).toContain(" + Zbar(foo);"));
    expect(carets()).toBe(1);
  });

  it("chooses a Python interpreter without jumping away from the open file", async () => {
    using _settings = setup();
    const contents = "from example import total\n";
    state.file = {
      relativePath: "app.py",
      contents,
      byteLength: contents.length,
      truncated: false,
    };
    const interpreter = "/envs/example/bin/python";
    state.goToDefinition
      .mockResolvedValueOnce(
        AsyncResult.success({
          _tag: "SelectPythonInterpreter",
          interpreters: [],
        }),
      )
      .mockResolvedValueOnce(
        AsyncResult.success({ _tag: "SelectPythonInterpreter", interpreters: [] }),
      )
      .mockResolvedValueOnce(
        AsyncResult.success({
          _tag: "PythonInterpreterSelected",
        }),
      );
    useRightPanelStore.getState().openFile(threadRef, "app.py");

    await using screen = await render(<RightPanelFile />);
    await userEvent.click(screen.getByRole("button", { name: "Select Python interpreter" }));
    const input = page.getByRole("textbox", { name: "Absolute interpreter path on the T3 host" });
    const submit = page.getByRole("button", { name: "Use interpreter" });
    await input.fill("/missing");
    await userEvent.click(submit);
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("Enter the absolute path to an executable Python interpreter.");
    await expect.element(input).toHaveValue("/missing");
    await input.fill(interpreter);
    await userEvent.click(submit);
    expect(state.goToDefinition).toHaveBeenLastCalledWith({
      environmentId,
      input: expect.objectContaining({
        pythonInterpreterPath: interpreter,
        pythonInterpreterOnly: true,
      }),
    });
    expect(
      useRightPanelStore.getState().byThreadKey[scopedThreadKey(threadRef)]?.activeSurfaceId,
    ).toBe("file:app.py");
  });

  it("leaves mod-click to Pierre once a workspace has no language server", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const contents = "const foo = bar;\n";
    state.file = {
      relativePath: "app.ts",
      contents,
      byteLength: contents.length,
      truncated: false,
    };
    state.goToDefinition.mockResolvedValue(AsyncResult.success({ _tag: "Unavailable" }));
    using toasts = vi.spyOn(toastManager, "add");
    const mod = isMacPlatform(navigator.platform) ? "Meta" : "Control";
    useRightPanelStore.getState().openFile(threadRef, "app.ts");

    await using _screen = await render(<RightPanelFile />);
    const token = (text: string) =>
      [
        ...([...document.querySelectorAll(".file-preview-virtualizer *")]
          .find((el) => el.shadowRoot)
          ?.shadowRoot?.querySelectorAll<HTMLElement>('[data-line="1"] [data-char]') ?? []),
      ].find((element) => element.textContent === text);
    await vi.waitFor(() => expect(token("bar")).toBeDefined());
    for (const text of ["bar", "foo"]) {
      await userEvent.keyboard(`{${mod}>}`);
      await userEvent.click(token(text)!);
      await userEvent.keyboard(`{/${mod}}`);
    }

    await vi.waitFor(() => expect(toasts).toHaveBeenCalledOnce());
    expect(state.goToDefinition).toHaveBeenCalledOnce();
  });

  it("tells the user when a lookup fails", async () => {
    using _settings = setup();
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const contents = "const foo = bar;\n";
    state.file = {
      relativePath: "app.ts",
      contents,
      byteLength: contents.length,
      truncated: false,
    };
    state.goToDefinition.mockResolvedValue(
      AsyncResult.failure(Cause.fail(new ProjectGoToDefinitionError({ relativePath: "app.ts" }))),
    );
    useRightPanelStore.getState().openFile(threadRef, "app.ts");

    await using _screen = await render(
      <ToastProvider>
        <RightPanelFile />
      </ToastProvider>,
    );
    const bar = () =>
      [
        ...([...document.querySelectorAll(".file-preview-virtualizer *")]
          .find((el) => el.shadowRoot)
          ?.shadowRoot?.querySelectorAll<HTMLElement>('[data-line="1"] [data-char]') ?? []),
      ].find((element) => element.textContent === "bar");
    await vi.waitFor(() => expect(bar()).toBeDefined());
    await userEvent.click(bar()!);
    await userEvent.keyboard("{F12}");

    await vi.waitFor(() => expect(state.goToDefinition).toHaveBeenCalledOnce());
    await expect.element(page.getByText("Could not go to definition")).toBeVisible();
  });

  it("goes back from a jump into a file shown read-only", async () => {
    using _settings = setup();
    state.canWriteFiles = false;
    const contents = "declare const document: Document;\n";
    state.file = {
      relativePath: "lib.d.ts",
      contents,
      byteLength: contents.length,
      truncated: false,
    };
    const panels = useRightPanelStore.getState();
    panels.openFile(threadRef, "app.ts");
    panels.pushDefinitionOrigin(threadRef, { relativePath: "app.ts", line: 2, character: 4 });
    panels.openFile(threadRef, "lib.d.ts", 1, 14);

    await using _screen = await render(<RightPanelFile />);
    await vi.waitFor(() =>
      expect(document.activeElement?.querySelector(".file-preview-virtualizer")).toBeTruthy(),
    );
    await userEvent.keyboard(
      isMacPlatform(navigator.platform) ? "{Control>}-{/Control}" : "{Alt>}{ArrowLeft}{/Alt}",
    );

    const panel = useRightPanelStore.getState().byThreadKey[scopedThreadKey(threadRef)];
    expect(panel?.activeSurfaceId).toBe("file:app.ts");
    expect(panel?.surfaces.find((surface) => surface.id === "file:app.ts")).toMatchObject({
      revealLine: 2,
      revealCharacter: 4,
    });
  });
});

describe("source file scroll", () => {
  it("returns a file tab to where it was scrolled after another file was shown", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const sourceFile = (relativePath: string, lines: number) => {
      const contents = Array.from({ length: lines }, (_, i) => `const line${i} = ${i};`).join("\n");
      state.file = { relativePath, contents, byteLength: contents.length, truncated: false };
      // The app mounts under StrictMode, whose remount must not wipe the saved offset.
      return (
        <StrictMode>
          <div style={{ height: 400, display: "flex", flexDirection: "column" }}>
            {filePreview(relativePath)}
          </div>
        </StrictMode>
      );
    };
    const scroller = () => document.querySelector<HTMLElement>(".file-preview-virtualizer");

    await using screen = await render(sourceFile("a.ts", 2000));
    await vi.waitFor(() => expect(scroller()?.scrollHeight).toBeGreaterThan(5000));
    scroller()!.scrollTop = 4200;
    await vi.waitFor(() => expect(scroller()?.scrollTop).toBe(4200));

    await screen.rerender(sourceFile("b.ts", 1500));
    await vi.waitFor(() => expect(scroller()?.scrollTop).toBe(0));
    await screen.rerender(sourceFile("a.ts", 2000));

    await vi.waitFor(() => expect(scroller()?.scrollTop).toBe(4200));
  });

  it("centers a linked line in a scrolled read-only file, and again when the viewer is rebuilt", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["text"] });
    // Wrapped lines of differing lengths, so the viewer estimates heights until it measures them.
    const contents = Array.from(
      { length: 140 },
      (_, i) =>
        `Line ${i + 1}. ${"Notes that wrap across the preview. ".repeat(2 + ((i * 7) % 9))}`,
    ).join("\n");
    // A file outside the workspace is read-only, which CodeView renders.
    const hostFile = (reveal: { line: number; requestId: number } | null) => {
      const relativePath = "/outside/notes.txt";
      state.file = { relativePath, contents, byteLength: contents.length, truncated: false };
      return (
        <div style={{ height: 400, width: 500, display: "flex", flexDirection: "column" }}>
          {filePreview(relativePath, null, reveal)}
        </div>
      );
    };
    const scroller = () => document.querySelector<HTMLElement>(".file-preview-virtualizer");
    const row = (line: number) =>
      document.querySelector("diffs-container")?.shadowRoot?.querySelector(`[data-line="${line}"]`);
    const middle = (element: Element | null | undefined) => {
      const rect = element?.getBoundingClientRect();
      return rect ? (rect.top + rect.bottom) / 2 : Number.NaN;
    };
    const lineIsCentered = () =>
      expect(Math.abs(middle(row(82)) - middle(scroller()))).toBeLessThan(2);

    await using screen = await render(hostFile(null));
    await vi.waitFor(() => expect(scroller()?.scrollHeight).toBeGreaterThan(3000));
    scroller()!.scrollTop = 2500;
    // The viewer has moved its window of mounted rows to the new offset.
    await vi.waitFor(() => expect(row(1)).toBeNull());

    await screen.rerender(hostFile({ line: 82, requestId: 1 }));
    await vi.waitFor(lineIsCentered);

    // Starting the worker pool unmounts the viewer and mounts a new one.
    state.diffWorkersReady = false;
    await screen.rerender(hostFile({ line: 82, requestId: 1 }));
    await vi.waitFor(() => expect(scroller()).toBeNull());
    state.diffWorkersReady = true;
    await screen.rerender(hostFile({ line: 82, requestId: 1 }));
    await vi.waitFor(lineIsCentered);
  });

  it.each([
    {
      label: "keeps a downward drag whose anchor stays mounted across a window shift",
      startLine: 65,
      initialScrollLine: 65,
      direction: "down" as const,
      targetFirstMounted: 101,
      expectedIncludedLine: 121,
    },
    {
      label: "keeps a downward drag whose anchor unmounts on a window shift",
      startLine: 5,
      initialScrollLine: null,
      direction: "down" as const,
      targetFirstMounted: 101,
      expectedIncludedLine: 121,
    },
    {
      label: "keeps an upward drag whose anchor unmounts on a window shift",
      startLine: 385,
      initialScrollLine: 385,
      direction: "up" as const,
      targetFirstMounted: 201,
      expectedIncludedLine: 290,
    },
  ])(
    "$label",
    async ({
      startLine,
      initialScrollLine,
      direction,
      targetFirstMounted,
      expectedIncludedLine,
    }) => {
      using _settings = setup();
      localStorage.setItem("t3code.renderMarkdown", "false");
      const style = document.createElement("style");
      style.textContent = appCss;
      document.head.append(style);
      using _style = { [Symbol.dispose]: () => style.remove() };
      await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["markdown"] });

      const lines = Array.from({ length: 400 }, (_, index) => `line ${index + 1} markdown content`);
      const contents = `${lines.join("\n")}\n`;
      state.file = {
        relativePath: "notes.md",
        contents,
        byteLength: contents.length,
        truncated: false,
      };

      await using screen = await render(
        <div style={{ width: 560, height: 400, display: "flex", flexDirection: "column" }}>
          {filePreview("notes.md")}
        </div>,
      );

      const shadowRoot = () => screen.container.querySelector("diffs-container")?.shadowRoot;
      const rows = () => shadowRoot()?.querySelectorAll<HTMLElement>("[data-line]") ?? [];
      await vi.waitFor(() =>
        expect(
          shadowRoot()?.querySelector('[data-content][contenteditable="true"]'),
        ).not.toBeNull(),
      );

      const scroller = screen.container.querySelector<HTMLElement>(".file-preview-virtualizer")!;
      if (initialScrollLine !== null) {
        if (direction === "up") {
          await vi.waitFor(() => expect(scroller.scrollHeight).toBeGreaterThan(5000));
          scroller.scrollTop = scroller.scrollHeight;
          await vi.waitFor(() =>
            expect(
              [...rows()].some((row) => row.getAttribute("data-line") === String(startLine)),
            ).toBe(true),
          );
        }
        const target = [...rows()].find(
          (row) => row.getAttribute("data-line") === String(initialScrollLine),
        );
        expect(target).toBeDefined();
        target!.scrollIntoView({ block: direction === "up" ? "end" : "start" });
        await vi.waitFor(() => expect(scroller.scrollTop).toBeGreaterThan(0));
      }

      const startRow = [...rows()].find(
        (row) => row.getAttribute("data-line") === String(startLine),
      );
      expect(startRow).toBeDefined();
      const startRect = startRow!.getBoundingClientRect();
      const scrollerRect = scroller.getBoundingClientRect();
      const nearEdgeY = direction === "down" ? scrollerRect.bottom - 5 : scrollerRect.top + 5;
      const outsideEdgeY = direction === "down" ? scrollerRect.bottom + 60 : scrollerRect.top - 60;
      const frame = window.frameElement?.getBoundingClientRect();
      const mouse = (type: "mousePressed" | "mouseMoved" | "mouseReleased", x: number, y: number) =>
        cdp().send("Input.dispatchMouseEvent", {
          type,
          x: x + (frame?.left ?? 0),
          y: y + (frame?.top ?? 0),
          button: "left",
          buttons: type === "mouseReleased" ? 0 : 1,
          clickCount: 1,
        });

      const startX = direction === "up" ? startRect.left + 140 : startRect.left + 2;
      // The editor records the drag anchor on the press's selectionchange; drag only after it.
      const anchored = new Promise((resolve) =>
        document.addEventListener("selectionchange", resolve, { once: true }),
      );
      await mouse("mousePressed", startX, startRect.top + 5);
      await anchored;
      await mouse("mouseMoved", startRect.left + 80, nearEdgeY);
      await mouse("mouseMoved", startRect.left + 80, outsideEdgeY);
      await vi.waitFor(() => {
        const firstMounted = Number(rows()[0]?.getAttribute("data-line"));
        if (direction === "down") {
          expect(firstMounted).toBeGreaterThanOrEqual(targetFirstMounted);
        } else {
          expect(firstMounted).toBeLessThanOrEqual(targetFirstMounted);
        }
      });
      await mouse("mouseReleased", startRect.left + 80, outsideEdgeY);

      const overlayRanges = shadowRoot()!.querySelectorAll("[data-selection-range]");
      expect(overlayRanges.length).toBeGreaterThan(0);

      const clipboardData = new DataTransfer();
      const contentEl = shadowRoot()!.querySelector("[data-content]")!;
      const handled = !contentEl.dispatchEvent(
        new ClipboardEvent("copy", {
          clipboardData,
          bubbles: true,
          cancelable: true,
          composed: true,
        }),
      );
      expect(handled).toBe(true);
      const copied = clipboardData.getData("text/plain");
      expect(copied).toContain(`line ${startLine} `);
      expect(copied).toContain(`line ${expectedIncludedLine} markdown content`);
    },
  );

  it("scrolls a find match below many wrapped lines into view", async () => {
    using _settings = setup();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    using _style = { [Symbol.dispose]: () => style.remove() };
    await preloadHighlighter({ themes: Object.values(DEFAULT_THEMES), langs: ["typescript"] });
    const wrapped = "wrap ".repeat(60);
    const lines = Array.from({ length: 800 }, (_, i) => `const line${i} = "${wrapped}";`);
    lines.push(
      "const needle = 1;",
      ...Array.from({ length: 40 }, (_, i) => `const tail${i} = ${i};`),
    );
    const contents = lines.join("\n");
    state.file = {
      relativePath: "wrapped.ts",
      contents,
      byteLength: contents.length,
      truncated: false,
    };
    const scroller = () => document.querySelector<HTMLElement>(".file-preview-virtualizer");

    await using _screen = await render(
      <div style={{ width: 500, height: 400, display: "flex", flexDirection: "column" }}>
        {filePreview("wrapped.ts")}
      </div>,
    );
    await vi.waitFor(() => expect(scroller()?.scrollHeight).toBeGreaterThan(20_000));
    const shadowRows = () =>
      [...document.querySelectorAll("*")].flatMap((host) =>
        host.shadowRoot ? [...host.shadowRoot.querySelectorAll<HTMLElement>("[data-line]")] : [],
      );
    await userEvent.click(shadowRows().find((row) => row.getAttribute("data-line") === "1")!);
    await vi.waitFor(() => expect(deepActiveElement()?.matches("[data-content]")).toBe(true));
    await userEvent.keyboard(
      isMacPlatform(navigator.platform) ? "{Meta>}f{/Meta}" : "{Control>}f{/Control}",
    );
    await vi.waitFor(() => expect(deepActiveElement()).toBeInstanceOf(HTMLInputElement));
    await userEvent.keyboard("needle{Enter}");

    const visibleLines = () => {
      const viewport = scroller()!.getBoundingClientRect();
      return shadowRows()
        .filter((row) => {
          const box = row.getBoundingClientRect();
          return box.height > 0 && box.top >= viewport.top && box.bottom <= viewport.bottom;
        })
        .map((row) => Number(row.getAttribute("data-line")));
    };
    await vi.waitFor(() => expect(visibleLines()).toContain(801));
  });
});

describe("rendered Markdown task saves", () => {
  it("renders the whole file of a truncated read, read-only", async () => {
    using _settings = setup();
    state.assetUrl = {
      _tag: "Success",
      url: "/assets/tasks.md",
      expiresAt: Number.MAX_SAFE_INTEGER,
    };
    const realFetch = globalThis.fetch;
    using _fetch = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation((input, init) =>
        new URL(String(input), location.href).pathname === "/assets/tasks.md"
          ? Promise.resolve(
              new Response("- [ ] Keep the rest of this file\n\nPast the first megabyte\n"),
            )
          : realFetch(input, init),
      );
    await using screen = await render(markdownPreview(true));
    await expect.element(screen.getByText("Past the first megabyte")).toBeVisible();
    const checkbox = screen.container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(checkbox.disabled).toBe(true);
    await act(async () => checkbox.click());
    expect(state.optimistic).toBeNull();
    expect(state.writeFile).not.toHaveBeenCalled();
  });

  it("still toggles and saves tasks from a complete read", async () => {
    using _settings = setup();
    await using screen = await render(markdownPreview(false));
    // The virtualized list mounts its pieces after measuring the viewport.
    await expect.element(screen.getByRole("checkbox")).toBeInTheDocument();
    using _timers = fakeTimers();
    const checkbox = screen.container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(checkbox).not.toBeNull();
    expect(checkbox.disabled).toBe(false);
    await act(async () => checkbox.click());
    await vi.advanceTimersByTimeAsync(500);
    expect(state.writeFile).toHaveBeenCalledExactlyOnceWith({
      environmentId,
      input: {
        cwd: "/workspace",
        relativePath: "tasks.md",
        contents: "- [x] Keep the rest of this file\n",
      },
    });
  });
});

describe("workspace document previews", () => {
  it("keeps an unchanged document loaded when another workspace change lands", async () => {
    using _settings = setup();
    await using screen = await render(documentPreview("mutation-1", "revision-1"));
    const preview = screen.getByTestId("office-preview");
    await expect.element(preview).toHaveTextContent("/assets/report.docx?mint=1");
    const loaded = preview.element();

    await screen.rerender(documentPreview("mutation-2", "revision-1"));

    expect(state.mintUrl, "an unchanged document re-minted its URL").toHaveBeenCalledOnce();
    expect(screen.container.contains(loaded), "an unchanged document was remounted").toBe(true);
  });

  it("keeps an unchanged document mounted while its revision check reloads", async () => {
    using _settings = setup();
    await using screen = await render(documentPreview("mutation-1", "revision-1"));
    const preview = screen.getByTestId("office-preview");
    await expect.element(preview).toHaveTextContent("/assets/report.docx?mint=1");
    const loaded = preview.element();

    state.assetUrl = { _tag: "Loading" };
    await screen.rerender(filePreview("report.docx", "mutation-1"));
    await screen.rerender(documentPreview("mutation-1", "revision-1"));

    expect(
      state.mintUrl,
      "a reloading revision check re-minted the document URL",
    ).toHaveBeenCalledOnce();
    expect(
      screen.container.contains(loaded),
      "a reloading revision check remounted the document",
    ).toBe(true);
  });

  it("reloads the document when its URL can no longer be minted", async () => {
    using _settings = setup();
    await using screen = await render(documentPreview("mutation-1", "revision-1"));
    const preview = screen.getByTestId("office-preview");
    await expect.element(preview).toHaveTextContent("/assets/report.docx?mint=1");

    state.assetUrl = { _tag: "Failure" };
    await screen.rerender(filePreview("report.docx", "mutation-2"));

    await expect.element(preview).toHaveTextContent("/assets/report.docx?mint=2");
  });

  it("loads the new bytes when the document itself changes", async () => {
    using _settings = setup();
    await using screen = await render(documentPreview("mutation-1", "revision-1"));
    const preview = screen.getByTestId("office-preview");
    await expect.element(preview).toHaveTextContent("/assets/report.docx?mint=1");

    await screen.rerender(documentPreview("mutation-2", "revision-2"));

    await expect.element(preview).toHaveTextContent("/assets/report.docx?mint=2");
  });
});

describe("open file in preview browser", () => {
  it("mints a fresh asset URL on every click so the browser cannot reuse cached bytes", async () => {
    using _settings = setup();
    state.file = {
      relativePath: "page.html",
      contents: "<h1>page</h1>",
      byteLength: 13,
      truncated: false,
    };
    await using screen = await render(filePreview("page.html"));
    const button = screen.getByRole("button", { name: "Open file in preview browser" });

    await userEvent.click(button);
    await vi.waitFor(() => expect(state.openedBrowserUrls).toHaveLength(1));
    await userEvent.click(button);
    await vi.waitFor(() => expect(state.openedBrowserUrls).toHaveLength(2));

    expect(state.openedBrowserUrls[1], "the second click reused the first signed URL").not.toBe(
      state.openedBrowserUrls[0],
    );
  });
});

describe("rendered Markdown select all", () => {
  it("selects only the rendered file, including after a task toggle", async () => {
    using _settings = setup();
    await using screen = await render(
      <>
        <p>Transcript text from the chat thread.</p>
        {markdownPreview(false, "- [ ] Task item\n\nRendered file body.\n")}
      </>,
    );
    const expectFileOnlySelection = async () => {
      await userEvent.keyboard(
        isMacPlatform(navigator.platform) ? "{Meta>}a{/Meta}" : "{Control>}a{/Control}",
      );
      const selection = window.getSelection()?.toString() ?? "";
      expect(selection).toContain("Rendered file body.");
      expect(selection).not.toContain("Transcript text from the chat thread.");
    };

    await userEvent.click(screen.getByText("Rendered file body."));
    await expectFileOnlySelection();
    // A toggled checkbox keeps focus on an input inside the preview.
    await userEvent.click(screen.getByRole("checkbox"));
    await expectFileOnlySelection();
  });
});

describe("rendered Markdown relative images", () => {
  it.each([
    ["2026-11-23T14:05/README.md", "/workspace/2026-11-23T14:05/diagram.png"],
    ["/README.md", "/diagram.png"],
  ])("resolves relative images in %s against its folder", async (relativePath, expectedPath) => {
    using _settings = setup();
    await using _screen = await render(
      markdownPreview(false, "![diagram](diagram.png)\n", relativePath),
    );
    await vi.waitFor(() => expect(state.assetResources).not.toHaveLength(0));
    expect(state.assetResources).toContainEqual(
      expect.objectContaining({ _tag: "media-file", path: expectedPath }),
    );
  });
});

describe("rendered Markdown scroll position", () => {
  const sections = Array.from(
    { length: 200 },
    (_, index) => `## Section ${index}\n\nParagraph ${index}.\n`,
  ).join("\n");
  const scroller = () =>
    document.querySelector<HTMLElement>(".scrollbar-gutter-both") ?? expect.unreachable();
  /** The first heading in view and its offset from the top of the viewport. */
  const readingPosition = () => {
    const top = scroller().getBoundingClientRect().top;
    for (const heading of scroller().querySelectorAll("h2")) {
      const offset = Math.round(heading.getBoundingClientRect().top - top);
      if (offset > -100) return { heading: heading.textContent, offset };
    }
    return null;
  };
  const scrollDown = async () => {
    scroller().scrollTop = 3000;
    scroller().dispatchEvent(new Event("scroll"));
    await vi.waitFor(() => expect(readingPosition()?.heading).not.toBe("Section 0"));
    return readingPosition();
  };
  const expectReadingPosition = (saved: ReturnType<typeof readingPosition>) =>
    vi.waitFor(() => {
      const position = readingPosition();
      expect(position?.heading).toBe(saved?.heading);
      expect(Math.abs((position?.offset ?? 0) - (saved?.offset ?? 0))).toBeLessThanOrEqual(2);
    });
  const withAppCss = () => {
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    return { [Symbol.dispose]: () => style.remove() };
  };
  const sized = (children: ReactNode) => (
    <div style={{ width: 500, height: 400, display: "flex", flexDirection: "column" }}>
      {children}
    </div>
  );

  it("restores each file's reading position after the preview remounts", async () => {
    using _settings = setup();
    using _style = withAppCss();
    const preview = (relativePath: string) => sized(markdownPreview(false, sections, relativePath));

    let saved: ReturnType<typeof readingPosition>;
    {
      await using screen = await render(preview("long.md"));
      await expect.element(screen.getByText("Section 0", { exact: true })).toBeInTheDocument();
      saved = await scrollDown();
    }
    {
      await using screen = await render(preview("other.md"));
      await expect.element(screen.getByText("Section 0", { exact: true })).toBeInTheDocument();
      expect(scroller().scrollTop, "another file opens at the top").toBe(0);
    }
    await using _screen = await render(preview("long.md"));
    await expectReadingPosition(saved);
  });

  it("waits for the saved chunk when a reopened file is still streaming in", async () => {
    using _settings = setup();
    using _style = withAppCss();
    const { chunks, definitions } = splitMarkdown(sections, 200);
    const preview = (loaded: number, loading: boolean) =>
      sized(
        <ChunkedMarkdown
          chunks={chunks.slice(0, loaded)}
          definitions={definitions}
          loading={loading}
          cwd="/workspace"
          relativePath="streaming.md"
          threadRef={threadRef}
          workspaceMutationId={null}
        />,
      );

    let saved: ReturnType<typeof readingPosition>;
    {
      await using screen = await render(preview(chunks.length, false));
      await expect.element(screen.getByText("Section 0", { exact: true })).toBeInTheDocument();
      saved = await scrollDown();
    }
    await using screen = await render(preview(3, true));
    expect(document.querySelector(".scrollbar-gutter-both"), "no list before the chunk").toBeNull();
    await screen.rerender(preview(chunks.length, false));
    await expectReadingPosition(saved);
  });

  it("keeps each thread's position when the same file stays open across threads", async () => {
    using _settings = setup();
    using _style = withAppCss();
    const { chunks, definitions } = splitMarkdown(sections, 200);
    const preview = (threadId: string) =>
      sized(
        <ChunkedMarkdown
          chunks={chunks}
          definitions={definitions}
          cwd="/workspace"
          relativePath="shared.md"
          threadRef={{ environmentId, threadId: ThreadId.make(threadId) }}
          workspaceMutationId={null}
        />,
      );

    await using screen = await render(preview("first"));
    await expect.element(screen.getByText("Section 0", { exact: true })).toBeInTheDocument();
    const saved = await scrollDown();
    await screen.rerender(preview("second"));
    await vi.waitFor(() => expect(readingPosition()?.heading).toBe("Section 0"));
    await screen.rerender(preview("first"));
    await expectReadingPosition(saved);
  });
});
