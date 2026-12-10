'use client';

// A call's recording on the customer page (module 015). Play asks the
// server for a five-minute signed link, which logs the play and refuses
// (409) a recording held until the notice is confirmed, erased, or
// deleted under the retention period since the page loaded; the 409's
// `code` says which (refusalView). The audio then plays in this
// element. A team leader and up can also download it (Download): the
// route logs a download and signs a five-minute link for it, refused
// (403) below a leader and on the same 409s. An owner or admin can
// place or lift a legal hold (migration 093), with a reason: a held
// recording outlives the retention period and blocks erasure. A
// recording held for the notice still exists, so its box keeps the
// legal hold controls; a hold refused because the audio is gone
// (deleted under the period, erased, not stored) shows that state
// instead (noAudioView). Lifting the hold
// of a recording already past the period deletes it on the next cron
// run: the route refuses that (409 past_retention) until the warning
// shown here is confirmed (confirmDelete).
//
// The Calls list mounts this when its row's Play is pressed, with
// `autoStart`: that press is the Play, so the player asks for its link
// once, as soon as its audio element exists. The customer page leaves
// it off, so nothing is fetched there until this player's own Play.
//
// The bar, its keys and back / forward 10 s move to any moment. A link
// lasts 300 s, so after a long pause a seek only remembers the place and
// Play signs a new link and starts there; playing on a stale link, a
// seek signs first (recordingSeekStep). An error mid-listen signs again
// and goes on from the last position (recordingErrorStep).

import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import {
  Check,
  Download,
  Loader2,
  Paperclip,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  Scale,
} from 'lucide-react';

import { CallTranscript } from '@/components/contacts/call-transcript';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { useAuth } from '@/hooks/use-auth';
import {
  canDownloadRecording,
  canPlaceLegalHold,
  hasMinRole,
} from '@/lib/auth/roles';
import { reasonOk } from '@/lib/chat/admin-tools';
import { seekFraction } from '@/lib/media/voice-waveform';
import {
  applyRecordingSpeed,
  needsRecordingLink,
  noAudioView,
  playerClock,
  RECORDING_SKIP_SECONDS,
  RECORDING_SPEEDS,
  recordingErrorStep,
  recordingSeekStep,
  recordingSpeed,
  recordingView,
  refusalView,
  seekKeyTarget,
  seekTargetFromFraction,
  skipTarget,
  type RecordingSpeed,
  type RecordingView,
  type TimelineCall,
} from '@/lib/pbx/timeline';

const NOTE: Record<Exclude<RecordingView, 'player'>, string> = {
  held: 'recordingHeld',
  erased: 'recordingErased',
  pending: 'recordingPending',
  notStored: 'recordingNotStored',
  expired: 'recordingExpired',
};

const post = (url: string, body: unknown) =>
  fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

