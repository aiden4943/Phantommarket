import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  FlaskConical,
  Lock,
  TrendingDown,
  TrendingUp,
  Users,
  X,
} from 'lucide-react';
import { collection, limit, onSnapshot, query } from 'firebase/firestore';
import { Link, useNavigate } from 'react-router-dom';
import { useAuth } from '../hooks/useAuth';
import { closeExpiredSignal } from '../lib/actions/communityActions';
import { enterSignalTrade } from '../lib/actions/tradeActions';
import { db } from '../lib/firebase';
import { handleFirestoreError, OperationType } from '../lib/firestoreErrors';
import { formatSignedUsd, formatUsd } from '../lib/format';
import {
  computeRequiredBalanceUsd,
  computeSignalSettlement,
  formatCountdown,
  getSignalCreatedAtMs,
  getSignalExpiresAtMs,
  isSignalExpired,
} from '../lib/signalScenario';
import type { SignalData, SignalParticipant } from '../types';
import { useToast } from './Toast';

interface SignalCardProps {
  signal: SignalData;
  participant?: SignalParticipant | null;
  compact?: boolean;
  isAdminView?: boolean;
  onJoined?: () => void;
}

export const SignalCard: React.FC<SignalCardProps> = ({
  signal,
  participant,
  compact = false,
  isAdminView = false,
  onJoined,
}) => {
  const { wallet, isSiteAdmin, memberships, settings } = useAuth();
  const { showToast } = useToast();
  const navigate = useNavigate();

  const [nowMs, setNowMs] = useState(() => Date.now());
  const [showConfirm, setShowConfirm] = useState(false);
  const [showParticipantsModal, setShowParticipantsModal] = useState(false);
  const [participantsList, setParticipantsList] = useState<SignalParticipant[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [leverage, setLeverage] = useState(Number(signal.leverage || 10));
  const autoClosedRef = useRef(false);

  const canInspectParticipants = Boolean(
    isAdminView ||
      isSiteAdmin ||
      (memberships[signal.communityId]?.status === 'approved' &&
        memberships[signal.communityId]?.role === 'admin')
  );

  const expiresAtMs = useMemo(() => getSignalExpiresAtMs(signal), [signal]);
  const createdAtMs = useMemo(() => getSignalCreatedAtMs(signal), [signal]);
  const totalDurationMs = Math.max(1000, expiresAtMs - createdAtMs);
  const remainingMs = Math.max(0, expiresAtMs - nowMs);
  const closed = isSignalExpired(signal, nowMs);
  const progressPct = closed ? 0 : Math.min(100, Math.max(0, (remainingMs / totalDurationMs) * 100));

  const requiredUnits = Number(signal.requiredUnits || 1);
  const requiredBalanceUsd = useMemo(
    () =>
      Number(
        signal.requiredBalanceUsd || computeRequiredBalanceUsd(requiredUnits, Number(signal.entry || 0))
      ),
    [signal.requiredBalanceUsd, requiredUnits, signal.entry]
  );

  const minTradeAmount = Number(settings.minTradeAmount);
  const maxTradeAmount = Number(settings.maxTradeAmount);
  const outOfTradeLimits = requiredBalanceUsd < minTradeAmount || requiredBalanceUsd > maxTradeAmount;

  const mainBalance = Number(wallet?.mainBalance ?? 0);
  const insufficientBalance = mainBalance < requiredBalanceUsd;

  const outcome = signal.scenarioOutcome === 'loss' ? 'loss' : 'profit';
  const scenarioPct = Number(signal.scenarioPct ?? 20);
  const projectedSettlement = useMemo(
    () =>
      computeSignalSettlement({
        stakeUsd: requiredBalanceUsd,
        scenarioOutcome: outcome,
        scenarioPct,
      }),
    [requiredBalanceUsd, outcome, scenarioPct]
  );

  useEffect(() => {
    setLeverage(Number(signal.leverage || 10));
  }, [signal.leverage]);

  useEffect(() => {
    if (signal.status === 'closed') return;
    const id = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(id);
  }, [signal.status]);

  useEffect(() => {
    if (remainingMs <= 0 && signal.status === 'active' && !autoClosedRef.current) {
      autoClosedRef.current = true;
      void closeExpiredSignal(signal.id);
    }
  }, [remainingMs, signal.status, signal.id]);

  useEffect(() => {
    if (!canInspectParticipants || !showParticipantsModal) {
      setParticipantsList([]);
      return;
    }
    const unsub = onSnapshot(
      query(collection(db, 'signals', signal.id, 'participants'), limit(100)),
      (snap) => {
        setParticipantsList(snap.docs.map((d) => d.data() as SignalParticipant));
      },
      (err) => handleFirestoreError(err, OperationType.LIST, `signals/${signal.id}/participants`)
    );
    return unsub;
  }, [canInspectParticipants, showParticipantsModal, signal.id]);

  const handleConfirmEntry = async () => {
    if (submitting || closed || participant || insufficientBalance) return;
    if (outOfTradeLimits) {
      showToast(
        `Signal stake (${formatUsd(requiredBalanceUsd)}) must be between ${formatUsd(minTradeAmount)} and ${formatUsd(maxTradeAmount)}.`,
        'error'
      );
      return;
    }
    setSubmitting(true);
    try {
      await enterSignalTrade({ signalId: signal.id, leverage });
      showToast(
        `Joined ${signal.pair} training signal ($${requiredBalanceUsd.toFixed(2)} staked from Main Balance).`,
        'success'
      );
      setShowConfirm(false);
      onJoined?.();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to enter signal.', 'error');
    } finally {
      setSubmitting(false);
    }
  };

  const finalPnl = participant
    ? participant.settled
      ? Number(participant.pnl || 0)
      : projectedSettlement.pnl
    : projectedSettlement.pnl;

  const returnedAfterLoss = participant
    ? Math.max(0, Number((Number(participant.stakeUsd || 0) + finalPnl).toFixed(2)))
    : 0;

  return (
    <>
      <div
        className={`rounded-2xl bg-[#14141B] border ${
          closed ? 'border-[#23232F] opacity-90' : 'border-[#AB9FF2]/35'
        } ${compact ? 'p-3.5 space-y-2.5' : 'p-5 space-y-3.5'} flex flex-col justify-between`}
      >
        <div className="space-y-2.5">
          {/* Top badges: Training scenario + live countdown / Closed */}
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-[#AB9FF2]/12 border border-[#AB9FF2]/25 text-[10px] font-semibold text-[#AB9FF2]">
              <FlaskConical className="w-3 h-3" />
              <span>Training scenario</span>
            </span>

            {closed ? (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-zinc-800 border border-[#23232F] text-[10px] font-bold text-zinc-400">
                <Lock className="w-3 h-3" />
                <span>Closed</span>
              </span>
            ) : (
              <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-lg bg-[#22C55E]/15 border border-[#22C55E]/30 text-[11px] font-bold font-mono-tabular text-[#22C55E]">
                <Clock className="w-3 h-3" />
                <span>{formatCountdown(remainingMs)}</span>
              </span>
            )}
          </div>

          {/* Pair & direction */}
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="text-sm sm:text-base font-bold text-white truncate">{signal.pair}</div>
              <div className="text-[11px] text-zinc-400 truncate">
                {signal.communityName || 'Desk'} · @{signal.authorUsername}
              </div>
            </div>
            <div className="text-right shrink-0">
              <span
                className={`inline-flex items-center gap-1 text-xs font-bold font-mono-tabular ${
                  signal.direction === 'buy' ? 'text-[#22C55E]' : 'text-[#EF4444]'
                }`}
              >
                {signal.direction === 'buy' ? (
                  <TrendingUp className="w-3.5 h-3.5" />
                ) : (
                  <TrendingDown className="w-3.5 h-3.5" />
                )}
                <span>
                  {signal.direction.toUpperCase()} {signal.leverage}x
                </span>
              </span>
              {canInspectParticipants && (
                <button
                  type="button"
                  onClick={() => setShowParticipantsModal(true)}
                  className="text-[10px] text-[#AB9FF2] hover:underline flex items-center justify-end gap-1 mt-0.5 font-mono-tabular ml-auto"
                >
                  <Users className="w-3 h-3" />
                  <span>{signal.participantsCount || 0} joined</span>
                </button>
              )}
            </div>
          </div>

          {/* Countdown bar */}
          <div className="h-1.5 w-full rounded-full bg-[#1C1C26] overflow-hidden">
            <div
              className={`h-full transition-all duration-1000 ${
                closed ? 'bg-zinc-700' : remainingMs < 60_000 ? 'bg-amber-400' : 'bg-[#AB9FF2]'
              }`}
              style={{ width: `${progressPct}%` }}
            />
          </div>

          {/* Entry / TP / SL */}
          <div className="grid grid-cols-3 gap-2 rounded-xl bg-[#1C1C26] p-2.5 text-xs font-mono-tabular">
            <div>
              <span className="text-[10px] text-zinc-500 block">Entry</span>
              <span className="text-white font-semibold">${signal.entry}</span>
            </div>
            <div>
              <span className="text-[10px] text-zinc-500 block">Target</span>
              <span className="text-[#22C55E] font-semibold">${signal.takeProfit}</span>
            </div>
            <div>
              <span className="text-[10px] text-zinc-500 block">Stop</span>
              <span className="text-[#EF4444] font-semibold">${signal.stopLoss}</span>
            </div>
          </div>

          {/* Expected result & Required stake box */}
          <div className="rounded-xl bg-[#0E0E14] border border-[#23232F] px-3 py-2 space-y-1.5 text-xs">
            <div className="flex items-center justify-between gap-2">
              <div>
                <span className="text-zinc-400 block text-[11px]">Required Main Balance</span>
                <span className="font-mono-tabular font-semibold text-zinc-200">
                  {requiredUnits} units × ${signal.entry} ={' '}
                  <span className="text-white font-bold">{formatUsd(requiredBalanceUsd)}</span>
                </span>
              </div>
              <div className="text-right shrink-0">
                <span className="text-[10px] text-zinc-500 block">Duration</span>
                <span className="font-mono-tabular text-zinc-300 font-semibold">
                  {signal.durationMinutes || 15}m
                </span>
              </div>
            </div>
            <div className="flex items-center justify-between gap-2 pt-1 border-t border-[#23232F]/70 text-[11px]">
              <span className="text-zinc-400">
                Expected result:{' '}
                <strong
                  className={`font-mono-tabular ${
                    outcome === 'profit' ? 'text-[#22C55E]' : 'text-[#EF4444]'
                  }`}
                >
                  {outcome === 'profit' ? '+' : '-'}
                  {scenarioPct}%
                </strong>{' '}
                of your stake
              </span>
            </div>
            <div className="text-[10px] text-zinc-500 font-mono-tabular">
              Limits: {formatUsd(minTradeAmount)} – {formatUsd(maxTradeAmount)}
            </div>
          </div>

          {signal.note && <p className="text-xs text-zinc-300 leading-relaxed">{signal.note}</p>}
        </div>

        {/* Action & participant state */}
        <div className="space-y-2 pt-1">
          {participant ? (
            <div
              className={`rounded-xl border px-3 py-2.5 text-xs flex items-center justify-between gap-2 ${
                closed || participant.settled
                  ? finalPnl >= 0
                    ? 'bg-[#22C55E]/10 border-[#22C55E]/30 text-[#22C55E]'
                    : 'bg-[#EF4444]/10 border-[#EF4444]/30 text-[#EF4444]'
                  : 'bg-[#AB9FF2]/10 border-[#AB9FF2]/30 text-[#AB9FF2]'
              }`}
            >
              <div className="flex items-center gap-2 min-w-0">
                <CheckCircle2 className="w-4 h-4 shrink-0" />
                <div className="min-w-0">
                  {closed || participant.settled ? (
                    <>
                      <div className="font-bold">
                        Final Result: {finalPnl >= 0 ? '+' : '-'}
                        {formatUsd(Math.abs(finalPnl))}
                      </div>
                      <div className="text-[11px] opacity-80">
                        {finalPnl >= 0
                          ? 'Settled to Trade Profit Balance'
                          : `${formatUsd(returnedAfterLoss)} returned to Main Balance`}
                      </div>
                    </>
                  ) : (
                    <>
                      <div className="font-bold">
                        Joined ({formatUsd(participant.stakeUsd)} staked)
                      </div>
                      <div className="text-[11px] opacity-80">Auto-settles when timer ends</div>
                    </>
                  )}
                </div>
              </div>
              <button
                type="button"
                onClick={() => navigate(`/trade?signalId=${signal.id}`)}
                className="px-2.5 py-1.5 rounded-lg bg-[#14141B] text-white text-[11px] font-semibold border border-[#23232F] shrink-0"
              >
                Chart
              </button>
            </div>
          ) : closed ? (
            <div className="space-y-1.5">
              <div className="rounded-xl bg-[#1C1C26] border border-[#23232F] px-3 py-2 text-[11px] text-zinc-400 flex items-center justify-between gap-2">
                <span>Signal closed · Wait for the next signal</span>
                <span className="font-bold text-zinc-300">Closed</span>
              </div>
              <button
                type="button"
                disabled
                className="w-full min-h-[40px] rounded-xl bg-[#1C1C26] text-zinc-500 text-xs font-bold cursor-not-allowed"
              >
                Closed
              </button>
            </div>
          ) : (
            <div className="space-y-2">
              {outOfTradeLimits && (
                <div className="rounded-xl bg-red-500/10 border border-red-500/25 px-3 py-2 text-[11px] text-red-300 flex items-center gap-1.5">
                  <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                  <span>
                    Stake {formatUsd(requiredBalanceUsd)} is outside trade limits ({formatUsd(minTradeAmount)} – {formatUsd(maxTradeAmount)}).
                  </span>
                </div>
              )}

              {insufficientBalance && (
                <div className="rounded-xl bg-amber-500/10 border border-amber-500/25 px-3 py-2 text-[11px] text-amber-200 flex items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5">
                    <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                    <span>
                      Need {formatUsd(requiredBalanceUsd)} in Main Balance (have{' '}
                      {formatUsd(mainBalance)}). Profit Balance cannot open trades.
                    </span>
                  </span>
                  <Link
                    to="/wallet?tab=deposit"
                    className="font-bold text-[#AB9FF2] underline shrink-0"
                  >
                    Top up
                  </Link>
                </div>
              )}

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={insufficientBalance || outOfTradeLimits}
                  onClick={() => setShowConfirm(true)}
                  className="flex-1 min-h-[42px] rounded-xl bg-[#AB9FF2] hover:bg-[#9687EB] disabled:bg-[#1C1C26] disabled:text-zinc-500 text-[#0B0B0F] text-xs font-bold transition-colors"
                >
                  {outOfTradeLimits
                    ? 'Outside Trade Limits'
                    : insufficientBalance
                      ? 'Main Balance Too Low'
                      : 'Trade this signal'}
                </button>
                <button
                  type="button"
                  onClick={() => navigate(`/trade?signalId=${signal.id}`)}
                  className="min-h-[42px] px-3.5 rounded-xl bg-[#1C1C26] border border-[#23232F] hover:border-[#AB9FF2]/50 text-xs font-semibold text-zinc-200"
                >
                  Chart
                </button>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Entry confirmation modal */}
      {showConfirm && (
        <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4">
          <div className="w-full sm:max-w-md rounded-t-3xl sm:rounded-3xl bg-[#14141B] border border-[#23232F] p-5 space-y-4">
            <div className="flex items-center justify-between">
              <div>
                <span className="text-[11px] text-[#AB9FF2] font-semibold">
                  Training scenario · Virtual funds
                </span>
                <h3 className="text-lg font-bold text-white">Confirm Signal Entry</h3>
              </div>
              <button
                type="button"
                onClick={() => setShowConfirm(false)}
                className="min-h-[36px] min-w-[36px] flex items-center justify-center rounded-xl bg-[#1C1C26] text-zinc-400"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="rounded-2xl bg-[#1C1C26] p-3.5 space-y-2 text-xs">
              <div className="flex justify-between">
                <span className="text-zinc-400">Pair &amp; Side</span>
                <span
                  className={`font-bold ${
                    signal.direction === 'buy' ? 'text-[#22C55E]' : 'text-[#EF4444]'
                  }`}
                >
                  {signal.pair} · {signal.direction.toUpperCase()}
                </span>
              </div>
              <div className="flex justify-between font-mono-tabular">
                <span className="text-zinc-400">Entry Price</span>
                <span className="text-white font-semibold">${signal.entry}</span>
              </div>
              <div className="flex justify-between font-mono-tabular">
                <span className="text-zinc-400">Time Remaining</span>
                <span className="text-[#22C55E] font-bold">{formatCountdown(remainingMs)}</span>
              </div>
              <div className="flex justify-between font-mono-tabular">
                <span className="text-zinc-400">Required Main Balance</span>
                <span className="text-white font-bold">
                  {requiredUnits} × ${signal.entry} = {formatUsd(requiredBalanceUsd)}
                </span>
              </div>
              <div className="flex justify-between font-mono-tabular">
                <span className="text-zinc-400">Expected result</span>
                <span
                  className={`font-bold ${
                    outcome === 'profit' ? 'text-[#22C55E]' : 'text-[#EF4444]'
                  }`}
                >
                  {outcome === 'profit' ? '+' : '-'}
                  {scenarioPct}% of stake ({formatSignedUsd(projectedSettlement.pnl)})
                </span>
              </div>
              <div className="flex justify-between font-mono-tabular">
                <span className="text-zinc-400">Final payout</span>
                <span className="text-white font-semibold">
                  {formatUsd(projectedSettlement.finalPayout)}
                </span>
              </div>
              <div className="flex justify-between font-mono-tabular">
                <span className="text-zinc-400">Available Main Balance</span>
                <span className="text-zinc-200 font-semibold">{formatUsd(mainBalance)}</span>
              </div>
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-xs">
                <span className="text-zinc-400">Leverage</span>
                <span className="font-mono-tabular font-bold text-[#AB9FF2]">{leverage}x</span>
              </div>
              <div className="grid grid-cols-4 gap-1.5">
                {[5, 10, 20, 50].map((lev) => (
                  <button
                    key={lev}
                    type="button"
                    onClick={() => setLeverage(lev)}
                    className={`min-h-[34px] rounded-xl text-xs font-mono-tabular font-semibold ${
                      leverage === lev
                        ? 'bg-[#AB9FF2] text-[#0B0B0F]'
                        : 'bg-[#1C1C26] text-zinc-300 border border-[#23232F]'
                    }`}
                  >
                    {lev}x
                  </button>
                ))}
              </div>
            </div>

            <p className="text-[11px] text-zinc-400 leading-relaxed">
              Stake is deducted from your <strong className="text-zinc-200">Main Balance only</strong>{' '}
              (limits: {formatUsd(minTradeAmount)} – {formatUsd(maxTradeAmount)}). Leverage does not
              change the result percentage. When the countdown ends, profit settles to Trade Profit
              Balance or loss is deducted from your stake.
            </p>

            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setShowConfirm(false)}
                className="flex-1 min-h-[44px] rounded-2xl bg-[#1C1C26] text-xs font-semibold text-zinc-300"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={submitting || closed || insufficientBalance || outOfTradeLimits}
                onClick={() => void handleConfirmEntry()}
                className="flex-1 min-h-[44px] rounded-2xl bg-[#AB9FF2] hover:bg-[#9687EB] text-[#0B0B0F] text-xs font-bold disabled:opacity-50"
              >
                {submitting ? 'Entering...' : `Stake ${formatUsd(requiredBalanceUsd)}`}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Admin / Room Admin Participants Modal */}
      {canInspectParticipants && showParticipantsModal && (
        <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4">
          <div className="w-full sm:max-w-md rounded-t-3xl sm:rounded-3xl bg-[#14141B] border border-[#23232F] p-5 space-y-4 max-h-[82dvh] flex flex-col">
            <div className="flex items-center justify-between shrink-0">
              <div>
                <h3 className="text-base font-bold text-white">Signal Participants</h3>
                <p className="text-xs text-zinc-400">
                  {signal.pair} · {signal.participantsCount || participantsList.length} joined
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowParticipantsModal(false)}
                className="p-2 rounded-xl bg-[#1C1C26] text-zinc-400"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="overflow-y-auto space-y-2 flex-1 pr-0.5">
              {participantsList.length === 0 ? (
                <div className="text-center py-8 text-xs text-zinc-400">
                  No traders have joined this signal yet.
                </div>
              ) : (
                participantsList.map((pt) => (
                  <div
                    key={pt.uid}
                    className="rounded-2xl bg-[#1C1C26] px-3.5 py-2.5 flex items-center justify-between gap-2 text-xs"
                  >
                    <div>
                      <div className="font-semibold text-white">@{pt.username}</div>
                      <div className="text-[11px] font-mono-tabular text-zinc-400">
                        Stake {formatUsd(pt.stakeUsd)} · {pt.settled ? 'Settled' : 'Active'}
                      </div>
                    </div>
                    <div
                      className={`font-bold font-mono-tabular ${
                        pt.settled
                          ? pt.pnl >= 0
                            ? 'text-[#22C55E]'
                            : 'text-[#EF4444]'
                          : 'text-[#AB9FF2]'
                      }`}
                    >
                      {pt.settled ? formatSignedUsd(pt.pnl) : 'Pending'}
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
};
