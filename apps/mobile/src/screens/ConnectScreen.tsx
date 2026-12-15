import { useEffect, useRef, useState } from 'react';
import type { ComponentRef } from 'react';
import {
  ActivityIndicator,
  Alert,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';

import { NiniClient } from '@nini/sdk-ts';

import { formatRelayCode, isRelayCode, normalizeRelayCode } from '../api/config';
import type { ConnectionConfig } from '../api/config';
import { serviceUrlProblem } from '../api/network-policy';
import { PairingList } from '../components/PairingList';
import { PairingSheet } from '../components/PairingSheet';
import { t } from '../i18n';
import type { PairPayload } from '../pairings/link';
import {
  planAddressBookWrite,
  planBeforeProbe,
  planConfirmFailure,
  planConnect,
  planSavedReconnect,
  usableMemo,
} from '../pairings/manual-entry';
import type { ProbeMemo } from '../pairings/manual-entry';
import { PairScanner } from '../pairings/PairScanner';
import {
  clearRevokedPairings,
  hydratePairings,
  rememberPairing,
  removePairing,
  renamePairing,
} from '../pairings/runtime';
import {
  isPairingExpired,
  isPairingRevoked,
  pairingById,
  type Pairing,
} from '../pairings/store';
import { usePairings } from '../pairings/usePairings';
import { useStore } from '../store/StoreProvider';
import { mono, radius, spacing, useTheme, useThemedStyles, type Palette } from '../theme';
import {
  DEFAULT_RELAY_HOST,
  canReconnectWith,
  clearNewCodeRelay,
  connectFieldsFrom,
  lastUsedRelayLabel,
  newCodeRelayPrefill,
  type ConnectMode,
} from './connect-fields';
import {
  isKnownMachine,
  peerFromInfo,
  peerHeading,
  peerProblemFromError,
  peerScope,
  type Peer,
  type PeerProblem,
} from './connect-confirm';

type Mode = ConnectMode;

/**
 * Copy for a probe failure (S2b). Lives outside the component because it is
 * pure string selection; `peerProblemFromError` decides *which* problem, this
 * decides what the user reads.
 */
function confirmProblemCopy(problem: PeerProblem, cause: unknown): string {
  if (problem === 'bad-code') return t('mobile.confirm.badCode');
  if (problem === 'relay-offline') return t('mobile.confirm.relayOffline');
  if (problem === 'no-identity') return t('mobile.confirm.unknown');
  const message = cause instanceof Error ? cause.message : String(cause ?? '');
  return t('mobile.confirm.failed', { message });
}

/** Rendered lazily through `t()` so a language switch is picked up. */
const HINT_KEY = {
  token: 'mobile.tokenRequired',
  relayUrl: 'mobile.relayUrlInvalid',
  code: 'mobile.codeInvalid',
} as const;

export interface ConnectScreenProps {
  onConnected(): void;
  /**
   * Last connection used, kept in memory after a manual disconnect. When set,
   * the form is prefilled and a "reconnect" shortcut is offered.
   */
  reconnectConfig?: ConnectionConfig | null;
  /**
   * Open the form pre-aimed at an address-book row ("pair again with a new
   * code" launched from the chat's address book). The relay is prefilled and
   * the code field is focused, and a successful connect updates that row.
   */
  updatePairing?: Pairing | null;
}

export function ConnectScreen({
  onConnected,
  reconnectConfig = null,
  updatePairing = null,
}: ConnectScreenProps) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const { connect, config } = useStore();
  // Prefill from the last manual connection first (after disconnect `config` is
  // null, but `lastConfig` survives in memory).
  const prefill = connectFieldsFrom(reconnectConfig ?? config);
  const [mode, setMode] = useState<Mode>(prefill.mode);
  const [baseUrl, setBaseUrl] = useState(prefill.baseUrl);
  const [token, setToken] = useState(prefill.token);
  const [relayUrl, setRelayUrl] = useState(prefill.relayUrl);
  /** T970 ⑤ — the address-book row's relay while it is still in the field. */
  const [lastUsedRelay, setLastUsedRelay] = useState<string | null>(null);
  const [code, setCode] = useState(prefill.code);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /**
   * S2b: the machine the typed code opens, awaiting an explicit confirm.
   * Non-null replaces the form with the confirm card. "Whoever holds a valid
   * pairing code (or a `client_token`) can attach as a client"
   * (`docs/adr/0002-relay-security.md`, Remaining risks §4), so the user gets
   * one look at *which* machine and *which* directory before anything is
   * granted.
   */
  const [pendingPeer, setPendingPeer] = useState<Peer | null>(null);
  /**
   * T940 — what the probe that produced `pendingPeer` left behind.
   *
   * The probe dial presents the pairing code, and the relay spends a
   * `single_use` code on that first successful route (`nini_relay/registry.py`
   * `consume_code`). The very same route mints the §22 `client_token`, so this
   * memo is both (a) the credential the confirm dial must present instead of the
   * spent code, and (b) the reason "Back → retype the same code" shows the card
   * again without dialling: that code is already gone. Keyed by relay+code in
   * `pairings/manual-entry.ts`; kept in a ref because it dies with the screen.
   */
  const probeMemoRef = useRef<{ peer: Peer; memo: ProbeMemo } | null>(null);
  const [focused, setFocused] = useState<string | null>(null);
  const codeRef = useRef<ComponentRef<typeof TextInput>>(null);

  const pairingState = usePairings();
  /** Row the next successful code entry should update (rename-safe target). */
  const [pairingTargetId, setPairingTargetId] = useState<string | null>(null);
  const [managePairing, setManagePairing] = useState<Pairing | null>(null);
  // T972 — the real count last cleaned by the address book's cleanup entry.
  const [clearedRevoked, setClearedRevoked] = useState<number | null>(null);
  const pairingTarget = pairingById(pairingState.pairings, pairingTargetId);

  /**
   * T826 — the QR path.
   *
   * `scanOpen` is the viewfinder, `scanning` marks the dial that follows it, and
   * `scanMachine` is the machine id the payload named (shown while dialling).
   * The scanned link is connected **directly**, without the S2b probe:
   *
   *   - the code A mints for a QR is `single_use` (`present.ts`), so a probe
   *     would spend it and the real dial would fail as a "burned" code — the
   *     exact failure `mobile.confirm.codeBurned` exists to explain;
   *   - the confirm card exists to say *which machine* a code opens, and a QR
   *     already carries that: A painted it, B pointed the camera at it. The
   *     machine id is shown in the busy line while the dial runs.
   */
  const [scanOpen, setScanOpen] = useState(false);
  const [scanning, setScanning] = useState(false);
  /** Machine id from the scanned payload — shown while the dial runs. */
  const [scanMachine, setScanMachine] = useState('');

  useEffect(() => {
    void hydratePairings();
  }, []);

  const touch = () => setError(null);

  /** Ask for a fresh code, prefill this machine's relay and focus the field. */
  const beginUpdate = (pairing: Pairing) => {
    setMode('relay');
    // T970 ⑤: keep the row's relay as a labelled "last used" prefill (with a
    // one-tap clear) instead of silently trusting an address the relay may have
    // moved away from.
    const relayFields = newCodeRelayPrefill(pairing.relayUrl);
    setRelayUrl(pairing.relayUrl);
    setLastUsedRelay(relayFields.lastUsedRelay);
    setPairingTargetId(pairing.id);
    setError(null);
    // The native alert / sheet dismisses first; focusing immediately can be
    // swallowed by the modal transition.
    setTimeout(() => codeRef.current?.focus(), 150);
  };

  /** T972 — confirm, then delete only revoked rows and show the real count. */
  const confirmClearRevoked = () => {
    const n = pairingState.pairings.filter((pairing) => isPairingRevoked(pairing)).length;
    Alert.alert(
      t('mobile.addressbook.clearRevokedTitle'),
      t('mobile.addressbook.clearRevokedMessage', { n }),
      [
        { text: t('action.cancel'), style: 'cancel' },
        {
          text: t('mobile.addressbook.clearRevokedConfirm'),
          style: 'destructive',
          onPress: () => setClearedRevoked(clearRevokedPairings()),
        },
      ],
    );
  };

  const promptExpired = (pairing: Pairing) => {
    Alert.alert(
      t('mobile.pairings.expiredTitle'),
      t('mobile.pairings.expiredMessage', { name: pairing.machine }),
      [
        { text: t('action.cancel'), style: 'cancel' },
        { text: t('mobile.pairings.enterCode'), onPress: () => beginUpdate(pairing) },
      ],
    );
  };

  /**
   * T961 — the relay refused this row's token. Same way out as an expired row
   * (a prefilled code form aimed at this record), different copy: "expired"
   * would be a lie, the credential was revoked or the machine re-paired.
   */
  const promptRevoked = (pairing: Pairing) => {
    Alert.alert(
      t('mobile.pairings.revokedTitle'),
      t('mobile.pairings.revokedMessage', { name: pairing.machine }),
      [
        { text: t('action.cancel'), style: 'cancel' },
        { text: t('mobile.pairings.enterCode'), onPress: () => beginUpdate(pairing) },
      ],
    );
  };

  // Launched from the chat's address book ("pair again with a new code"): aim
  // the form at that row once, then let the user type the new code.
  const appliedUpdateRef = useRef<string | null>(null);
  useEffect(() => {
    if (!updatePairing) return;
    if (appliedUpdateRef.current === updatePairing.id) return;
    appliedUpdateRef.current = updatePairing.id;
    beginUpdate(updatePairing);
    // `beginUpdate` is recreated per render; the ref guard makes this a one-shot.
  }, [updatePairing]);

  const connectSaved = async (pairing: Pairing) => {
    if (busy) return;
    // A token authenticates the route, but §17 still derives the E2E key from
    // the code — a record without one must ask for a fresh code. T953: which
    // credential is presented is `planSavedReconnect`'s call (token presented,
    // code kept for the KDF), so a `single_use` code that is already spent is
    // never handed to the relay a second time.
    const plan = planSavedReconnect(pairing);
    if (plan.kind === 'blocked') {
      // T961: a refused token is not a slow reconnect — ask for a new code.
      if (plan.reason === 'revoked') promptRevoked(pairing);
      else promptExpired(pairing);
      return;
    }
    if (isPairingExpired(pairing)) {
      promptExpired(pairing);
      return;
    }
    setError(null);
    setBusy(true);
    try {
      // No typing: the stored code + non-expiring client token reopen the E2E bridge.
      await connect(plan.dial, { pairingId: pairing.id });
      // The route callback marks `lastUsedAt`/active once the machine identity
      // is confirmed; a failed dial must not claim this row was used.
      onConnected();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  /**
   * One cheap probe connection to learn *which* machine the code opens.
   *
   * The machine identity lives on the far side of the bridge (`/api/info` →
   * `relay.machine_id`), and the relay deliberately has no "which machine does
   * this code open" endpoint — that would be a probing oracle. So attaching is
   * the only way to answer it.
   *
   * T940 — this probe **spends** the code when it is `single_use` (`POST
   * /api/relay/pair {single_use:true}`, A's QR card; the legacy v1.2
   * `/v1/pairing` path), so whoever calls it must not dial the code again. The
   * same route mints the §22 `client_token`, returned here (empty when the relay
   * is too old to mint one): `confirmAndConnect` dials with that token instead,
   * which is what makes a typed one-use code connect at all. A multi-use code
   * (`POST /api/relay/pair` default, "one code onboards CLI + web + mobile") is
   * unaffected — the probe leaves it alive and the token dial works the same.
   *
   * Returns `null` after setting `error` when the probe cannot produce a
   * confirmable peer; the caller must not connect in that case.
   */
  const probePeer = async (
    relay: string,
    pairingCode: string,
  ): Promise<{ peer: Peer; clientToken: string } | null> => {
    /** `route.client_token` — delivered before `info()` resolves (route < handshake). */
    let issued = '';
    const probe = NiniClient.relay({
      relayUrl: relay,
      code: pairingCode,
      clientKind: 'mobile',
      onClientToken: (token) => {
        issued = token;
      },
    });
    try {
      const peer = peerFromInfo(await probe.info());
      if (peer) return { peer, clientToken: issued };
      // A daemon too old to report `relay.machine_id`: there is nothing honest
      // to show on a confirm screen, so say so instead of a blank card.
      setError(t('mobile.confirm.unknown'));
      return null;
    } catch (cause) {
      setError(confirmProblemCopy(peerProblemFromError(cause), cause));
      return null;
    } finally {
      // The probe is not the connection: drop its socket and timers. The token
      // survives it — it is a relay-side credential, not a property of this socket.
      probe.close();
    }
  };

  const submit = async () => {
    setError(null);
    if (mode === 'direct') {
      const problem = serviceUrlProblem(baseUrl);
      if (problem) {
        setError(problem);
        return;
      }
      if (!token.trim()) {
        setError(t(HINT_KEY.token));
        return;
      }
    } else {
      if (!/^(wss?|https?):\/\//i.test(relayUrl.trim())) {
        setError(t(HINT_KEY.relayUrl));
        return;
      }
      if (!isRelayCode(code)) {
        setError(t(HINT_KEY.code));
        return;
      }
    }

    if (mode === 'direct') {
      // Direct mode has no third party to confirm: the user typed the address of
      // a service they already control, and `/health` fails fast if it is wrong.
      setBusy(true);
      try {
        await connect({ mode: 'direct', baseUrl: baseUrl.trim(), token: token.trim() });
        onConnected();
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        setBusy(false);
      }
      return;
    }

    // Relay: probe first, then let the user confirm the machine (S2b).
    const relay = relayUrl.trim();
    const typed = normalizeRelayCode(code);
    const cached = probeMemoRef.current;
    const step = planBeforeProbe({ relayUrl: relay, code: typed, memo: cached?.memo });
    if (step.kind === 'reuse' && cached) {
      // T940 — this exact relay+code was already probed, and a `single_use` code
      // is spent by that probe: dialling again to rebuild the card would answer
      // "invalid code" for a code the user just watched work. Show the card the
      // probe already earned, and dial nothing.
      setError(null);
      setPendingPeer(cached.peer);
      return;
    }
    probeMemoRef.current = null;
    setBusy(true);
    try {
      const probed = await probePeer(relay, typed);
      if (probed) {
        probeMemoRef.current = {
          peer: probed.peer,
          memo: { relayUrl: relay, code: typed, clientToken: probed.clientToken },
        };
        setPendingPeer(probed.peer);
      }
    } finally {
      setBusy(false);
    }
  };

  /**
   * T953 — connected, but this machine cannot be written to the address book.
   *
   * Not an error (the session is live), and not something to swallow either:
   * for a `single_use` code the address-book row is the only way back, so the
   * user has to learn that today's connect will not be one tap tomorrow. The
   * copy names the machine and what to do (mint a fresh code on it).
   */
  const warnNotRemembered = (machineId: string) => {
    Alert.alert(
      t('mobile.pairings.notRememberedTitle'),
      t('mobile.pairings.notRememberedBody', { name: machineId }),
    );
  };

  /** Actually connect, after the confirm card was accepted. */
  const confirmAndConnect = async () => {
    if (!pendingPeer) return;
    setError(null);
    setBusy(true);
    const relay = relayUrl.trim();
    const typed = normalizeRelayCode(code);
    // T940 — the probe already presented the code (and spent it if it was
    // one-use); dial with the token it minted. `usableMemo` re-checks the key:
    // a code edited behind the card must not ride somebody else's token.
    const memoToken = usableMemo(probeMemoRef.current?.memo, relay, typed)?.clientToken ?? '';
    const plan = planConnect({ relayUrl: relay, code: typed, clientToken: memoToken });
    try {
      const connected = await connect(plan.dial, pairingTarget ? { pairingId: pairingTarget.id } : undefined);
      // T953 + T963 — who writes the address book, and with what, is a decision
      // of its own (`planAddressBookWrite`), now fed by the fact `connect()`
      // observed on this dial (`issuedToken`): a *token* dial mints nothing, so
      // the store's `syncPairing` only `touch`es and this machine would never
      // get a row — for a `single_use` code that row is the only way back,
      // since the code is already spent. A *code* dial that did mint a token
      // is recorded by the store's own path; a code dial that minted **none**
      // is the explicit `none` branch (no row, code not spent) instead of a
      // silent `store` that wrote nothing.
      const write = planAddressBookWrite({
        dial: plan.dial,
        machineId: pendingPeer.machineId,
        pairingId: pairingTarget ? pairingTarget.id : null,
        issuedToken: connected.issuedToken,
      });
      if (write.kind === 'remember') {
        const remembered = rememberPairing({
          pairingId: write.pairingId,
          machineId: write.machineId,
          machine: write.machine,
          relayUrl: write.relayUrl,
          code: write.code,
          clientToken: write.clientToken,
        });
        // `remember` only refuses for a missing identity/token; if it ever
        // does, the session is live but the way back is not — say so.
        if (!remembered.ok) warnNotRemembered(pendingPeer.machineId);
      } else if (write.kind === 'unavailable') {
        // Not silent: without a machine identity there is no row at all, and
        // the user is about to leave this screen believing there is one.
        warnNotRemembered(pendingPeer.machineId);
      }
      probeMemoRef.current = null;
      setPendingPeer(null);
      onConnected();
    } catch (cause) {
      // T962 — decide before touching the memo/card. The code was spent by the
      // probe; the token dial is what just failed.
      //   - `bad-code`: the relay refused the credential (token dead or code
      //     expired). Drop the memo *and* the card and show the actionable
      //     codeBurned copy — a retry would fail the same way.
      //   - anything else (network / relay drop): keep the memo and the card so
      //     the same "连接" button retries the token dial; `planConfirmFailure`
      //     proves the retry never presents the code again.
      const problem = peerProblemFromError(cause);
      const failure = planConfirmFailure({ problem, dial: plan.dial });
      if (problem === 'bad-code' && failure.kind === 'new-code') {
        probeMemoRef.current = null;
        setPendingPeer(null);
        setError(t(failure.copyKey));
      } else if (failure.kind === 'retry') {
        const message = cause instanceof Error ? cause.message : String(cause);
        setError(t(failure.copyKey, { message }));
      } else {
        // Defensive: a non-bad-code problem is never `new-code`; keep the form
        // usable instead of swallowing the error.
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    } finally {
      setBusy(false);
    }
  };

  /**
   * T826 — dial what the camera read.
   *
   * No probe (`probePeer`) and no confirm card: see `scanOpen` above. The
   * payload is already validated (`scan.ts` → `link.ts`); a failure here is a
   * transport failure or a dead code, and the copy says which.
   */
  const connectScanned = async (payload: PairPayload) => {
    setScanOpen(false);
    setError(null);
    setScanMachine(payload.machineId);
    setBusy(true);
    setScanning(true);
    try {
      await connect({ mode: 'relay', relayUrl: payload.relayUrl, code: payload.code });
      onConnected();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setScanning(false);
      setBusy(false);
    }
  };

  const startDemo = async () => {
    setError(null);
    setBusy(true);
    try {
      await connect({ mode: 'demo' });
      onConnected();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  // After a manual disconnect the store keeps the last config in memory; offer
  // a one-tap reconnect (the form below is already prefilled from it).
  const reconnectTarget = canReconnectWith(reconnectConfig) ? reconnectConfig : null;

  const reconnect = async () => {
    if (!reconnectTarget) return;
    setError(null);
    setBusy(true);
    try {
      await connect(reconnectTarget);
      onConnected();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  /**
   * S2b: what the code opens, shown before anything is granted.
   *
   * Order matters — heading (which machine), then the directory (what it opens),
   * then the id (identity the address book keys on), then the consequence. The
   * grant sentence is not fine print: a code can read files and run commands on
   * that machine, so it sits in the reading path, not below the button.
   */
  if (pendingPeer) {
    const known = isKnownMachine(pendingPeer, pairingState.pairings);
    return (
      <View style={styles.flex}>
        <ScrollView contentContainerStyle={styles.content}>
          <View style={styles.confirmCard}>
            <Text style={styles.confirmTitle}>{t('mobile.confirm.title')}</Text>
            <Text style={styles.confirmMachine}>{peerHeading(pendingPeer)}</Text>
            {peerScope(pendingPeer) ? (
              <Text style={styles.confirmScope}>
                {t('mobile.confirm.scope', { path: peerScope(pendingPeer) })}
              </Text>
            ) : null}
            <Text style={styles.confirmId}>
              {t('mobile.confirm.machineId', { id: pendingPeer.machineId })}
            </Text>
            {known ? <Text style={styles.confirmKnown}>{t('mobile.confirm.known')}</Text> : null}
            <Text style={styles.confirmGrant}>{t('mobile.confirm.grant')}</Text>
          </View>

          {error ? <Text style={styles.error}>{error}</Text> : null}

          <Pressable
            onPress={() => void confirmAndConnect()}
            disabled={busy}
            style={[styles.button, busy ? styles.buttonBusy : null]}
          >
            {busy ? (
              <ActivityIndicator color={colors.onPrimary} />
            ) : (
              <Text style={styles.buttonText}>{t('mobile.confirm.connect')}</Text>
            )}
          </Pressable>

          <Pressable
            onPress={() => {
              // Nothing was connected; keep the typed code so Back is cheap and
              // the user can fix a mistyped relay without retyping the code.
              // The probe memo stays too: a `single_use` code is already spent,
              // so resubmitting the same relay+code re-shows this card instead
              // of probing a dead code (`pairings/manual-entry.ts`).
              setPendingPeer(null);
              setError(null);
            }}
            disabled={busy}
            style={({ pressed }) => [
              styles.reconnectButton,
              pressed ? styles.reconnectPressed : null,
            ]}
          >
            <Text style={styles.reconnectText}>{t('mobile.confirm.back')}</Text>
          </Pressable>
        </ScrollView>
      </View>
    );
  }

  return (
    <View style={styles.flex}>
      <ScrollView
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
        // iOS: let UIKit inset the scroll view by the real keyboard overlap and
        // scroll the focused field into view. This is frame-based (not a guessed
        // height) and no-ops for a floating keyboard.
        automaticallyAdjustKeyboardInsets={Platform.OS === 'ios'}
        keyboardDismissMode="interactive"
      >
        <View style={styles.hero}>
          <Text style={styles.title}>Nini</Text>
          <Text style={styles.subtitle}>{t('mobile.subtitle')}</Text>
        </View>

        <View style={styles.segment}>
          <Pressable
            onPress={() => {
              setMode('direct');
              touch();
            }}
            style={[styles.segmentItem, mode === 'direct' ? styles.segmentActive : null]}
          >
            <Text style={[styles.segmentText, mode === 'direct' ? styles.segmentTextActive : null]}>
              {t('mobile.mode.direct')}
            </Text>
          </Pressable>
          <Pressable
            onPress={() => {
              setMode('relay');
              touch();
            }}
            style={[styles.segmentItem, mode === 'relay' ? styles.segmentActive : null]}
          >
            <Text style={[styles.segmentText, mode === 'relay' ? styles.segmentTextActive : null]}>
              {t('mobile.mode.relay')}
            </Text>
          </Pressable>
        </View>

        <View style={styles.card}>
          {mode === 'direct' ? (
            <>
              <Text style={styles.label}>{t('connect.field.baseUrl')}</Text>
              <TextInput
                value={baseUrl}
                onChangeText={(value) => {
                  setBaseUrl(value);
                  touch();
                }}
                placeholder="http://192.168.1.10:4096"
                placeholderTextColor={colors.faint}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
                onFocus={() => setFocused('baseUrl')}
                onBlur={() => setFocused(null)}
                style={[styles.input, focused === 'baseUrl' ? styles.inputFocused : null]}
              />
              <Text style={styles.hint}>{t('mobile.field.baseUrlHint')}</Text>

              <Text style={styles.label}>{t('connect.field.token')}</Text>
              <TextInput
                value={token}
                onChangeText={(value) => {
                  setToken(value);
                  touch();
                }}
                placeholder="cat ~/.nini/token"
                placeholderTextColor={colors.faint}
                autoCapitalize="none"
                autoCorrect={false}
                secureTextEntry
                onFocus={() => setFocused('token')}
                onBlur={() => setFocused(null)}
                style={[styles.input, focused === 'token' ? styles.inputFocused : null]}
              />
              <Text style={styles.hint}>{t('mobile.field.tokenHint')}</Text>
            </>
          ) : (
            <>
              {/* T826 — 一键配对：扫码。放在地址簿与手输之前，因为它是主路径；
                  相机不可用时下面这段手输仍然有效（兜底，不是降级）。 */}
              <Pressable
                onPress={() => {
                  setError(null);
                  setScanOpen(true);
                }}
                disabled={busy}
                accessibilityRole="button"
                accessibilityHint={t('mobile.scan.hint')}
                style={({ pressed }) => [
                  styles.scanButton,
                  busy ? styles.buttonBusy : null,
                  pressed ? styles.buttonPressed : null,
                ]}
                testID="connect-scan"
              >
                <Text style={styles.buttonText}>{t('mobile.scan.entry')}</Text>
              </Pressable>

              <PairingList
                pairings={pairingState.pairings}
                activeId={pairingState.activeId}
                disabled={busy}
                onSelect={(pairing) => void connectSaved(pairing)}
                onManage={setManagePairing}
                onClearRevoked={confirmClearRevoked}
              />
              {clearedRevoked !== null ? (
                <Text style={styles.hint} testID="connect-cleared-revoked">
                  {t('mobile.addressbook.clearRevokedDone', { n: clearedRevoked })}
                </Text>
              ) : null}

              <View style={styles.divider} />

              <Text style={styles.label}>{t('mobile.pairings.manualTitle')}</Text>
              <Text style={styles.hint}>{t('mobile.pairings.manualHint')}</Text>

              <Text style={styles.label}>{t('connect.field.relayUrl')}</Text>
              <TextInput
                value={relayUrl}
                onChangeText={(value) => {
                  setRelayUrl(value);
                  touch();
                }}
                placeholder={DEFAULT_RELAY_HOST}
                placeholderTextColor={colors.faint}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
                onFocus={() => setFocused('relayUrl')}
                onBlur={() => setFocused(null)}
                style={[styles.input, focused === 'relayUrl' ? styles.inputFocused : null]}
              />
              {lastUsedRelayLabel(relayUrl, lastUsedRelay) ? (
                <View style={styles.targetRow} testID="connect-relay-last-used">
                  <Text style={styles.hint} numberOfLines={2}>
                    {t('mobile.connect.lastUsedRelay', {
                      url: lastUsedRelayLabel(relayUrl, lastUsedRelay) ?? '',
                    })}
                  </Text>
                  <Pressable
                    testID="connect-relay-clear"
                    onPress={() => {
                      const cleared = clearNewCodeRelay();
                      setRelayUrl(cleared.relayUrl);
                      setLastUsedRelay(cleared.lastUsedRelay);
                      touch();
                    }}
                    hitSlop={8}
                    accessibilityRole="button"
                    style={({ pressed }) => [
                      styles.relayClear,
                      pressed ? styles.reconnectPressed : null,
                    ]}
                  >
                    <Text style={styles.targetText}>{t('mobile.connect.clearRelay')}</Text>
                  </Pressable>
                </View>
              ) : null}

              <Text style={styles.label}>{t('mobile.field.codeLabel')}</Text>
              {pairingTarget ? (
                <View style={styles.targetRow} testID="pairing-target">
                  <Text style={styles.targetText} numberOfLines={1}>
                    {t('mobile.pairings.updating', { name: pairingTarget.machine })}
                  </Text>
                  <Pressable
                    onPress={() => setPairingTargetId(null)}
                    hitSlop={8}
                    accessibilityRole="button"
                    accessibilityLabel={t('mobile.pairings.cancelUpdate')}
                  >
                    <Text style={styles.targetCancel}>×</Text>
                  </Pressable>
                </View>
              ) : null}
              <TextInput
                ref={codeRef}
                value={code}
                onChangeText={(value) => {
                  setCode(value.toUpperCase());
                  touch();
                }}
                onFocus={() => setFocused('code')}
                onBlur={() => {
                  setCode((current) => formatRelayCode(current));
                  setFocused(null);
                }}
                placeholder="XXXXX-XXXXX"
                placeholderTextColor={colors.faint}
                autoCapitalize="characters"
                autoCorrect={false}
                maxLength={11}
                style={[
                  styles.input,
                  styles.codeInput,
                  focused === 'code' ? styles.inputFocused : null,
                ]}
              />
              <Text style={styles.hint}>{t('mobile.field.codeHint')}</Text>
              {/* T940 — 这张码是一次性的：手输也能连上（先确认机器，再用探测拿到的
                  重连令牌拨号），连一次之后它才失效。旧文案说「手输会先用掉它，请直接扫」，
                  修复后已经不成立。 */}
              <Text style={styles.notice} testID="connect-scan-note">
                {t('mobile.scan.manualNote')}
              </Text>
              <Text style={styles.notice}>{t('mobile.notice.relay')}</Text>
            </>
          )}

          {error ? <Text style={styles.error}>{error}</Text> : null}

          <Pressable
            onPress={submit}
            disabled={busy}
            style={({ pressed }) => [
              styles.button,
              busy ? styles.buttonBusy : null,
              pressed ? styles.buttonPressed : null,
            ]}
          >
            {busy ? (
              <ActivityIndicator color={colors.onPrimary} />
            ) : (
              <Text style={styles.buttonText}>{t('mobile.connect')}</Text>
            )}
          </Pressable>

          {/* Relay mode dials before it asks: naming the wait keeps the spinner
              from reading as "stuck". Direct/demo connect in one step. */}
          {busy && mode === 'relay' ? (
            <Text style={styles.hint}>
              {scanning
                ? t('mobile.scan.connecting', { machine: scanMachine })
                : t('mobile.confirm.probing')}
            </Text>
          ) : null}

          {reconnectTarget ? (
            <Pressable
              onPress={reconnect}
              disabled={busy}
              testID="connect-reconnect"
              accessibilityRole="button"
              style={({ pressed }) => [
                styles.reconnectButton,
                busy ? styles.buttonBusy : null,
                pressed ? styles.reconnectPressed : null,
              ]}
            >
              <Text style={styles.reconnectText}>{t('action.reconnect')}</Text>
            </Pressable>
          ) : null}
        </View>

        <View style={styles.demoCard}>
          <View style={styles.demoHeader}>
            <Text style={styles.demoTitle}>{t('mobile.demo.cardTitle')}</Text>
            <Text style={styles.demoBadge}>NO SERVICE</Text>
          </View>
          <Text style={styles.demoText}>{t('mobile.demo.cardBody')}</Text>
          <Pressable
            onPress={startDemo}
            disabled={busy}
            style={({ pressed }) => [
              styles.demoButton,
              busy ? styles.buttonBusy : null,
              pressed ? styles.demoButtonPressed : null,
            ]}
          >
            <Text style={styles.demoButtonText}>Try the demo →</Text>
          </Pressable>
        </View>

        <Text style={styles.footer}>{t('mobile.footer')}</Text>
      </ScrollView>

      <PairingSheet
        visible={managePairing !== null}
        pairing={managePairing}
        onClose={() => setManagePairing(null)}
        onRename={(name) => {
          if (managePairing) renamePairing(managePairing.id, name);
        }}
        onUpdateCode={beginUpdate}
        onDelete={() => {
          if (managePairing) removePairing(managePairing.id);
        }}
      />

      {/* T826 — 取景框。分类、去重、只连一次都在 `pairings/scan.ts`（纯函数，
          有测试）；这里只做「相机 → 回调 → 连接」的接线。 */}
      <PairScanner
        visible={scanOpen}
        onClose={() => setScanOpen(false)}
        onPaired={(payload) => void connectScanned(payload)}
        onError={(message) => {
          setScanOpen(false);
          setError(message);
        }}
        onManual={() => {
          setScanOpen(false);
          setTimeout(() => codeRef.current?.focus(), 150);
        }}
      />
    </View>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
  flex: {
    flex: 1,
  },
  content: {
    padding: spacing.xl,
    gap: spacing.lg,
    paddingBottom: spacing.xl * 2,
  },
  hero: {
    marginTop: spacing.xl,
    gap: spacing.xs,
  },
  title: {
    fontSize: 40,
    fontWeight: '800',
    letterSpacing: 0.5,
    color: colors.text,
  },
  subtitle: {
    fontSize: 14,
    color: colors.muted,
  },
  segment: {
    flexDirection: 'row',
    padding: 3,
    borderRadius: radius.md,
    backgroundColor: colors.surface,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.line,
  },
  segmentItem: {
    flex: 1,
    alignItems: 'center',
    paddingVertical: spacing.sm,
    borderRadius: radius.sm,
  },
  segmentActive: {
    backgroundColor: colors.selected,
  },
  segmentText: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.muted,
  },
  segmentTextActive: {
    color: colors.text,
  },
  card: {
    gap: spacing.sm,
    padding: spacing.lg,
    borderRadius: radius.lg,
    backgroundColor: colors.surface,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.line,
  },
  divider: {
    height: StyleSheet.hairlineWidth,
    backgroundColor: colors.line,
    marginVertical: spacing.xs,
  },
  label: {
    marginTop: spacing.xs,
    fontSize: 11,
    fontWeight: '700',
    textTransform: 'uppercase',
    letterSpacing: 0.6,
    color: colors.faint,
  },
  input: {
    paddingHorizontal: spacing.md,
    paddingVertical: 11,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.lineStrong,
    backgroundColor: colors.inlineCodeBg,
    color: colors.text,
    fontSize: 14,
  },
  inputFocused: {
    borderColor: colors.indigo,
  },
  codeInput: {
    fontFamily: mono,
    fontSize: 18,
    letterSpacing: 2,
  },
  targetRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: 8,
    borderRadius: radius.md,
    backgroundColor: colors.inlineCodeBg,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.lineStrong,
  },
  targetText: {
    flex: 1,
    minWidth: 0,
    fontSize: 12,
    fontWeight: '600',
    color: colors.indigoText,
  },
  targetCancel: {
    fontSize: 16,
    lineHeight: 18,
    color: colors.muted,
  },
  relayClear: {
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  hint: {
    fontSize: 11,
    lineHeight: 16,
    color: colors.faint,
  },
  notice: {
    marginTop: spacing.xs,
    padding: spacing.sm,
    borderRadius: radius.sm,
    backgroundColor: colors.surface,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.warn,
    fontSize: 11,
    lineHeight: 16,
    color: colors.warn,
  },
  /** S2b confirm card: the machine, the directory, then the consequence. */
  confirmCard: {
    gap: spacing.xs,
    padding: spacing.lg,
    borderRadius: radius.lg,
    backgroundColor: colors.surface,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.lineStrong,
  },
  confirmTitle: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.muted,
  },
  /** The machine name — the largest thing on the card, read first. */
  confirmMachine: {
    fontSize: 20,
    fontWeight: '700',
    color: colors.text,
  },
  /** The directory the code opens: monospace, breaks anywhere (long paths). */
  confirmScope: {
    fontFamily: mono,
    fontSize: 12,
    lineHeight: 17,
    color: colors.indigoText,
  },
  confirmId: {
    fontFamily: mono,
    fontSize: 11,
    color: colors.faint,
  },
  confirmKnown: {
    marginTop: spacing.sm,
    fontSize: 12,
    lineHeight: 17,
    fontWeight: '600',
    color: colors.text,
  },
  /** Not fine print: this is the access being granted, read before the button. */
  confirmGrant: {
    marginTop: spacing.xs,
    fontSize: 12,
    lineHeight: 18,
    color: colors.muted,
  },
  error: {
    marginTop: spacing.xs,
    fontSize: 12,
    lineHeight: 17,
    color: colors.error,
  },
  button: {
    marginTop: spacing.sm,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 13,
    borderRadius: radius.md,
    backgroundColor: colors.primary,
  },
  buttonBusy: {
    opacity: 0.7,
  },
  buttonPressed: {
    opacity: 0.75,
  },
  buttonText: {
    fontSize: 15,
    fontWeight: '700',
    color: colors.onPrimary,
  },
  /** Low-emphasis shortcut under the primary action: text, not another button. */
  reconnectButton: {
    alignSelf: 'center',
    paddingHorizontal: spacing.md,
    paddingVertical: 8,
    borderRadius: radius.sm,
  },
  reconnectPressed: {
    backgroundColor: colors.selected,
  },
  reconnectText: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.indigoText,
  },
  demoCard: {
    gap: spacing.sm,
    padding: spacing.lg,
    borderRadius: radius.lg,
    backgroundColor: colors.surface,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.lineStrong,
  },
  demoHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  demoTitle: {
    fontSize: 15,
    fontWeight: '700',
    color: colors.text,
  },
  demoBadge: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: radius.sm,
    overflow: 'hidden',
    backgroundColor: colors.selected,
    fontSize: 9,
    fontWeight: '800',
    letterSpacing: 0.5,
    color: colors.muted,
  },
  demoText: {
    fontSize: 11,
    lineHeight: 17,
    color: colors.muted,
  },
  demoButton: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 11,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.lineStrong,
  },
  demoButtonPressed: {
    backgroundColor: colors.selected,
  },
  demoButtonText: {
    fontSize: 14,
    fontWeight: '700',
    color: colors.text,
  },
  /* T826 — 扫码入口：和「连接」同高同形，但排在地址簿上面，因为它是主路径。 */
  scanButton: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 13,
    borderRadius: radius.md,
    backgroundColor: colors.primary,
  },
  footer: {
    textAlign: 'center',
    fontSize: 10,
    color: colors.faint,
  },
  });
