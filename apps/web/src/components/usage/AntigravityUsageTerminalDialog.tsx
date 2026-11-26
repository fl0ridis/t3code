import { useAtomMount } from "@effect/atom-react";
import { ProviderDriverKind } from "@t3tools/contracts";
import {
  INITIAL_TERMINAL_OUTPUT_CURSOR,
  readTerminalOutputUpdate,
  type TerminalOutputCursor,
  type TerminalSessionState,
} from "@t3tools/client-runtime/state/terminal";
import {
  antigravityUsageTerminalCommand,
  type AntigravityUsageTarget,
} from "@t3tools/shared/usageLimits";
import { T, useGT, Var } from "gt-react";
import { RotateCwIcon } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { ensureLocalApi } from "../../localApi";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { terminalEnvironment } from "../../state/terminal";
import { attachedTerminalSessionAtom } from "../../state/terminalSessions";
import { useAtomCommand } from "../../state/use-atom-command";
import { GhosttyTerminalSurface } from "../../terminal/ghostty/surface";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import {
  synchronizeTerminalSession,
  terminalThemeFromApp,
  writeTerminalOutputUpdate,
} from "../ThreadTerminalDrawer";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";

const ANTIGRAVITY_USAGE_THREAD_ID = "__t3-antigravity-usage__";
const INITIAL_COMMAND_FALLBACK_DELAY_MS = 600;
let nextUsageTerminalCounter = 0;

function createUsageTerminalId(): string {
  nextUsageTerminalCounter += 1;
  return `antigravity-usage-${Date.now().toString(36)}-${nextUsageTerminalCounter}`;
}

