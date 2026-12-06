'use client';

// A call's transcript (migration 357), under its recording player on the
// customer page and the Calls list. Closed until asked: opening it is a
// logged read of the recording's content (call_access_log 'transcript'),
// so nothing is fetched until the person presses Transcript, and the
// text is kept only while it is open.

import { ChevronUp, FileText, Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useState } from 'react';

import { CallAnalysisPanel } from '@/components/contacts/call-analysis-panel';
import { CallAssistPanel } from '@/components/contacts/call-assist-panel';
import { Button } from '@/components/ui/button';

type State =
  | { kind: 'closed' }
  | { kind: 'loading' }
  | { kind: 'text'; text: string; language: string | null }
  | { kind: 'note'; note: 'none' | 'working' | 'failed' | 'refused' | 'error' };

export function CallTranscript({ callId }: { callId: string }) {
  const t = useTranslations('CustomerTimeline.transcript');
  const [state, setState] = useState<State>({ kind: 'closed' });
  const open = state.kind !== 'closed';

  const toggle = async () => {
    if (open) {
      setState({ kind: 'closed' });
      return;
    }
    setState({ kind: 'loading' });
    try {
      const res = await fetch(
        `/api/pbx/calls/${encodeURIComponent(callId)}/transcript`,
        {
          method: 'POST',
        }
      );
      if (res.status === 409)
        return setState({ kind: 'note', note: 'refused' });
      if (!res.ok) return setState({ kind: 'note', note: 'error' });
      const body = (await res.json()) as {
        status?: string;
        text?: string;
        language?: string | null;
      };
      if (body.status === 'done' && typeof body.text === 'string')
        return setState({
          kind: 'text',
          text: body.text,
          language: body.language ?? null,
        });
      setState({
        kind: 'note',
        note:
          body.status === 'working' || body.status === 'failed'
            ? body.status
            : 'none',
      });
    } catch {
      setState({ kind: 'note', note: 'error' });
    }
  };

  return (
    <div className="mt-2">
      <Button
        size="xs"
        variant="outline"
        aria-expanded={open}
        onClick={() => void toggle()}
      >
        {state.kind === 'loading' ? (
          <Loader2 className="size-3.5 animate-spin" />
        ) : open ? (
          <ChevronUp className="size-3.5" />
        ) : (
          <FileText className="size-3.5" />
        )}
        {open ? t('hide') : t('show')}
      </Button>
      {state.kind === 'text' && (
        <div className="bg-card-2 mt-2 rounded-md p-2">
          <p
            className="max-h-64 overflow-y-auto text-sm whitespace-pre-wrap"
            dir="auto"
          >
            {state.text}
          </p>
          <p className="text-muted-foreground mt-1 text-xs">
            {state.language
              ? t('machineWithLanguage', {
                  language: state.language.toUpperCase(),
                })
              : t('machine')}
          </p>
          <CallAssistPanel callId={callId} />
          <CallAnalysisPanel callId={callId} />
        </div>
      )}
      {state.kind === 'note' && (
        <p className="text-muted-foreground mt-1 text-xs italic">
          {t(state.note)}
        </p>
      )}
    </div>
  );
}
