import {
  EnvironmentId,
  MessageId,
  ThreadId,
  type KeybindingCommand,
  type ResolvedKeybindingsConfig,
} from "@t3tools/contracts";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { compileResolvedKeybindingsConfig } from "@t3tools/shared/keybindings";
import { isPreviewFocused } from "~/lib/previewFocus";
import { surfaceShortcutKey } from "~/lib/surfaceShortcutKey";
import { render } from "../../../test/render";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import type { AssistantCitationRequest, AssistantCitationTarget } from "./AssistantCitationSource";
import type { ChatComposerHandle } from "./ChatComposer";
import type { CitationPhase } from "./citationProcedure";
import { useAssistantCitationTarget } from "./useAssistantCitationTarget";
import { useChatShortcuts } from "./useChatShortcuts";

const shortcutContext = {
  terminalFocus: false,
  terminalOpen: false,
  previewFocus: false,
  previewOpen: false,
  isWeb: true,
  isDesktop: false,
  modelPickerOpen: false,
};

const focusOnMount = (element: HTMLElement | null) => element?.focus();

const ctrl = (key: string, command: KeybindingCommand, shiftKey = false) => ({
  command,
  shortcut: { key, metaKey: false, ctrlKey: true, shiftKey, altKey: false, modKey: false },
});

// Stands in for the right panel's launcher, which needs the whole app around it. Like the
// real one it takes focus, advertises its letters in `data-surface-launcher-keys`, and
// claims one from its own window capture listener unless the key was already handled.
function Launcher(props: { keys: string; received: string[] }) {
  useEffect(() => {
    const claim = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const key = surfaceShortcutKey(event);
      if (key === null || !props.keys.toLowerCase().includes(key)) return;
      event.preventDefault();
      props.received.push(event.key);
    };
    window.addEventListener("keydown", claim, true);
    return () => window.removeEventListener("keydown", claim, true);
  }, [props.keys, props.received]);
  return (
    <div
      ref={focusOnMount}
      tabIndex={0}
      aria-label="Open a surface"
      data-surface-launcher-keys={props.keys}
    />
  );
}

// The chat's shortcut listener registers when the chat mounts, so a launcher that opens
// later registers after it. Tests mount the chat first and add the launcher by rerendering.
function Chat(props: {
  composerKeys: string[];
  launcher?: { keys: string; received: string[] };
  finds?: string[];
  toggles?: string[];
  stops?: string[];
  findCloses?: string[];
  scriptKeybindings?: ResolvedKeybindingsConfig;
  scriptsRan?: string[];
  queued?: string[];
  contextReads?: string[];
}) {
  useChatShortcuts({
    enabled: true,
    keybindings: [
      ctrl("f", "chat.find"),
      ctrl("m", "modelPicker.toggle", true),
      ctrl("x", "thread.stop", true),
      ctrl("u", "usage.cost"),
      ...compileResolvedKeybindingsConfig([
        { key: "ctrl+shift+enter", command: "thread.steerQueuedMessage" },
        { key: "alt+arrowup", command: "thread.editQueuedMessage" },
      ]),
    ],
    scriptKeybindings: props.scriptKeybindings ?? [],
    getShortcutContext: () => {
      props.contextReads?.push("read");
      return shortcutContext;
    },
    threadFindActive: props.findCloses !== undefined,
    // The stand-in composer implements only the methods these shortcut tests invoke.
    composerRef: {
      current: {
        insertTextAtEnd: (key: string) => {
          props.composerKeys.push(key);
          return true;
        },
        isModelPickerOpen: () => false,
        toggleModelPicker: () => void props.toggles?.push("main"),
      } as Partial<ChatComposerHandle> as ChatComposerHandle,
    },
    branchToolbarRef: { current: null },
    closeThreadFind: () => void props.findCloses?.push("main"),
    commands: {
      "chat.find": () => void props.finds?.push("main"),
      "thread.stop": () => void props.stops?.push("main"),
      "thread.steerQueuedMessage": () => void props.queued?.push("main steer"),
      "thread.editQueuedMessage": () => void props.queued?.push("main edit"),
    },
    fallback: (command) =>
      props.scriptsRan ? () => void props.scriptsRan?.push(command) : undefined,
  });
  return props.launcher ? <Launcher {...props.launcher} /> : null;
}

// router: false because the chat shortcuts and the launcher stand-in never navigate.
const options = { router: false } as const;