function AntigravityUsageTerminalBody({
  target,
  cwd,
  onClose,
}: {
  readonly target: AntigravityUsageTarget;
  readonly cwd: string;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const [terminalId] = useState(createUsageTerminalId);
  const [surfaceError, setSurfaceError] = useState<string | null>(null);
  const [sessionStatus, setSessionStatus] = useState<TerminalSessionState["status"]>("starting");
  const terminalRef = useRef<GhosttyTerminalSurface | null>(null);
  const outputCursorRef = useRef<TerminalOutputCursor>(INITIAL_TERMINAL_OUTPUT_CURSOR);
  const hasSentInitialCommandRef = useRef(false);
  const fallbackTimerRef = useRef<number | null>(null);

  const runTerminalWrite = useAtomCommand(terminalEnvironment.write);
  const runTerminalResize = useAtomCommand(terminalEnvironment.resize);
  const runTerminalClose = useAtomCommand(terminalEnvironment.close);

  const sessionAtom = attachedTerminalSessionAtom(target.environmentId, {
    threadId: ANTIGRAVITY_USAGE_THREAD_ID,
    terminalId,
    cwd,
    providerInstanceId: target.instanceId,
  });
  useAtomMount(sessionAtom);

  const sendData = useEffectEvent(async (data: string) => {
    await runTerminalWrite({
      environmentId: target.environmentId,
      input: {
        threadId: ANTIGRAVITY_USAGE_THREAD_ID,
        terminalId,
        data,
      },
    });
  });

  const sendResize = useEffectEvent(async (cols: number, rows: number) => {
    await runTerminalResize({
      environmentId: target.environmentId,
      input: {
        threadId: ANTIGRAVITY_USAGE_THREAD_ID,
        terminalId,
        cols,
        rows,
      },
    });
  });

  const sendUsageCommand = useEffectEvent(() => {
    const command = antigravityUsageTerminalCommand({
      platformOs: target.platformOs,
      supportsPrintUsage: target.supportsPrintUsage,
    });
    void sendData(`${command}\r`);
  });

  const closeTerminal = useEffectEvent(() => {
    void runTerminalClose({
      environmentId: target.environmentId,
      input: {
        threadId: ANTIGRAVITY_USAGE_THREAD_ID,
        terminalId,
      },
    });
  });

  const maybeRunInitialCommand = useEffectEvent((session: TerminalSessionState) => {
    if (hasSentInitialCommandRef.current || session.status !== "running") return;
    const hasPromptOutput = session.output.retainedBytes > 0;
    if (hasPromptOutput) {
      hasSentInitialCommandRef.current = true;
      if (fallbackTimerRef.current !== null) {
        window.clearTimeout(fallbackTimerRef.current);
        fallbackTimerRef.current = null;
      }
      sendUsageCommand();
      return;
    }
    if (fallbackTimerRef.current === null) {
      fallbackTimerRef.current = window.setTimeout(() => {
        fallbackTimerRef.current = null;
        if (hasSentInitialCommandRef.current) return;
        const latest = appAtomRegistry.get(sessionAtom);
        if (latest.status !== "running") return;
        hasSentInitialCommandRef.current = true;
        sendUsageCommand();
      }, INITIAL_COMMAND_FALLBACK_DELAY_MS);
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ensures the ephemeral PTY session is terminated when the dialog closes or unmounts
  useEffect(() => {
    return () => {
      if (fallbackTimerRef.current !== null) {
        window.clearTimeout(fallbackTimerRef.current);
        fallbackTimerRef.current = null;
      }
      closeTerminal();
    };
  }, []);

  const mountSurface = (element: HTMLDivElement) => {
    let disposed = false;
    let created: GhosttyTerminalSurface | null = null;
    let unsubscribe: (() => void) | null = null;

    void GhosttyTerminalSurface.create(element, {
      theme: terminalThemeFromApp(element),
      font: { size: 13 },
      onData: (data) => void sendData(data),
      onBinary: (data) => void sendData(data),
      onReply: (data) => void sendData(data),
      onResize: (cols, rows) => void sendResize(cols, rows),
      onSelectionChange: () => {},
      beforeKey: (event) => event.key !== "Tab",
      onLinkActivate: (url) => {
        if (/^https?:\/\//i.test(url)) {
          void ensureLocalApi()
            .shell.openExternal(url)
            .catch(() => setSurfaceError(gt("Could not open the link.")));
        }
      },
    })
      .then((terminal) => {
        if (disposed) {
          terminal.dispose();
          return;
        }
        created = terminal;
        terminalRef.current = terminal;
        terminal.setVisible(true);
        terminal.setTheme(terminalThemeFromApp(element));

        const latest = appAtomRegistry.get(sessionAtom);
        setSessionStatus(latest.status);
        terminal.setSharedGrid(latest.grid);
        const initialUpdate = readTerminalOutputUpdate(
          latest.output,
          INITIAL_TERMINAL_OUTPUT_CURSOR,
        );
        if (initialUpdate.type === "reset" && initialUpdate.data.length > 0) {
          writeTerminalOutputUpdate(terminal, initialUpdate);
        }
        outputCursorRef.current = initialUpdate.cursor;
        if (latest.error !== null) {
          terminal.write(`\r\n[terminal] ${latest.error}\r\n`);
        }
        maybeRunInitialCommand(latest);

        let previous = latest;
        unsubscribe = appAtomRegistry.subscribe(sessionAtom, (next) => {
          const prev = previous;
          previous = next;
          setSessionStatus(next.status);
          terminal.setSharedGrid(next.grid);
          outputCursorRef.current = synchronizeTerminalSession(
            terminal,
            prev,
            next,
            outputCursorRef.current,
          );
          if (prev.status !== "running" && next.status === "running") {
            terminal.resendSize();
          }
          maybeRunInitialCommand(next);
        });
        terminal.focus();
      })
      .catch(() => {
        if (!disposed) {
          setSurfaceError(gt("Could not load the terminal."));
        }
      });

    return () => {
      disposed = true;
      unsubscribe?.();
      created?.dispose();
      if (terminalRef.current === created) {
        terminalRef.current = null;
      }
    };
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          <span className="flex items-center gap-2">
            <ProviderInstanceIcon
              driverKind={ProviderDriverKind.make("antigravity")}
              displayName={target.displayName}
              accentColor={target.accentColor}
              className="size-5"
              iconClassName="size-4 text-foreground/80"
            />
            <span className="truncate">
              <T>
                <Var>{target.displayName}</Var> usage
              </T>
            </span>
          </span>
        </DialogTitle>
        <DialogDescription>
          {target.supportsPrintUsage ? (
            <T>
              Running the official Antigravity CLI (<code>/usage</code>) on{" "}
              <Var>{target.environmentLabel}</Var>.
            </T>
          ) : (
            <T>
              Opened the official Antigravity CLI on <Var>{target.environmentLabel}</Var>. Run{" "}
              <code>/usage</code> inside the CLI to view your current quotas.
            </T>
          )}
        </DialogDescription>
      </DialogHeader>
      <div className="px-6 pb-4">
        <div
          ref={mountSurface}
          aria-label={gt("Antigravity usage terminal")}
          className="relative h-80 overflow-hidden rounded-md border border-border"
        />
        {surfaceError ? (
          <p role="alert" className="mt-2 text-xs text-destructive">
            {surfaceError}
          </p>
        ) : null}
      </div>
      <DialogFooter>
        {target.supportsPrintUsage ? (
          <Button
            variant="outline"
            size="sm"
            disabled={sessionStatus !== "running"}
            onClick={() => {
              sendUsageCommand();
              terminalRef.current?.focus();
            }}
          >
            <RotateCwIcon className="size-3.5" aria-hidden="true" />
            <T>Run /usage again</T>
          </Button>
        ) : null}
        <DialogClose render={<Button size="sm" onClick={onClose} />}>
          <T>Close</T>
        </DialogClose>
      </DialogFooter>
    </>
  );
}

export default function AntigravityUsageTerminalDialog({
  target,
  onOpenChange,
}: {
  readonly target: AntigravityUsageTarget | null;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const open = target !== null && target.cwd !== undefined;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-3xl">
        {target !== null && target.cwd !== undefined ? (
          <AntigravityUsageTerminalBody
            key={target.key}
            target={target}
            cwd={target.cwd}
            onClose={() => onOpenChange(false)}
          />
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}
