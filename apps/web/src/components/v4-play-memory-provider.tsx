"use client";

import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef,
  useSyncExternalStore } from "react";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import type { InMemoryPlaySession } from "@/lib/play-session";
import type { SourceOnlyV4PlayFlow } from "@/lib/v4-play-flow";
import type { SourceOnlyV4UnboundPlayFlow } from "@/lib/v4-unbound-play-flow";
import { InMemoryPlayLifecycle } from "@/lib/in-memory-play-lifecycle";
import { matchesPlayLiveScope } from "@/lib/play-live-scope";

type PlayMemory = InMemoryPlayLifecycle<InMemoryPlaySession,
  SourceOnlyV4PlayFlow | SourceOnlyV4UnboundPlayFlow>;
const Context = createContext<PlayMemory | null>(null);

/** The root layout survives Next route and browser history navigation. Memory
 * remains scoped to this tab; no signing material enters browser storage. */
export function V4PlayMemoryProvider({ children }: {
  children: React.ReactNode;
}) {
  const { connection } = useConnection();
  const { publicKey, connected, wallet } = useWallet();
  const adapter = wallet?.adapter;
  const owner = connected ? publicKey?.toBase58() ?? null : null;
  // A pending signature can resolve while React is replacing this scope.
  // Observe selection identity immediately; speculative changes fail closed.
  const liveScopeRef = useRef({ owner, adapter, connection });
  liveScopeRef.current = { owner, adapter, connection };
  const programId = process.env.NEXT_PUBLIC_PROGRAM_ID?.trim() || "";
  const network = process.env.NEXT_PUBLIC_SOLANA_NETWORK || "devnet";
  const controller = useMemo(() => {
    const rpcEndpoint = connection.rpcEndpoint;
    const expected = { owner, adapter, connection, rpcEndpoint };
    return new InMemoryPlayLifecycle<InMemoryPlaySession,
      SourceOnlyV4PlayFlow | SourceOnlyV4UnboundPlayFlow>({
        owner, programId, network, rpcEndpoint,
      }, () => matchesPlayLiveScope(expected, liveScopeRef.current));
  }, [owner, programId, network, connection, adapter]);

  useLayoutEffect(() => {
    controller.resume();
    return () => controller.dispose();
  }, [controller]);

  useEffect(() => {
    const beforeUnload = (event: BeforeUnloadEvent) => {
      // Also warn when Verify or another route is visible: a reload still
      // destroys the retained delegate and any exact pending flow.
      if (!controller.session.current && !controller.flow.current &&
          !controller.actionLock.current) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", beforeUnload);
    return () => window.removeEventListener("beforeunload", beforeUnload);
  }, [controller]);

  return <Context.Provider value={controller}>{children}</Context.Provider>;
}

export function useV4PlayMemory(): PlayMemory {
  const controller = useContext(Context);
  if (!controller) throw new Error("V4 play memory provider is missing.");
  useSyncExternalStore(controller.subscribe, controller.snapshot,
    controller.snapshot);
  return controller;
}