it("leaves the launcher's letters to the launcher, in either case", async () => {
  const composerKeys: string[] = [];
  const received: string[] = [];
  await using screen = await render(<Chat composerKeys={composerKeys} />, options);
  await screen.rerender(<Chat composerKeys={composerKeys} launcher={{ keys: "BT", received }} />);

  await userEvent.keyboard("tT");

  expect(received).toEqual(["t", "T"]);
  expect(composerKeys).toEqual([]);
});

it("still types other letters into the composer while the launcher is open", async () => {
  const composerKeys: string[] = [];
  const received: string[] = [];
  await using screen = await render(<Chat composerKeys={composerKeys} />, options);
  await screen.rerender(<Chat composerKeys={composerKeys} launcher={{ keys: "BT", received }} />);

  await userEvent.keyboard("a");

  expect(composerKeys).toEqual(["a"]);
  expect(received).toEqual([]);
});

it("reads no context for a key bound only to commands it does not run", async () => {
  const contextReads: string[] = [];
  // Like the environment's real config, which is never empty and may bind project scripts.
  const scriptKeybindings = compileResolvedKeybindingsConfig([
    { key: "ctrl+u", command: "usage.cost" },
    { key: "ctrl+r", command: "script.dev.run" },
  ]);
  await using _screen = await render(
    <Chat composerKeys={[]} contextReads={contextReads} scriptKeybindings={scriptKeybindings} />,
    options,
  );

  await userEvent.keyboard("{Control>}u{/Control}");

  expect(contextReads).toEqual([]);
});

const sideChatKeybindings: ResolvedKeybindingsConfig = [
  ctrl("m", "modelPicker.toggle", true),
  ctrl("x", "thread.stop", true),
  // The default find and queue rules, with ctrl for mod so they match on every platform.
  ...compileResolvedKeybindingsConfig([
    { key: "ctrl+f", command: "chat.find", when: "!terminalFocus && !previewFocus" },
    { key: "ctrl+shift+enter", command: "thread.steerQueuedMessage", when: "!terminalFocus" },
    { key: "alt+arrowup", command: "thread.editQueuedMessage", when: "composerFocus" },
  ]),
];

// A side chat in the main chat's right panel: only its pane's find and queue, and its composer's
// own chords. Passing `findCloses` opens its find.
function SideChat(props: {
  toggles: string[];
  stops: string[];
  finds?: string[];
  findCloses?: string[];
  queued?: string[];
}) {
  const [composerElement, setComposerElement] = useState<HTMLDivElement | null>(null);
  useChatShortcuts({
    enabled: false,
    embedded: true,
    composerElement,
    keybindings: sideChatKeybindings,
    scriptKeybindings: [],
    getShortcutContext: () => ({
      ...shortcutContext,
      previewFocus: isPreviewFocused(),
      composerFocus: document.activeElement?.getAttribute("aria-label") === "Side chat composer",
    }),
    threadFindActive: props.findCloses !== undefined,
    composerRef: {
      current: {
        isModelPickerOpen: () => false,
        toggleModelPicker: () => props.toggles.push("model"),
      } as Partial<ChatComposerHandle> as ChatComposerHandle,
    },
    branchToolbarRef: { current: null },
    closeThreadFind: () => void props.findCloses?.push("side"),
    commands: {
      "thread.stop": () => void props.stops.push("stop"),
      "chat.find": () => void props.finds?.push("side"),
      "thread.steerQueuedMessage": () => void props.queued?.push("side steer"),
      "thread.editQueuedMessage": () => void props.queued?.push("side edit"),
    },
    fallback: () => undefined,
  });
  return (
    <>
      <div data-preview-panel-mode="inline">
        <div data-side-chat-pane>
          <input aria-label="Side chat find" />
          <div tabIndex={0} aria-label="Side chat timeline">
            Conversation
          </div>
          <Menu>
            <MenuTrigger>Side chat actions</MenuTrigger>
            <MenuPopup>
              <MenuItem>Copy</MenuItem>
            </MenuPopup>
          </Menu>
          <div ref={setComposerElement}>
            <textarea aria-label="Side chat composer" />
          </div>
        </div>
      </div>
      <textarea aria-label="Main composer" />
    </>
  );
}

