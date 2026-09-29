"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { Round } from "@/lib/engine";
import { formatMultiplier } from "@/lib/format";
import { advanceVisualElapsed, curveBpsAtElapsed, estimatedFlightElapsed, measuredSlotMs, nearestScheduledElapsed } from "@/lib/quote-motion";

type Point = { slot: string; bps: number };
type Observation = {
  roundId: string | null;
  slot: string | null;
  elapsed: number;
  bps: number;
  seenAt: number;
  msPerSlot: number;
};

function flightSlots(round: Round | null): number | null {
  if (!round?.startSlot || !round.endSlot) return null;
  try {
    const slots = Number(BigInt(round.endSlot) - BigInt(round.startSlot));
    return Number.isSafeInteger(slots) && slots > 0 ? slots : null;
  } catch { return null; }
}

function elapsedAtObservedSlot(round: Round | null, currentSlot: string | null, totalSlots: number | null): number | null {
  if (!round?.startSlot || !currentSlot || totalSlots === null) return null;
  try {
    const elapsed = Number(BigInt(currentSlot) - BigInt(round.startSlot));
    return Number.isSafeInteger(elapsed) && elapsed >= 0 && elapsed <= totalSlots ? elapsed : null;
  } catch { return null; }
}

export function CrashGraph({
  round,
  multiplierBps,
  ticks,
  connected,
  connecting = false,
  paused = false,
  currentSlot,
  countdown,
}: {
  round: Round | null;
  multiplierBps: number;
  ticks: Point[];
  connected: boolean;
  connecting?: boolean;
  paused?: boolean;
  currentSlot: string | null;
  countdown?: ReactNode;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const drawRef = useRef<() => void>(() => {});
  const [reduceMotion, setReduceMotion] = useState(false);
  const [visualElapsed, setVisualElapsed] = useState(0);
  const [feedDelayed, setFeedDelayed] = useState(false);
  const feedDelayedRef = useRef(false);
  const visualRef = useRef(0);
  const observationRef = useRef<Observation>({ roundId: null, slot: null, elapsed: 0, bps: 10_000, seenAt: 0, msPerSlot: 400 });
  const totalSlots = flightSlots(round);
  const observedElapsed = elapsedAtObservedSlot(round, currentSlot, totalSlots);
  const live = connected && round?.phase === "live";
  const settling = connected && round?.phase === "settling" && totalSlots !== null;
  const liveQuotePending = live && observedElapsed === null;

  useEffect(() => {
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setReduceMotion(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);

  useEffect(() => {
    if (!live || !round || observedElapsed === null || totalSlots === null) {
      observationRef.current = { roundId: null, slot: null, elapsed: 0, bps: 10_000, seenAt: 0, msPerSlot: 400 };
      visualRef.current = 0;
      setVisualElapsed(0);
      feedDelayedRef.current = false;
      setFeedDelayed(false);
      return;
    }
    const now = performance.now();
    const previous = observationRef.current;
    const sameRound = previous.roundId === round.id;
    if (sameRound && previous.slot === currentSlot && previous.bps === multiplierBps && !reduceMotion) return;
    let msPerSlot = sameRound ? previous.msPerSlot : 400;
    if (sameRound && previous.slot && currentSlot && previous.seenAt > 0) {
      const slotsAdvanced = observedElapsed - previous.elapsed;
      if (slotsAdvanced > 0) msPerSlot = measuredSlotMs(msPerSlot, now - previous.seenAt, slotsAdvanced);
    }
    observationRef.current = { roundId: round.id, slot: currentSlot, elapsed: observedElapsed, bps: multiplierBps, seenAt: now, msPerSlot };
    feedDelayedRef.current = false;
    setFeedDelayed(false);
    // Joining or reconnecting midflight should show the current observed slot,
    // not replay the beginning of a round that has already progressed.
    if (reduceMotion || (!sameRound && observedElapsed > 3)) {
      visualRef.current = observedElapsed;
      setVisualElapsed(observedElapsed);
    }
  }, [currentSlot, live, multiplierBps, observedElapsed, reduceMotion, round, totalSlots]);

  useEffect(() => {
    if (!live || totalSlots === null || reduceMotion) return;
    let frame = 0;
    let previousAt = performance.now();
    const animate = (now: number) => {
      const elapsedFrameMs = Math.min(64, Math.max(0, now - previousAt));
      previousAt = now;
      const observation = observationRef.current;
      if (observation.roundId === round?.id && observation.seenAt > 0) {
        // The engine normally publishes roughly every three seconds. Do not
        // label that expected gap as a delayed feed or freeze the curve in it.
        const delayed = now - observation.seenAt > Math.max(5_500, observation.msPerSlot * 12);
        if (feedDelayedRef.current !== delayed) {
          feedDelayedRef.current = delayed;
          setFeedDelayed(delayed);
        }
        const target = estimatedFlightElapsed(observation.elapsed, now - observation.seenAt, observation.msPerSlot, totalSlots);
        const next = Math.min(totalSlots, advanceVisualElapsed(visualRef.current, target, elapsedFrameMs, observation.msPerSlot));
        if (next > visualRef.current + 0.0001) {
          visualRef.current = next;
          setVisualElapsed(next);
        } else if (curveBpsAtElapsed(visualRef.current, totalSlots) >= 25_000) {
          // Keep the restrained spark orbit alive even when a feed stalls.
          drawRef.current();
        }
      }
      frame = requestAnimationFrame(animate);
    };
    frame = requestAnimationFrame(animate);
    return () => cancelAnimationFrame(frame);
  }, [live, reduceMotion, round?.id, totalSlots]);

  const displayBps = curveBpsAtElapsed(settling ? totalSlots : visualElapsed, totalSlots || 0);
  const observedBps = observedElapsed === null || totalSlots === null ? null : curveBpsAtElapsed(observedElapsed, totalSlots);
  const hasEstimate = live && !reduceMotion && observedElapsed !== null && visualElapsed > observedElapsed + 0.003;
  const revealedBps = round?.phase === "revealed" && Number.isFinite(round.crashMultiplierBps) &&
    round.crashMultiplierBps !== undefined && round.crashMultiplierBps >= 10_000
    ? round.crashMultiplierBps : null;
  const revealedElapsed = revealedBps !== null && totalSlots !== null
    ? nearestScheduledElapsed(revealedBps, totalSlots) : null;

  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    const container = canvas?.parentElement;
    if (!canvas || !container) return;
    const { width, height } = container.getBoundingClientRect();
    if (width < 1 || height < 1) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const pixelWidth = Math.round(width * dpr);
    const pixelHeight = Math.round(height * dpr);
    if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
      canvas.width = pixelWidth;
      canvas.height = pixelHeight;
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
    }
    const context = canvas.getContext("2d");
    if (!context) return;
    context.setTransform(dpr, 0, 0, dpr, 0, 0);
    context.clearRect(0, 0, width, height);

    const compact = width < 500;
    const left = compact ? 44 : 57;
    const right = width - (compact ? 16 : 30);
    // The quote curve uses the full vertical stage. Its ceiling must not follow
    // the floating multiplier reading, or every high quote stops below it.
    const top = compact ? 30 : 36;
    const bottom = height - (compact ? 39 : 49);
    const graphWidth = Math.max(1, right - left);
    const graphHeight = Math.max(1, bottom - top);
    const flight = totalSlots || 120;
    const chartElapsed = live ? visualElapsed : settling ? flight : revealedElapsed ?? 0;
    // A zooming flight window gives early growth room to be seen. Both axes
    // retain actual slot and multiplier labels as the window expands.
    const horizon = Math.min(flight, Math.max(12, Math.ceil(chartElapsed * 1.15 + 10)));
    // Scale the plotted quote schedule to the full stage. A revealed crash
    // above the reachable flight stays marked at the top edge instead of
    // shrinking the entire curve below the multiplier readout.
    const ySpan = Math.max(1_500, (curveBpsAtElapsed(horizon, flight) - 10_000) * 1.04);
    const yTopBps = 10_000 + ySpan;
    const xOf = (elapsed: number) => left + Math.min(1, Math.max(0, elapsed / horizon)) * graphWidth;
    const yOf = (elapsed: number) => bottom - Math.min(1, Math.max(0, (curveBpsAtElapsed(elapsed, flight) - 10_000) / ySpan)) * graphHeight;

    context.lineWidth = 1;
    context.strokeStyle = "rgba(183, 148, 216, .16)";
    context.fillStyle = "rgba(191, 171, 217, .74)";
    context.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";
    context.textAlign = "right";
    for (let i = 0; i <= 4; i += 1) {
      const y = top + graphHeight * i / 4;
      context.beginPath();
      context.moveTo(left, y);
      context.lineTo(right, y);
      context.stroke();
      context.fillText(`${((yTopBps - ySpan * i / 4) / 10_000).toFixed(2)}×`, left - 9, y + 4);
    }
    const narrow = width < 300;
    const divisions = narrow ? 2 : compact ? 3 : 4;
    for (let i = 0; i <= divisions; i += 1) {
      const x = left + graphWidth * i / divisions;
      context.beginPath();
      context.moveTo(x, top);
      context.lineTo(x, bottom);
      context.stroke();
      context.textAlign = i === 0 ? "left" : i === divisions ? "right" : "center";
      const slotLabel = Math.round(horizon * i / divisions);
      context.fillText(narrow ? `${slotLabel}` : `${slotLabel} slots`, x, bottom + 24);
    }
    context.textAlign = "right";
    context.fillStyle = "rgba(191, 171, 217, .50)";
    const axisTitle = revealedElapsed !== null
      ? narrow ? `CRASH LEVEL · SLOT ${revealedElapsed}` : `POSTFLIGHT MAP · NEAREST QUOTE SLOT ${revealedElapsed}`
      : narrow ? `FLIGHT · 0–${horizon} SLOTS` : `VISIBLE FLIGHT · 0–${horizon} SLOTS`;
    context.fillText(axisTitle, right, top - 14);

    const trace = (start: number, end: number) => {
      const segments = Math.max(2, Math.ceil((end - start) * 2));
      context.beginPath();
      for (let i = 0; i <= segments; i += 1) {
        const elapsed = start + (end - start) * i / segments;
        if (i === 0) context.moveTo(xOf(elapsed), yOf(elapsed));
        else context.lineTo(xOf(elapsed), yOf(elapsed));
      }
    };

    if (revealedBps !== null && revealedElapsed !== null && totalSlots !== null) {
      // This is a reconstruction after reveal. The postflight entropy did not
      // define a known midflight crash moment, so the X marks a *level* mapped
      // to the closest scheduled quote, not a historical stop time.
      const levelY = bottom - Math.min(1, Math.max(0, (revealedBps - 10_000) / ySpan)) * graphHeight;
      const mappedX = xOf(revealedElapsed);
      const curveY = yOf(revealedElapsed);
      context.save();
      context.setLineDash([4, 7]);
      context.strokeStyle = "rgba(255, 159, 181, .56)";
      context.lineWidth = 1.5;
      context.beginPath();
      context.moveTo(left, levelY);
      context.lineTo(right, levelY);
      context.stroke();
      if (Math.abs(levelY - curveY) > 4) {
        context.beginPath();
        context.moveTo(mappedX, curveY);
        context.lineTo(mappedX, levelY);
        context.stroke();
      }
      context.restore();

      const fill = context.createLinearGradient(0, top, 0, bottom);
      fill.addColorStop(0, "rgba(246, 157, 231, .25)");
      fill.addColorStop(1, "rgba(137, 88, 195, .015)");
      trace(0, revealedElapsed);
      context.lineTo(mappedX, bottom);
      context.lineTo(left, bottom);
      context.closePath();
      context.fillStyle = fill;
      context.fill();
      if (revealedElapsed > 0) {
        trace(0, revealedElapsed);
        context.strokeStyle = "#f3a3e7";
        context.lineWidth = compact ? 3 : 3.5;
        context.lineJoin = "round";
        context.shadowColor = "#e878da";
        context.shadowBlur = 15;
        context.stroke();
        context.shadowBlur = 0;
      }
      context.beginPath();
      context.arc(mappedX, curveY, 4, 0, Math.PI * 2);
      context.fillStyle = "#f9b3ef";
      context.fill();
      context.beginPath();
      context.arc(mappedX, levelY, 10, 0, Math.PI * 2);
      context.fillStyle = "#211425";
      context.strokeStyle = "#ff9fb5";
      context.lineWidth = 2;
      context.shadowColor = "#ff9fb5";
      context.shadowBlur = 18;
      context.fill();
      context.stroke();
      context.shadowBlur = 0;
      context.beginPath();
      context.moveTo(mappedX - 4, levelY - 4);
      context.lineTo(mappedX + 4, levelY + 4);
      context.moveTo(mappedX + 4, levelY - 4);
      context.lineTo(mappedX - 4, levelY + 4);
      context.strokeStyle = "#ffbccb";
      context.lineWidth = 1.7;
      context.stroke();
      context.font = "700 10px ui-monospace, SFMono-Regular, Menlo, monospace";
      context.textAlign = mappedX > (left + right) / 2 ? "right" : "left";
      context.fillStyle = "#ffc5d1";
      context.fillText(revealedBps > curveBpsAtElapsed(flight, flight) ? "LEVEL ABOVE FLIGHT" : "REVEALED LEVEL", mappedX + (mappedX > (left + right) / 2 ? -15 : 15), levelY < top + 34 ? levelY + 26 : levelY - 15);
      return;
    }

    if ((!live && !settling) || totalSlots === null || (live && observedElapsed === null)) return;
    const visual = settling ? flight : Math.max(0, Math.min(flight, visualElapsed));
    const solidEnd = settling ? flight : Math.min(visual, observedElapsed!);

    const fill = context.createLinearGradient(0, top, 0, bottom);
    fill.addColorStop(0, "rgba(246, 157, 231, .26)");
    fill.addColorStop(1, "rgba(137, 88, 195, .015)");
    trace(0, visual);
    context.lineTo(xOf(visual), bottom);
    context.lineTo(left, bottom);
    context.closePath();
    context.fillStyle = fill;
    context.fill();

    if (solidEnd > 0) {
      trace(0, solidEnd);
      context.strokeStyle = "#f3a3e7";
      context.lineWidth = compact ? 3 : 3.5;
      context.lineJoin = "round";
      context.shadowColor = "#e878da";
      context.shadowBlur = displayBps >= 25_000 ? 23 : 13;
      context.stroke();
      context.shadowBlur = 0;
    }

    if (live && observedElapsed !== null && visual > observedElapsed + 0.003 && !reduceMotion) {
      trace(observedElapsed, visual);
      context.setLineDash([5, 7]);
      context.strokeStyle = "#8ce8f3";
      context.lineWidth = 2.5;
      context.shadowColor = "#8ce8f3";
      context.shadowBlur = 12;
      context.stroke();
      context.shadowBlur = 0;
      context.setLineDash([]);
    }

    // Each small hollow marker is a quote the engine actually observed.
    for (const tick of ticks.slice(-12)) {
      try {
        const elapsed = Number(BigInt(tick.slot) - BigInt(round!.startSlot!));
        if (elapsed < 0 || elapsed > solidEnd || elapsed > horizon) continue;
        context.beginPath();
        context.arc(xOf(elapsed), yOf(elapsed), compact ? 2.5 : 3, 0, Math.PI * 2);
        context.fillStyle = "#151222";
        context.fill();
        context.strokeStyle = "#f6c0ec";
        context.lineWidth = 1.5;
        context.stroke();
      } catch { /* Ignore a malformed advisory tick. */ }
    }

    const tipX = xOf(visual);
    const tipY = yOf(visual);
    const intensity = Math.min(1, Math.max(0, (displayBps / 10_000 - 2.4) / 3.2));
    if (intensity > 0 && !reduceMotion) {
      const now = performance.now() / 1000;
      const particles = Math.round(4 + intensity * 8);
      for (let i = 0; i < particles; i += 1) {
        const angle = i * 2.39996 + now * (i % 2 ? 0.52 : -0.38);
        const radius = 15 + intensity * 24 + Math.sin(now * 2.4 + i * 1.7) * 5;
        const x = tipX + Math.cos(angle) * radius;
        const y = tipY + Math.sin(angle) * radius;
        context.beginPath();
        context.moveTo(x, y);
        context.lineTo(x + Math.cos(angle) * (3 + intensity * 4), y + Math.sin(angle) * (3 + intensity * 4));
        context.strokeStyle = i % 3 === 0 ? `rgba(140, 232, 243, ${0.28 + intensity * 0.48})` : `rgba(249, 179, 239, ${0.22 + intensity * 0.4})`;
        context.lineWidth = 1 + intensity;
        context.stroke();
      }
    }
    context.beginPath();
    context.arc(tipX, tipY, compact ? 5 : 6, 0, Math.PI * 2);
    context.fillStyle = hasEstimate ? "#8ce8f3" : "#f9b3ef";
    context.shadowColor = hasEstimate ? "#8ce8f3" : "#f9b3ef";
    context.shadowBlur = 18 + intensity * 18;
    context.fill();
    context.shadowBlur = 0;
  }, [displayBps, hasEstimate, live, observedElapsed, reduceMotion, revealedBps, revealedElapsed, round, settling, ticks, totalSlots, visualElapsed]);

  drawRef.current = draw;
  useEffect(() => { draw(); }, [draw]);
  useEffect(() => {
    const container = canvasRef.current?.parentElement;
    if (!container) return;
    const observer = new ResizeObserver(() => drawRef.current());
    observer.observe(container);
    return () => observer.disconnect();
  }, []);

  const phaseLabel = paused
    ? round?.phase === "refunded" ? "REFUNDED" : "PAUSED"
    : !connected
    ? connecting ? "CONNECTING" : "OFFLINE"
    : !round
      ? "NEXT ROUND"
      : round.phase === "betting"
        ? "BETTING CLOSES IN"
        : round.phase === "live"
          ? "LIVE"
          : round.phase === "settling"
            ? "SETTLING"
            : round.phase === "refunded"
              ? "REFUNDED · NEXT ROUND"
              : "REVEALED";
  const graphDescription = paused
    ? null
    : round?.phase === "revealed"
    ? <>Next round {countdown ?? "pending"}</>
    : live && feedDelayed
      ? "Feed delayed · visual estimate held near the last observed slot"
      : round?.phase === "settling"
        ? "Awaiting on-chain result"
        : null;

  return (
    <div className={`graph-wrap ${live ? "graph-live" : ""} ${settling ? "graph-settling" : ""} ${round?.phase === "revealed" ? "graph-revealed" : ""} ${live && displayBps >= 25_000 ? "graph-elevated" : ""} ${live && displayBps >= 40_000 ? "graph-surge" : ""}`}>
      <canvas ref={canvasRef} aria-hidden="true" />
      <div className="graph-center">
        <div className="graph-phase" role="status" aria-atomic="true"><span className="tiny-pulse" aria-hidden="true" />{phaseLabel}</div>
        {(live || settling) && <div className="graph-estimate-label">{settling ? "SCHEDULED QUOTE · RESULT SEALED" : liveQuotePending ? "WAITING FOR CHAIN SLOT" : reduceMotion ? "OBSERVED SCHEDULE" : "VISUAL ESTIMATE"}</div>}
        <output className="graph-multiplier" aria-label={paused ? "Next round paused" : liveQuotePending ? "Waiting for a current observed slot before showing a live quote" : live ? "Visual multiplier estimate; on-chain execution slot determines the actual quote" : settling ? "Final scheduled quote; crash result still sealed" : round?.phase === "revealed" ? "Revealed crash result" : round?.phase === "betting" ? "Estimated time until betting closes" : "Estimated time until next round"} aria-live="off">
          {live ? liveQuotePending ? "SYNCING" : formatMultiplier(displayBps, 4) : settling ? formatMultiplier(displayBps, 4) : round?.phase === "revealed" ? formatMultiplier(round.crashMultiplierBps, 4) : countdown ?? "—"}
        </output>
        {live && observedBps !== null && <div className="graph-observed"><span>OBSERVED SLOT {currentSlot}</span><strong>{formatMultiplier(observedBps, 4)}</strong></div>}
        {graphDescription && <div className="graph-description">{graphDescription}</div>}
      </div>
    </div>
  );
}
