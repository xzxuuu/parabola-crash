import { useEffect, useRef, useState } from "react";
import { mergeRoundHistory } from "./round-history";

export type RoundPhase = "betting" | "live" | "settling" | "revealed" | "refunded";

export type Round = {
  id: string;
  phase: RoundPhase;
  commitment: string;
  startSlot?: string;
  endSlot?: string;
  roundAddress?: string;
  entropySlotHash?: string;
  revealSignature?: string;
  crashMultiplierBps?: number;
  serverSeed?: string;
  revealedAt?: number;
};

export type VaultSnapshot = {
  vaultLamports?: string;
  stakerNavLamports?: string;
  shareSupply?: string;
  totalBetLamports?: string;
  lockedExposureLamports?: string;
  operatorBondLamports?: string;
  slot?: string;
};

type EngineState = {
  status: "ok" | "degraded";
  error?: string;
  round: Round | null;
  serverTime: string;
  currentSlot: string | null;
  multiplierBps: number;
  nextRoundEarliestSlot: string | null;
};

export type ConnectionStatus = "unconfigured" | "connecting" | "live" | "reconnecting" | "offline";

const configuredUrl = process.env.NEXT_PUBLIC_ENGINE_URL?.replace(/\/$/, "") || "";
export const engineUrl = configuredUrl || (process.env.NODE_ENV === "development" ? "http://localhost:8787" : "");

function numeric(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && /^\d+(\.\d+)?$/.test(value)) return Number(value);
  return undefined;
}

function decimalString(value: unknown): string | undefined {
  if (typeof value === "string" && /^\d+$/.test(value)) return value;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return String(value);
  return undefined;
}

function normalizeRound(raw: unknown): Round | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  const phase = value.phase;
  const id = decimalString(value.id);
  const commitment = typeof value.commitment === "string" && /^[0-9a-f]{64}$/i.test(value.commitment)
    ? value.commitment.toLowerCase() : null;
  if (!id || !commitment) return null;
  if (phase !== "betting" && phase !== "live" && phase !== "settling" && phase !== "revealed" && phase !== "refunded") return null;
  return {
    id,
    phase,
    commitment,
    startSlot: decimalString(value.startSlot),
    endSlot: decimalString(value.endSlot),
    roundAddress: typeof value.roundAddress === "string" ? value.roundAddress : undefined,
    entropySlotHash: typeof value.entropySlotHash === "string" ? value.entropySlotHash : undefined,
    revealSignature: typeof value.revealSignature === "string" ? value.revealSignature : undefined,
    crashMultiplierBps: numeric(value.crashMultiplierBps),
    serverSeed: typeof value.serverSeed === "string" ? value.serverSeed : undefined,
    revealedAt: numeric(value.revealedAt),
  };
}

function normalizeVault(raw: unknown): VaultSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  return {
    vaultLamports: decimalString(value.vaultLamports),
    stakerNavLamports: decimalString(value.stakerNavLamports),
    shareSupply: decimalString(value.shareSupply),
    totalBetLamports: decimalString(value.totalBetLamports),
    lockedExposureLamports: decimalString(value.lockedExposureLamports),
    operatorBondLamports: decimalString(value.operatorBondLamports),
    slot: decimalString(value.slot),
  };
}