it("runs a side chat's composer chords only from its composer, and never thread.stop", async () => {
  const toggles: string[] = [];
  const stops: string[] = [];
  await using screen = await render(<SideChat toggles={toggles} stops={stops} />, options);

  await userEvent.click(screen.getByLabelText("Side chat composer"));
  await userEvent.keyboard("{Control>}{Shift>}MX{/Shift}{/Control}");
  await userEvent.click(screen.getByLabelText("Main composer"));
  await userEvent.keyboard("{Control>}{Shift>}M{/Shift}{/Control}");

  expect(toggles).toEqual(["model"]);
  expect(stops).toEqual([]);
});

it("stops its own thread from a thread pop-out window", async () => {
  const stops: string[] = [];
  function PopOut() {
    const [frame, setFrame] = useState<HTMLIFrameElement | null>(null);
    const body = frame?.contentDocument?.body;
    return (
      <>
        <iframe title="Pop-out" sandbox="allow-same-origin" ref={setFrame} />
        {body && createPortal(<SideChat toggles={[]} stops={stops} />, body)}
      </>
    );
  }
  await using screen = await render(<PopOut />, options);

  const frame = screen.getByTitle("Pop-out").element() as HTMLIFrameElement;
  frame.contentDocument?.querySelector<HTMLElement>("[aria-label='Side chat composer']")?.focus();
  await userEvent.keyboard("{Control>}{Shift>}X{/Shift}{/Control}");

  expect(stops).toEqual(["stop"]);
});

it("steers and edits the side chat's own queue from its pane, not the main chat's", async () => {
  const queued: string[] = [];
  await using screen = await render(
    <>
      <Chat composerKeys={[]} queued={queued} />
      <SideChat toggles={[]} stops={[]} queued={queued} />
    </>,
    options,
  );

  await userEvent.click(screen.getByLabelText("Side chat composer"));
  await userEvent.keyboard("{Control>}{Shift>}{Enter}{/Shift}{/Control}");
  await userEvent.keyboard("{Alt>}{ArrowUp}{/Alt}");
  await userEvent.click(screen.getByLabelText("Side chat timeline"));
  await userEvent.keyboard("{Control>}{Shift>}{Enter}{/Shift}{/Control}");

  expect(queued).toEqual(["side steer", "side edit", "side steer"]);
});

const ctrlAlt = (key: string, command: KeybindingCommand) => ({
  command,
  shortcut: { key, metaKey: false, ctrlKey: true, shiftKey: false, altKey: true, modKey: false },
});

// The main chat's window listener while focus sits in a side chat pane in its right panel.
function ChatWithSideChatPane(props: { ran: string[] }) {
  useChatShortcuts({
    enabled: true,
    keybindings: [
      ctrlAlt("b", "rightPanel.toggle"),
      ctrlAlt("k", "rightPanel.close"),
      ctrlAlt("e", "rightPanel.toggleMaximized"),
      ctrl("j", "terminal.toggle"),
      ctrl("x", "thread.stop", true),
    ],
    scriptKeybindings: [],
    getShortcutContext: () => shortcutContext,
    threadFindActive: false,
    composerRef: {
      current: {
        insertTextAtEnd: (key: string) => {
          props.ran.push(`typed ${key}`);
          return true;
        },
      } as Partial<ChatComposerHandle> as ChatComposerHandle,
    },
    branchToolbarRef: { current: null },
    closeThreadFind: () => {},
    commands: {
      "rightPanel.toggle": () => void props.ran.push("toggle"),
      "rightPanel.close": () => void props.ran.push("close"),
      "rightPanel.toggleMaximized": () => void props.ran.push("maximize"),
      "terminal.toggle": () => void props.ran.push("terminal"),
      "thread.stop": () => void props.ran.push("stop"),
    },
    fallback: () => undefined,
  });
  return (
    <div data-side-chat-pane>
      <div role="region" aria-label="Conversation" tabIndex={0}>
        A side chat message
      </div>
      <textarea aria-label="Message Side chat" />
    </div>
  );
}

it("runs right panel commands from inside a side chat pane, but not thread commands", async () => {
  const ran: string[] = [];
  await using screen = await render(<ChatWithSideChatPane ran={ran} />, options);

  await userEvent.click(screen.getByLabelText("Message Side chat"));
  await userEvent.keyboard("{Control>}{Alt>}BK{/Alt}{/Control}");
  await userEvent.keyboard("{Control>}{Shift>}X{/Shift}{/Control}");
  await userEvent.click(screen.getByRole("region", { name: "Conversation" }));
  await userEvent.keyboard("{Control>}{Alt>}B{/Alt}{/Control}");
  await userEvent.keyboard("q");

  expect(ran).toEqual(["toggle", "close", "toggle"]);
});

