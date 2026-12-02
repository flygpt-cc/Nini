import { useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';
import { SafeAreaProvider, useSafeAreaInsets } from 'react-native-safe-area-context';
import { StatusBar } from 'expo-status-bar';

import { describeConfig } from './src/api/config';
import { ConnectionBar } from './src/components/ConnectionBar';
import { DemoBanner } from './src/components/DemoBanner';
import { ModelSheet } from './src/components/ModelSheet';
import { ChatScreen } from './src/screens/ChatScreen';
import { ConnectScreen } from './src/screens/ConnectScreen';
import { FilesScreen } from './src/screens/FilesScreen';
import { SessionsScreen } from './src/screens/SessionsScreen';
import { StoreProvider, useStore } from './src/store/StoreProvider';
import { colors, spacing } from './src/theme';

type Screen =
  | { name: 'connect' }
  | { name: 'sessions' }
  | { name: 'chat'; sessionId: string }
  | { name: 'files' };

function Shell() {
  const {
    state,
    phase,
    phaseDetail,
    config,
    ready,
    transport,
    model,
    modelSource,
    providerId,
    providers,
    providersError,
    loadProviders,
    setDefaultModel,
    disconnect,
  } = useStore();
  const [screen, setScreen] = useState<Screen>({ name: 'connect' });
  const [modelSheet, setModelSheet] = useState(false);
  const insets = useSafeAreaInsets();

  // Any successful handshake lands on the session list.
  useEffect(() => {
    if (phase === 'online') {
      setScreen((current) => (current.name === 'connect' ? { name: 'sessions' } : current));
    }
  }, [phase]);

  // Dropping the connection (manual disconnect) returns to the connect screen.
  useEffect(() => {
    if (config === null) setScreen({ name: 'connect' });
  }, [config]);

  const headerLabel = useMemo(() => (config ? describeConfig(config) : undefined), [config]);
  const currentRef =
    providerId && model && modelSource === 'file' ? `${providerId}/${model}` : null;
  const openModelSheet = () => {
    setModelSheet(true);
    void loadProviders();
  };

  if (!ready) {
    return (
      <View style={[styles.root, styles.splash]}>
        <StatusBar style="light" />
        <Text style={styles.splashTitle}>Nini</Text>
        <ActivityIndicator color={colors.muted} />
      </View>
    );
  }

  return (
    <View style={styles.root}>
      <StatusBar style="light" />
      <View style={{ paddingTop: insets.top }}>
        {config?.mode === 'demo' ? <DemoBanner onExit={() => void disconnect()} /> : null}
        {screen.name !== 'connect' ? (
          <ConnectionBar
            phase={phase}
            detail={phaseDetail}
            serverName={state.hello?.name ?? null}
            configLabel={headerLabel}
            transport={transport}
            model={model}
            modelSource={modelSource}
            onPressModel={openModelSheet}
          />
        ) : null}
      </View>

      <View style={styles.body}>
        {screen.name === 'connect' ? (
          <ConnectScreen onConnected={() => setScreen({ name: 'sessions' })} />
        ) : null}
        {screen.name === 'sessions' ? (
          <SessionsScreen
            onOpenSession={(sessionId) => setScreen({ name: 'chat', sessionId })}
            onOpenFiles={() => setScreen({ name: 'files' })}
          />
        ) : null}
        {screen.name === 'chat' ? (
          <ChatScreen
            sessionId={screen.sessionId}
            onBack={() => setScreen({ name: 'sessions' })}
            onOpenSession={(sessionId) => setScreen({ name: 'chat', sessionId })}
            onOpenFiles={() => setScreen({ name: 'files' })}
            onOpenModel={openModelSheet}
          />
        ) : null}
        {screen.name === 'files' ? (
          <FilesScreen onBack={() => setScreen({ name: 'sessions' })} />
        ) : null}
      </View>

      <ModelSheet
        visible={modelSheet}
        onClose={() => setModelSheet(false)}
        providers={providers}
        providersError={providersError}
        currentRef={currentRef}
        model={model}
        modelSource={modelSource}
        onReload={() => void loadProviders()}
        onSelect={setDefaultModel}
      />
    </View>
  );
}

export default function App() {
  return (
    <SafeAreaProvider>
      <StoreProvider>
        <Shell />
      </StoreProvider>
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: colors.bg,
  },
  body: {
    flex: 1,
  },
  splash: {
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.md,
  },
  splashTitle: {
    fontSize: 32,
    fontWeight: '800',
    color: colors.text,
  },
});