export function RecordingPlayer({
  call,
  dealId,
  autoStart = false,
  showTranscript = true,
}: {
  call: TimelineCall;
  dealId: string | null;
  /** Start playing on mount: the press that mounted it was the Play. */
  autoStart?: boolean;
  /**
   * The transcript and its panels under the player. Agent reviews (412)
   * turn it off: the review has its own analysis.
   */
  showTranscript?: boolean;
}) {
  const t = useTranslations('CustomerTimeline');
  const audio = useRef<HTMLAudioElement | null>(null);
  // The last element mounted, kept past the ref's null so closing the
  // player can silence it; `mounted` lets a press that is still waiting
  // on the link see that the player is gone.
  const lastAudio = useRef<HTMLAudioElement | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      const el = lastAudio.current;
      if (!el) return;
      // Removing the element pauses it, but a press finishing later
      // would play it detached; no link outlives the player.
      el.pause();
      el.removeAttribute('src');
      el.load();
    };
  }, []);
  const autoStarted = useRef(false);
  // What a 409 said the recording is now; null: not refused.
  const [refused, setRefused] = useState<RecordingView | null>(null);
  // When the audio's current link was signed (it lasts 300 s); null: none.
  const linkedAt = useRef<number | null>(null);
  // Where playback is, or is to start / resume (a seek before Play, or
  // paused on a stale link, only moves this).
  const pos = useRef(0);
  // A press is signing / starting the audio; its own catch reports.
  const loading = useRef(false);
  // A new source is loading and takes `pos` on its metadata.
  const restoring = useRef(false);
  // A re-sign after an error happened since the last press, so a fresh
  // link failing again is reported, not retried: no loop.
  const retried = useRef(false);
  // The bar is being dragged: where it would land, applied on release.
  const dragAt = useRef<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [at, setAt] = useState(0);
  const [length, setLength] = useState<number | null>(null);
  const [speed, setSpeed] = useState<RecordingSpeed>(1);
  const [attach, setAttach] = useState<'idle' | 'busy' | 'done'>('idle');
  const { accountRole, reviewsAllCalls } = useAuth();
  const canHold = !!accountRole && canPlaceLegalHold(accountRole);
  // A call reviewer (migration 198) downloads like a team leader; the
  // recording route and call_access_log's guard still decide.
  const canDownload =
    !!accountRole && (canDownloadRecording(accountRole) || reviewsAllCalls);
  const [downloading, setDownloading] = useState(false);
  const [hold, setHold] = useState(call.legalHold === true);
  // null: closed; a string: the reason being typed.
  const [holdReason, setHoldReason] = useState<string | null>(null);
  const [holdBusy, setHoldBusy] = useState(false);
  // The period (days) a lift would delete under, once the route warned.
  const [liftDeletes, setLiftDeletes] = useState<number | null>(null);

  const held = refused === 'held';
  const view: RecordingView | undefined =
    refused && !held ? refused : recordingView(call);
  if (!view) return null;
  if (view !== 'player')
    return (
      <p className="text-muted-foreground mt-2 text-xs italic">
        {t(NOTE[view] as never)}
      </p>
    );

  // Plays from `pos`, signing a new link first when there is none or it
  // is near expiry (`force`: the current one just failed).
  // Stops what the element is playing and drops its source: removing
  // the attribute alone keeps the current resource playing.
  const silence = (el: HTMLAudioElement) => {
    el.pause();
    el.removeAttribute('src');
    el.load();
  };

  const start = async (force = false) => {
    const el = audio.current;
    if (!el || loading.current) return;
    loading.current = true;
    setBusy(true);
    try {
      if (force || needsRecordingLink(linkedAt.current, Date.now())) {
        restoring.current = true;
        const res = await post(
          `/api/pbx/calls/${encodeURIComponent(call.id)}/recording`,
          {
            action: 'play',
          }
        );
        // Closed while signing: never start a detached element.
        if (!mounted.current) return;
        if (res.status === 409) {
          restoring.current = false;
          linkedAt.current = null;
          // A re-sign mid-play: the old link is still playing.
          silence(el);
          setPlaying(false);
          const why = await res.json().catch(() => null);
          return setRefused(refusalView(why?.code));
        }
        const body = res.ok ? await res.json().catch(() => null) : null;
        if (!mounted.current) return;
        if (typeof body?.url !== 'string') throw new Error('no link');
        // A new source starts at 0, and a position set before its
        // metadata loads is ignored by some browsers (Safari), which
        // would restart a re-signed recording from 0; seek once it is
        // known, to where the listener wants to be by then.
        el.addEventListener(
          'loadedmetadata',
          () => {
            // `pos` may come from the call's logged length, which can run
            // past the real file: clamp it, or playback ends at once.
            const end = Number.isFinite(el.duration) ? el.duration : null;
            if (end !== null && pos.current >= end) pos.current = 0;
            if (pos.current > 0) el.currentTime = pos.current;
            restoring.current = false;
          },
          { once: true }
        );
        el.src = body.url;
        linkedAt.current = Date.now();
      }
      await el.play();
    } catch (err) {
      // A browser that refuses to start audio once the press is a fetch
      // away (Safari, or an autoStart from the Calls list) is not a
      // failure: the link is set, so the next press plays at once.
      if (err instanceof DOMException && err.name === 'NotAllowedError') return;
      // Anything else (an expired or broken link): the next press signs
      // a fresh one.
      restoring.current = false;
      linkedAt.current = null;
      if (!mounted.current) return;
      // A failed re-sign mid-play: stop the old link too, or it plays on
      // while the button says stopped.
      silence(el);
      setPlaying(false);
      toast.error(t('playFailed'));
    } finally {
      loading.current = false;
      setBusy(false);
    }
  };

  const toggle = () => {
    const el = audio.current;
    if (!el || busy) return;
    if (playing) return el.pause();
    retried.current = false;
    void start();
  };

  // Jumps to `target` seconds: the bar, its keys, back / forward.
  const seekTo = (target: number) => {
    const el = audio.current;
    if (!el) return;
    retried.current = false;
    pos.current = target;
    setAt(target);
    const step = recordingSeekStep({
      signedAt: linkedAt.current,
      now: Date.now(),
      playing,
      restoring: restoring.current,
    });
    if (step === 'direct') el.currentTime = target;
    else if (step === 'resign') void start(true);
  };

  const total = length ?? call.talkSeconds ?? 0;
  const canSeek = total > 0;

  const dragTo = (e: PointerEvent<HTMLDivElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    const target = seekTargetFromFraction(
      seekFraction(e.clientX, box.left, box.width),
      total
    );
    dragAt.current = target;
    setAt(target);
  };

  const onSeekKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!canSeek) return;
    const target = seekKeyTarget(e.key, at, total);
    if (target === null) return;
    e.preventDefault();
    seekTo(target);
  };

  const onAudioError = () => {
    const step = recordingErrorStep({
      loading: loading.current,
      playing,
      stale: needsRecordingLink(linkedAt.current, Date.now()),
      retried: retried.current,
    });
    if (step === 'ignore') return;
    restoring.current = false;
    linkedAt.current = null;
    if (step === 'resign') {
      retried.current = true;
      void start(true);
    } else if (step === 'fail') {
      audio.current?.removeAttribute('src');
      setPlaying(false);
      toast.error(t('playFailed'));
    }
  };

  const changeSpeed = (value: unknown) => {
    const next = recordingSpeed(value);
    if (next === null) return;
    setSpeed(next);
    if (audio.current) applyRecordingSpeed(audio.current, next);
  };

  const download = async () => {
    if (downloading) return;
    setDownloading(true);
    try {
      const res = await post(
        `/api/pbx/calls/${encodeURIComponent(call.id)}/recording`,
        {
          action: 'download',
        }
      );
      if (res.status === 409) {
        const why = await res.json().catch(() => null);
        return setRefused(refusalView(why?.code));
      }
      const body = res.ok ? await res.json().catch(() => null) : null;
      if (typeof body?.url !== 'string') throw new Error('no link');
      // Signed for download (an attachment), so the page stays put.
      const a = document.createElement('a');
      a.href = body.url;
      a.rel = 'noopener';
      a.click();
    } catch {
      toast.error(t('downloadFailed'));
    } finally {
      setDownloading(false);
    }
  };

  const attachToDeal = async () => {
    if (!dealId || attach !== 'idle') return;
    setAttach('busy');
    const res = await post(
      `/api/pbx/calls/${encodeURIComponent(call.id)}/attach`,
      {
        dealId,
      }
    ).catch(() => null);
    if (res?.ok) {
      setAttach('done');
      toast.success(t('attached'));
      return;
    }
    setAttach('idle');
    if (res?.status === 409) {
      const why = await res.json().catch(() => null);
      // Nothing about the recording: the deal is somebody else's.
      if (why?.code === 'other_customer') {
        toast.error(t('attachOtherCustomer'));
        return;
      }
      setRefused(refusalView(why?.code));
    }
    toast.error(t('attachFailed'));
  };

  const changeHold = async () => {
    if (holdReason === null || !reasonOk(holdReason) || holdBusy) return;
    setHoldBusy(true);
    const res = await fetch(
      `/api/pbx/calls/${encodeURIComponent(call.id)}/legal-hold`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          hold: !hold,
          reason: holdReason,
          ...(liftDeletes !== null ? { confirmDelete: true } : {}),
        }),
      }
    ).catch(() => null);
    setHoldBusy(false);
    const body = res ? await res.json().catch(() => null) : null;
    if (res?.status === 409 && body?.code === 'past_retention') {
      setLiftDeletes(Number(body.retentionDays) || 0);
      return;
    }
    // The audio went since the page loaded: say how, without the hold
    // control, as a refused play does. Nothing is left to hold.
    const gone = res?.status === 409 ? noAudioView(body?.code) : null;
    if (gone) {
      setHoldReason(null);
      setLiftDeletes(null);
      setRefused(gone);
      toast.error(t('holdFailed'));
      return;
    }
    if (!res?.ok || typeof body?.legalHold !== 'boolean') {
      toast.error(t('holdFailed'));
      return;
    }
    setHold(body.legalHold);
    setHoldReason(null);
    setLiftDeletes(null);
    toast.success(t(body.legalHold ? 'holdPlaced' : 'holdLifted'));
  };

  const pct = total > 0 ? Math.min(100, (at / total) * 100) : 0;
  return (
    <div className="border-border bg-muted/40 mt-2 rounded-lg border p-3">
      {held ? (
        <p className="text-muted-foreground text-xs italic">
          {t('recordingHeld')}
        </p>
      ) : (
        // Media controls read left to right in every language: the bar
        // fills from the start of the call, back is on the left.
        <div dir="ltr" className="flex items-center gap-2">
          <Button
            size="icon-sm"
            variant="outline"
            aria-label={playing ? t('pause') : t('play')}
            onClick={toggle}
          >
            {busy ? (
              <Loader2 className="size-4 animate-spin" />
            ) : playing ? (
              <Pause className="size-4" />
            ) : (
              <Play className="size-4" />
            )}
          </Button>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={t('skipBack')}
            title={t('skipBack')}
            disabled={!canSeek}
            onClick={() =>
              seekTo(skipTarget(at, -RECORDING_SKIP_SECONDS, total))
            }
          >
            <RotateCcw className="size-4" />
          </Button>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={t('skipForward')}
            title={t('skipForward')}
            disabled={!canSeek}
            onClick={() =>
              seekTo(skipTarget(at, RECORDING_SKIP_SECONDS, total))
            }
          >
            <RotateCw className="size-4" />
          </Button>
          <div
            role="slider"
            tabIndex={canSeek ? 0 : -1}
            aria-label={t('seek')}
            aria-valuemin={0}
            aria-valuemax={Math.round(total)}
            aria-valuenow={Math.round(at)}
            aria-valuetext={`${playerClock(at)} / ${playerClock(total)}`}
            aria-disabled={!canSeek || undefined}
            onKeyDown={onSeekKey}
            onPointerDown={(e) => {
              if (!canSeek) return;
              e.currentTarget.setPointerCapture(e.pointerId);
              dragTo(e);
            }}
            onPointerMove={(e) => {
              if (dragAt.current !== null) dragTo(e);
            }}
            onPointerUp={() => {
              const target = dragAt.current;
              dragAt.current = null;
              if (target !== null) seekTo(target);
            }}
            onPointerCancel={() => {
              dragAt.current = null;
              setAt(pos.current);
            }}
            className={`group focus-visible:ring-ring relative flex h-6 min-w-0 flex-1 touch-none items-center rounded outline-none focus-visible:ring-2 ${canSeek ? 'cursor-pointer' : 'cursor-default'}`}
          >
            <div className="bg-muted h-1.5 w-full overflow-hidden rounded-full">
              <div
                className="bg-success h-full rounded-full"
                style={{ width: `${pct}%` }}
              />
            </div>
            {canSeek && (
              <span
                className="bg-success border-card absolute top-1/2 size-3 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 shadow-sm"
                style={{ left: `${pct}%` }}
              />
            )}
          </div>
          <span className="text-muted-foreground font-mono text-xs whitespace-nowrap tabular-nums">
            {playerClock(at)} / {playerClock(total)}
          </span>
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  size="xs"
                  variant="outline"
                  className="min-w-11 font-mono tabular-nums"
                  aria-label={t('speed', { speed })}
                  title={t('speed', { speed })}
                />
              }
            >
              {speed}x
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-36">
              <DropdownMenuGroup>
                <DropdownMenuLabel>{t('speedMenu')}</DropdownMenuLabel>
                <DropdownMenuRadioGroup
                  value={String(speed)}
                  onValueChange={changeSpeed}
                >
                  {RECORDING_SPEEDS.map((s) => (
                    <DropdownMenuRadioItem
                      key={s}
                      value={String(s)}
                      className="font-mono tabular-nums"
                    >
                      {s}x
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      )}
      {/* The src is set by Play, never rendered: the link is signed per play. */}
      <audio
        ref={(el) => {
          audio.current = el;
          if (el) lastAudio.current = el;
          if (el && autoStart && !autoStarted.current) {
            autoStarted.current = true;
            toggle();
          }
        }}
        preload="none"
        className="hidden"
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => {
          setPlaying(false);
          // Play again starts over, as the element itself would.
          pos.current = 0;
        }}
        onTimeUpdate={(e) => {
          // A new source reports 0 before it takes `pos`; a drag shows
          // where it would land.
          if (restoring.current || dragAt.current !== null) return;
          pos.current = e.currentTarget.currentTime;
          setAt(pos.current);
        }}
        onLoadedMetadata={(e) => {
          const d = e.currentTarget.duration;
          setLength(Number.isFinite(d) ? d : null);
        }}
        // An expired link: re-signed once mid-listen, else the next
        // press asks for a fresh one.
        onError={onAudioError}
      />
      <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
        <p className="text-muted-foreground text-xs">
          {!held && t('noticePlayed')}
          {hold && (
            <span className="bg-warning-soft text-warning ms-2 rounded-md px-1.5 py-0.5 font-medium">
              {t('legalHold')}
            </span>
          )}
        </p>
        {canHold && holdReason === null && (
          <Button size="xs" variant="outline" onClick={() => setHoldReason('')}>
            <Scale className="size-3.5" />
            {hold ? t('liftHold') : t('placeHold')}
          </Button>
        )}
        {canDownload && !held && (
          <Button
            size="xs"
            variant="outline"
            disabled={downloading}
            onClick={() => void download()}
          >
            {downloading ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : (
              <Download className="size-3.5" />
            )}
            {t('download')}
          </Button>
        )}
        {dealId && !held && (
          <Button
            size="xs"
            variant="outline"
            disabled={attach !== 'idle'}
            onClick={() => void attachToDeal()}
          >
            {attach === 'done' ? (
              <Check className="size-3.5" />
            ) : (
              <Paperclip className="size-3.5" />
            )}
            {attach === 'done' ? t('attached') : t('attach')}
          </Button>
        )}
      </div>
      {/* Its text (357): an agent and up, or a call reviewer; the route decides. */}
      {showTranscript &&
        !held &&
        !!accountRole &&
        (hasMinRole(accountRole, 'agent') || reviewsAllCalls) && (
          <CallTranscript callId={call.id} />
        )}
      {canHold && holdReason !== null && liftDeletes !== null && (
        <p className="text-destructive mt-2 text-xs">
          {t('liftDeletes', { days: liftDeletes })}
        </p>
      )}
      {canHold && holdReason !== null && (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <Input
            className="bg-card h-7 min-w-0 flex-1 text-xs"
            value={holdReason}
            placeholder={t('holdReason')}
            aria-label={t('holdReason')}
            onChange={(e) => setHoldReason(e.target.value)}
          />
          <Button
            size="xs"
            variant={liftDeletes !== null ? 'destructive' : 'default'}
            disabled={!reasonOk(holdReason) || holdBusy}
            onClick={() => void changeHold()}
          >
            {holdBusy && <Loader2 className="size-3.5 animate-spin" />}
            {liftDeletes !== null
              ? t('liftAndDelete')
              : hold
                ? t('liftHold')
                : t('placeHold')}
          </Button>
          <Button
            size="xs"
            variant="ghost"
            disabled={holdBusy}
            onClick={() => {
              setHoldReason(null);
              setLiftDeletes(null);
            }}
          >
            {t('holdCancel')}
          </Button>
        </div>
      )}
    </div>
  );
}