export function useEngine() {
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>(engineUrl ? "connecting" : "unconfigured");
  const [state, setState] = useState<EngineState | null>(null);
  const [rounds, setRounds] = useState<Round[]>([]);
  const [vault, setVault] = useState<VaultSnapshot | null>(null);
  const [ticks, setTicks] = useState<Array<{ slot: string; bps: number }>>([]);
  const [feedFresh, setFeedFresh] = useState(false);
  const lastSeq = useRef(-1);
  const currentRoundId = useRef<string | null>(null);
  const lastWsUpdateAt = useRef(0);
  const lastUsableStateAt = useRef(0);
  const nextStateRequest = useRef(0);
  const appliedStateRequest = useRef(0);

  useEffect(() => {
    if (!engineUrl) return;
    let disposed = false;
    let socket: WebSocket | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let retry = 0;

    const markUsableState = (status: unknown, slot: unknown) => {
      if (status === "ok" && decimalString(slot)) {
        lastUsableStateAt.current = Date.now();
        setFeedFresh(true);
      } else setFeedFresh(false);
    };

    async function refresh() {
      const startedAt = performance.now();
      const requestId = ++nextStateRequest.current;
      try {
        const [stateResponse, roundsResponse, vaultResponse] = await Promise.all([
          fetch(`${engineUrl}/api/state`, { cache: "no-store" }),
          fetch(`${engineUrl}/api/rounds?limit=20`, { cache: "no-store" }),
          fetch(`${engineUrl}/api/vault`, { cache: "no-store" }),
        ]);
        if (!stateResponse.ok) throw new Error(`Engine returned ${stateResponse.status}`);
        const nextState = (await stateResponse.json()) as EngineState;
        if (disposed) return;
        const round = normalizeRound(nextState.round);
        const staleBehindWs = lastWsUpdateAt.current > startedAt || requestId < appliedStateRequest.current;
        if (!staleBehindWs) {
          appliedStateRequest.current = requestId;
          if (currentRoundId.current !== (round?.id || null)) setTicks([]);
          currentRoundId.current = round?.id || null;
          setState({
            status: nextState.status === "ok" ? "ok" : "degraded",
            error: typeof nextState.error === "string" ? nextState.error : undefined,
            round,
            serverTime: typeof nextState.serverTime === "string" ? nextState.serverTime : new Date().toISOString(),
            currentSlot: decimalString(nextState.currentSlot) || null,
            multiplierBps: numeric(nextState.multiplierBps) || 10_000,
            nextRoundEarliestSlot: decimalString(nextState.nextRoundEarliestSlot) || null,
          });
          markUsableState(nextState.status, nextState.currentSlot);
        }
        if (roundsResponse.ok) {
          const body = (await roundsResponse.json()) as { rounds?: unknown[] };
          if (!disposed) {
            const fetched = (body.rounds || []).map(normalizeRound).filter((r): r is Round => Boolean(r));
            setRounds((current) => mergeRoundHistory(current, fetched));
          }
        }
        if (vaultResponse.ok) {
          const body = (await vaultResponse.json()) as unknown;
          if (!disposed) setVault(normalizeVault(body));
        } else if (!disposed) setVault(null);
      } catch {
        if (!disposed && socket?.readyState !== WebSocket.OPEN && socket?.readyState !== WebSocket.CONNECTING) {
          setConnectionStatus((current) => current === "reconnecting" ? current : "offline");
        }
      }
    }

    // In a betting round the engine emits no curve ticks. Read its cheap local
    // snapshot frequently enough to keep the start-slot deadline current.
    async function refreshStateOnly() {
      const startedAt = performance.now();
      const requestId = ++nextStateRequest.current;
      try {
        const response = await fetch(`${engineUrl}/api/state`, { cache: "no-store" });
        if (!response.ok) throw new Error(`Engine returned ${response.status}`);
        const incoming = await response.json() as EngineState;
        if (disposed || lastWsUpdateAt.current > startedAt || requestId < appliedStateRequest.current) return;
        appliedStateRequest.current = requestId;
        const round = normalizeRound(incoming.round);
        if (currentRoundId.current !== (round?.id || null)) setTicks([]);
        currentRoundId.current = round?.id || null;
        setState({
          status: incoming.status === "ok" ? "ok" : "degraded", round,
          error: typeof incoming.error === "string" ? incoming.error : undefined,
          serverTime: typeof incoming.serverTime === "string" ? incoming.serverTime : new Date().toISOString(),
          currentSlot: decimalString(incoming.currentSlot) || null,
          multiplierBps: numeric(incoming.multiplierBps) || 10_000,
          nextRoundEarliestSlot: decimalString(incoming.nextRoundEarliestSlot) || null,
        });
        markUsableState(incoming.status, incoming.currentSlot);
      } catch { /* The age watchdog disables new bets if every data path stalls. */ }
    }

    function connect() {
      if (disposed) return;
      const wsUrl = `${engineUrl.replace(/^http/, "ws")}/ws`;
      socket = new WebSocket(wsUrl);
      socket.onopen = () => {
        if (disposed) return;
        retry = 0;
        lastSeq.current = -1;
        setConnectionStatus("live");
        setFeedFresh(false);
        void refresh();
      };
      socket.onmessage = (message) => {
        try {
          const event = JSON.parse(message.data) as {
            type?: string;
            seq?: number;
            data?: Record<string, unknown>;
            at?: number;
          };
          if (typeof event.seq === "number") {
            if (event.seq <= lastSeq.current) return;
            lastSeq.current = event.seq;
          }
          lastWsUpdateAt.current = performance.now();
          const data = event.data || {};
          if (event.type === "snapshot" || event.type === "status") {
            const incoming = (data.state || data) as EngineState;
            const round = normalizeRound(incoming.round);
            if (currentRoundId.current !== (round?.id || null)) setTicks([]);
            currentRoundId.current = round?.id || null;
            setState({
              status: incoming.status === "ok" ? "ok" : "degraded",
              error: typeof incoming.error === "string" ? incoming.error : undefined,
              round,
              serverTime: typeof incoming.serverTime === "string" ? incoming.serverTime : new Date().toISOString(),
              currentSlot: decimalString(incoming.currentSlot) || null,
              multiplierBps: numeric(incoming.multiplierBps) || 10_000,
              nextRoundEarliestSlot: decimalString(incoming.nextRoundEarliestSlot) || null,
            });
            markUsableState(incoming.status, incoming.currentSlot);
          } else if (event.type === "round" || event.type === "reveal") {
            const round = normalizeRound(data.round);
            if (!round) return;
            currentRoundId.current = round.id;
            setState((current) => ({
              status: current?.status || "ok",
              error: current?.error,
              round,
              serverTime: new Date().toISOString(),
              currentSlot: current?.currentSlot || null,
              multiplierBps: round.phase === "live" ? current?.multiplierBps || 10_000 : 10_000,
              nextRoundEarliestSlot: current?.nextRoundEarliestSlot || null,
            }));
            if (event.type === "round") setTicks([]);
            if (event.type === "reveal") {
              setRounds((current) => [round, ...current.filter((item) => item.id !== round.id)].slice(0, 20));
              void refresh();
            }
          } else if (event.type === "tick") {
            if (String(data.roundId) !== currentRoundId.current) return;
            const bps = numeric(data.multiplierBps);
            if (bps === undefined) return;
            const slot = decimalString(data.slot);
            if (!slot) return;
            setState((current) => current ? { ...current, multiplierBps: bps, currentSlot: slot, serverTime: new Date().toISOString() } : current);
            markUsableState("ok", slot);
            setTicks((current) => [...current, { slot, bps }].slice(-500));
          }
        } catch {
          // Ignore malformed frames and retain the last verified snapshot.
        }
      };
      socket.onclose = () => {
        if (disposed) return;
        setConnectionStatus("reconnecting");
        setFeedFresh(false);
        timer = setTimeout(connect, Math.min(15_000, 750 * 2 ** retry++));
      };
      socket.onerror = () => socket?.close();
    }

    void refresh();
    connect();
    const poll = setInterval(() => void refresh(), 15_000);
    const statePoll = setInterval(() => void refreshStateOnly(), 2_000);
    const freshnessWatchdog = setInterval(() => {
      if (Date.now() - lastUsableStateAt.current > 5_000) setFeedFresh(false);
    }, 1_000);
    return () => {
      disposed = true;
      clearInterval(poll);
      clearInterval(statePoll);
      clearInterval(freshnessWatchdog);
      if (timer) clearTimeout(timer);
      socket?.close();
    };
  }, []);

  return { connectionStatus, feedFresh, state, rounds, vault, ticks, refresh: async () => {
    if (!engineUrl) return;
    try {
      const response = await fetch(`${engineUrl}/api/vault`, { cache: "no-store" });
      setVault(response.ok ? normalizeVault(await response.json()) : null);
    } catch { setVault(null); }
  } };
}