const escapeStopKeybindings: ResolvedKeybindingsConfig = compileResolvedKeybindingsConfig([
  {
    key: "escape",
    command: "thread.stop",
    when: "!terminalFocus && !previewFocus && (!editableFocus || (composerFocus && composerEmpty))",
  },
]);

function EscapeStopHost(props: {
  stops: string[];
  dismissals: string[];
  claimInBubble?: boolean;
  claimInLateCapture?: boolean;
  stashOpen?: boolean;
  findCloses?: string[];
  composerEmpty?: boolean;
}) {
  useChatShortcuts({
    enabled: true,
    keybindings: escapeStopKeybindings,
    scriptKeybindings: [],
    getShortcutContext: (target) => ({
      ...shortcutContext,
      composerFocus:
        target instanceof Element && target.getAttribute("aria-label") === "Empty composer",
      composerEmpty: props.composerEmpty ?? true,
    }),
    threadFindActive: props.findCloses !== undefined,
    composerRef: { current: null },
    branchToolbarRef: { current: null },
    closeThreadFind: () => void props.findCloses?.push("closed"),
    commands: {
      "thread.stop": () => void props.stops.push("stop"),
    },
    fallback: () => undefined,
  });

  useEffect(() => {
    if (!props.claimInLateCapture) return;
    const onCapture = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      props.dismissals.push("late-capture");
    };
    window.addEventListener("keydown", onCapture, true);
    return () => window.removeEventListener("keydown", onCapture, true);
  }, [props.claimInLateCapture, props.dismissals]);

  return (
    <div
      onKeyDown={(event) => {
        if (!props.claimInBubble || event.key !== "Escape") return;
        event.preventDefault();
        props.dismissals.push("bubble");
      }}
    >
      <button type="button">Action</button>
      <textarea aria-label="Empty composer" />
      {props.stashOpen ? <div data-composer-stash-drawer="true" /> : null}
    </div>
  );
}

it("runs bare Escape stop only after inner Escape dismissals decline it", async () => {
  const stops: string[] = [];
  const dismissals: string[] = [];
  const findCloses: string[] = [];
  await using screen = await render(
    <EscapeStopHost stops={stops} dismissals={dismissals} claimInBubble />,
    options,
  );

  await userEvent.click(screen.getByRole("button", { name: "Action" }));
  await userEvent.keyboard("{Escape}");
  expect(dismissals).toEqual(["bubble"]);
  expect(stops).toEqual([]);

  await screen.rerender(
    <EscapeStopHost stops={stops} dismissals={dismissals} claimInLateCapture />,
  );
  await userEvent.keyboard("{Escape}");
  expect(dismissals).toEqual(["bubble", "late-capture"]);
  expect(stops).toEqual([]);

  await screen.rerender(<EscapeStopHost stops={stops} dismissals={dismissals} stashOpen />);
  await userEvent.keyboard("{Escape}");
  expect(stops).toEqual([]);

  await screen.rerender(
    <EscapeStopHost stops={stops} dismissals={dismissals} findCloses={findCloses} />,
  );
  await userEvent.keyboard("{Escape}");
  expect(findCloses).toEqual(["closed"]);
  expect(stops).toEqual([]);

  await screen.rerender(<EscapeStopHost stops={stops} dismissals={dismissals} />);
  await userEvent.keyboard("{Escape}");
  expect(stops).toEqual(["stop"]);

  await userEvent.click(screen.getByLabelText("Empty composer"));
  await userEvent.keyboard("{Escape}");
  expect(stops).toEqual(["stop", "stop"]);
});

function DisabledFindShortcuts() {
  useChatShortcuts({
    enabled: false,
    keybindings: escapeStopKeybindings,
    scriptKeybindings: [],
    getShortcutContext: () => shortcutContext,
    threadFindActive: true,
    composerRef: { current: null },
    branchToolbarRef: { current: null },
    closeThreadFind: () => {},
    commands: {},
    fallback: () => undefined,
  });
  return null;
}

it("ignores threadFindActive on a disabled shortcut host when checking bare Escape stop", async () => {
  const stops: string[] = [];
  const dismissals: string[] = [];
  await using screen = await render(
    <>
      <DisabledFindShortcuts />
      <EscapeStopHost stops={stops} dismissals={dismissals} />
    </>,
    options,
  );

  await userEvent.click(screen.getByRole("button", { name: "Action" }));
  await userEvent.keyboard("{Escape}");
  expect(stops).toEqual(["stop"]);
});

