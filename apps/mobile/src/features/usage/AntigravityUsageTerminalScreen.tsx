import { useAtomMount } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  AuthTerminalOperateScope,
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useEffect, useEffectEvent, useMemo, useState } from "react";
import { Platform, View } from "react-native";
import { useKeyboardState } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppBar } from "../../components/ui/AppBar";
import { EmptyState } from "../../components/ui/EmptyState";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { useContentTopInset } from "../../components/ui/useBarInset";
import { uuidv4 } from "../../lib/uuid";
import { useEnvironmentPresentation } from "../../state/presentation";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { terminalEnvironment } from "../../state/terminal";
import { useAtomCommand } from "../../state/use-atom-command";
import { useAttachedTerminalSession } from "../../state/use-terminal-session";
import { EnvironmentConnectionNotice } from "../connection/EnvironmentConnectionNotice";
import { useRetryEnvironment } from "../connection/useRetryEnvironment";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { TerminalSurface } from "../terminal/NativeTerminalSurface";
import { supportsNativeTerminalOutput } from "../terminal/nativeTerminalModule";
import { getMobileTerminalTheme } from "../terminal/terminalTheme";

const ANTIGRAVITY_USAGE_THREAD_ID = ThreadId.make("__t3-antigravity-usage__");
const DEFAULT_TERMINAL_COLS = 80;
const DEFAULT_TERMINAL_ROWS = 24;

type AntigravityUsageTerminalScreenProps = StaticScreenProps<{
  readonly environmentId: string;
  readonly environmentLabel: string;
  readonly cwd: string;
  readonly instanceId: string;
  readonly displayName: string;
  readonly supportsPrintUsage: boolean;
}>;

function AntigravityUsageTerminalSessionView({
  environmentId,
  environmentLabel,
  cwd,
  providerInstanceId,
  displayName,
  supportsPrintUsage,
  onRestart,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly cwd: string;
  readonly providerInstanceId: ProviderInstanceId;
  readonly displayName: string;
  readonly supportsPrintUsage: boolean;
  readonly onRestart: () => void;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const contentTopInset = useContentTopInset();
  const retryEnvironment = useRetryEnvironment();
  const isKeyboardVisible = useKeyboardState((state) => state.isVisible);
  const keyboardHeight = useKeyboardState((state) => state.height);

  const [terminalId] = useState(() => `antigravity-usage-${uuidv4()}`);
  const terminalKey = `${environmentId}:${ANTIGRAVITY_USAGE_THREAD_ID}:${terminalId}`;

  const environment = useEnvironmentPresentation(environmentId);
  const isEnvironmentReady = environment.presentation?.connection.phase === "connected";
  const canOperateTerminal = useEnvironmentScope(environmentId, AuthTerminalOperateScope);
  const writeTerminal = useAtomCommand(terminalEnvironment.write, "terminal write");
  const closeTerminal = useAtomCommand(terminalEnvironment.close, "terminal close");

  const {
    isReady: hasResolvedFontPreference,
    appearance,
    themeAppearance: appearanceScheme,
    themeId,
    themeVariables,
  } = useAppearancePreferences();
  const fontSize = appearance.terminalFontSize;
  const terminalTheme = getMobileTerminalTheme(themeId, appearanceScheme);

  const [terminalSessionDriver] = useState(() =>
    terminalEnvironment.createSession({
      target: {
        environmentId,
        threadId: ANTIGRAVITY_USAGE_THREAD_ID,
        terminalId,
      },
      gridSize: { cols: DEFAULT_TERMINAL_COLS, rows: DEFAULT_TERMINAL_ROWS },
      canOperate: () => readEnvironmentScope(environmentId, AuthTerminalOperateScope),
      onExit: () => {},
    }),
  );

  const terminalAttachInput = useMemo(
    () =>
      hasResolvedFontPreference && isEnvironmentReady && canOperateTerminal
        ? {
            threadId: ANTIGRAVITY_USAGE_THREAD_ID,
            terminalId,
            cwd,
            providerInstanceId,
            launchMode: "antigravityUsage" as const,
            cols: DEFAULT_TERMINAL_COLS,
            rows: DEFAULT_TERMINAL_ROWS,
          }
        : null,
    [
      canOperateTerminal,
      cwd,
      hasResolvedFontPreference,
      isEnvironmentReady,
      providerInstanceId,
      terminalId,
    ],
  );

  const streamingOutput = supportsNativeTerminalOutput();
  const terminal = useAttachedTerminalSession({
    materializeBuffer: !streamingOutput,
    environmentId,
    terminal: terminalAttachInput,
  });
  useAtomMount(
    terminalSessionDriver.driver(
      terminalAttachInput === null ? null : { kind: "attached", input: terminalAttachInput },
    ),
  );

  const cleanupTerminal = useEffectEvent(() => {
    void closeTerminal({
      environmentId,
      input: {
        threadId: ANTIGRAVITY_USAGE_THREAD_ID,
        terminalId,
        deleteHistory: true,
      },
    });
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- terminates the ephemeral PTY session when leaving the screen
  useEffect(() => {
    return () => {
      cleanupTerminal();
    };
  }, []);

  const sendInput = (data: string) => {
    if (!canOperateTerminal || data.length === 0) return;
    void writeTerminal({
      environmentId,
      input: {
        threadId: ANTIGRAVITY_USAGE_THREAD_ID,
        terminalId,
        data,
      },
    });
  };

  const isRunning = terminal.status === "running" || terminal.status === "starting";
  const bottomInset = Math.max(insets.bottom, isKeyboardVisible ? keyboardHeight : 0);

  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={gt("{name} usage", { name: displayName })}
        subtitle={environmentLabel}
        onBack={() => {
          if (navigation.canGoBack()) navigation.goBack();
        }}
        actions={
          supportsPrintUsage && isEnvironmentReady && canOperateTerminal
            ? [
                {
                  accessibilityLabel: gt("Run /usage again"),
                  icon: "arrow.clockwise",
                  disabled: terminal.status === "starting",
                  onPress: onRestart,
                },
              ]
            : undefined
        }
      />

      <ScreenContent>
        <View
          className="flex-1"
          style={{
            backgroundColor:
              Platform.OS === "android"
                ? themeVariables["--color-card-alt"]
                : terminalTheme.background,
            paddingTop: contentTopInset,
            paddingBottom: bottomInset,
          }}
        >
          {!isEnvironmentReady ? (
            <EnvironmentConnectionNotice
              environmentLabel={environmentLabel}
              connection={
                environment.presentation?.connection ?? {
                  phase: "available",
                  error: null,
                  traceId: null,
                }
              }
              resource="terminal"
              onRetry={() => {
                void retryEnvironment(environmentId);
              }}
            />
          ) : !canOperateTerminal ? (
            <EmptyState
              title={gt("Terminal access unavailable")}
              detail={gt("This connection does not have permission to operate terminals.")}
            />
          ) : terminal.error !== null && terminal.status === "error" ? (
            <EmptyState title={gt("Terminal unavailable")} detail={terminal.error} />
          ) : (
            <View className="flex-1">
              <View
                pointerEvents="none"
                style={{
                  position: "absolute",
                  inset: 0,
                  backgroundColor: terminalTheme.background,
                }}
              />
              <TerminalSurface
                autoFocus={false}
                readOnly={!canOperateTerminal}
                buffer={terminal.version === 0 ? null : terminal.buffer}
                output={terminal.version === 0 ? null : terminal.output}
                fontSize={fontSize}
                grid={terminal.grid}
                isRunning={isRunning}
                onInput={sendInput}
                onPaste={sendInput}
                onResize={(size) => terminalSessionDriver.reportGridSize(size)}
                style={{ flex: 1 }}
                terminalKey={terminalKey}
                theme={terminalTheme}
              />
            </View>
          )}
        </View>
      </ScreenContent>
    </View>
  );
}

export function AntigravityUsageTerminalScreen({ route }: AntigravityUsageTerminalScreenProps) {
  const [runId, setRunId] = useState(0);
  const {
    environmentId: rawEnvironmentId,
    environmentLabel,
    cwd,
    instanceId: rawInstanceId,
    displayName,
    supportsPrintUsage,
  } = route.params;

  return (
    <AntigravityUsageTerminalSessionView
      key={`${rawEnvironmentId}:${rawInstanceId}:${runId}`}
      environmentId={EnvironmentId.make(rawEnvironmentId)}
      environmentLabel={environmentLabel}
      cwd={cwd}
      providerInstanceId={ProviderInstanceId.make(rawInstanceId)}
      displayName={displayName}
      supportsPrintUsage={supportsPrintUsage}
      onRestart={() => setRunId((current) => current + 1)}
    />
  );
}