function makeCitationRequest(key: string): AssistantCitationRequest {
  return {
    key,
    citation: {
      version: 1,
      environmentId: EnvironmentId.make("env-1"),
      threadId: ThreadId.make("thread-1"),
      messageId: MessageId.make("msg-1"),
      text: "quoted answer",
      start: 0,
      end: 13,
      prefix: "",
      suffix: "",
    },
  };
}

function completeCitation(target: AssistantCitationTarget | null) {
  if (!target) return;
  target.activationRef.current.scrolled = true;
  target.onComplete();
}

function finishCitationHighlight(target: AssistantCitationTarget | null) {
  if (target) target.activationRef.current.dismissed = true;
}

function CitationEscapeHost(props: {
  stops: string[];
  request: AssistantCitationRequest | null;
  phase: CitationPhase | null;
}) {
  const { target, positioning, onListLoad } = useAssistantCitationTarget({
    request: props.request,
    phase: props.phase,
    viewport: null,
    onManualNavigation: () => {},
  });
  return (
    <div
      role="region"
      aria-label="Citation host"
      data-citation-active={target !== null ? "true" : "false"}
      data-citation-positioning={positioning ? "true" : "false"}
    >
      <button type="button" onClick={onListLoad}>
        Load list
      </button>
      <button type="button" onClick={() => completeCitation(target)}>
        Complete citation
      </button>
      <button type="button" onClick={() => finishCitationHighlight(target)}>
        Finish highlight
      </button>
      <EscapeStopHost stops={props.stops} dismissals={[]} />
    </div>
  );
}

it("consumes bare Escape when dismissing a live citation before stopping the run", async () => {
  const stops: string[] = [];
  await using screen = await render(
    <CitationEscapeHost stops={stops} request={null} phase={null} />,
    options,
  );
  const host = screen.getByRole("region", { name: "Citation host" });

  await userEvent.click(screen.getByRole("button", { name: "Load list" }));
  await userEvent.click(screen.getByRole("button", { name: "Complete citation" }));

  await screen.rerender(
    <CitationEscapeHost
      stops={stops}
      request={makeCitationRequest("k1")}
      phase={{ _tag: "ready", rowId: "row-1" }}
    />,
  );
  await userEvent.keyboard("{Enter}");
  await expect.element(host).toHaveAttribute("data-citation-active", "true");
  await expect.element(host).toHaveAttribute("data-citation-positioning", "false");

  await userEvent.keyboard("{Escape}");
  await expect.element(host).toHaveAttribute("data-citation-active", "false");
  expect(stops).toEqual([]);

  await userEvent.keyboard("{Escape}");
  expect(stops).toEqual(["stop"]);

  const failedRequest = makeCitationRequest("k2");
  await screen.rerender(
    <CitationEscapeHost stops={stops} request={failedRequest} phase={{ _tag: "loading" }} />,
  );
  await expect.element(host).toHaveAttribute("data-citation-positioning", "true");
  await screen.rerender(
    <CitationEscapeHost stops={stops} request={failedRequest} phase={{ _tag: "failed" }} />,
  );
  await expect.element(host).toHaveAttribute("data-citation-positioning", "false");

  await userEvent.keyboard("{Escape}");
  expect(stops).toEqual(["stop", "stop"]);

  await screen.rerender(
    <CitationEscapeHost
      stops={stops}
      request={makeCitationRequest("k3")}
      phase={{ _tag: "ready", rowId: "row-1" }}
    />,
  );
  await userEvent.keyboard("{Enter}");
  await expect.element(host).toHaveAttribute("data-citation-active", "true");
  await expect.element(host).toHaveAttribute("data-citation-positioning", "false");
  await userEvent.click(screen.getByRole("button", { name: "Finish highlight" }));

  await userEvent.keyboard("{Escape}");
  expect(stops).toEqual(["stop", "stop", "stop"]);

  await screen.rerender(
    <CitationEscapeHost
      stops={stops}
      request={makeCitationRequest("k4")}
      phase={{ _tag: "loading" }}
    />,
  );
  await expect.element(host).toHaveAttribute("data-citation-positioning", "true");

  await userEvent.keyboard("{Escape}");
  await expect.element(host).toHaveAttribute("data-citation-positioning", "false");
  expect(stops).toEqual(["stop", "stop", "stop"]);

  await userEvent.keyboard("{Escape}");
  expect(stops).toEqual(["stop", "stop", "stop", "stop"]);
});
