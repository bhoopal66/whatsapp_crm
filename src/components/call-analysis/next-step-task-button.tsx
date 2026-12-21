'use client';

// "Create task" after one of OUR next steps in a call's saved analysis
// (POST /api/pbx/calls/{id}/analysis/tasks). The server reads the step
// from the saved report, files it as a follow-up task on the call's
// customer for the team member on the call (or the person clicking),
// and finds the open one instead of filing it twice. Nothing reaches
// the customer.

import { Check, ListPlus, Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useState } from 'react';

import { Button } from '@/components/ui/button';
import type { NextStep } from '@/lib/call-analysis/report';

type State =
  | { kind: 'idle' }
  | { kind: 'busy' }
  | { kind: 'done'; existing: boolean; finished: boolean }
  | { kind: 'error'; message: string };

export function NextStepTaskButton({
  callId,
  step,
  index,
}: {
  callId: string;
  step: NextStep;
  index: number;
}) {
  const t = useTranslations('CustomerTimeline.callAnalysis');
  const [state, setState] = useState<State>({ kind: 'idle' });

  const create = async () => {
    setState({ kind: 'busy' });
    try {
      const res = await fetch(
        `/api/pbx/calls/${encodeURIComponent(callId)}/analysis/tasks`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ step: index, action: step.action }),
        }
      );
      const data = (await res.json().catch(() => ({}))) as {
        existing?: boolean;
        state?: string;
        code?: string;
      };
      if (res.ok) {
        setState({
          kind: 'done',
          existing: data.existing === true,
          finished: data.state === 'done',
        });
        return;
      }
      setState({
        kind: 'error',
        message:
          data.code === 'changed' || data.code === 'no_step'
            ? t('taskChanged')
            : data.code === 'customer_not_visible'
              ? t('taskCustomerHidden')
              : res.status === 409
                ? t('refused')
                : t('taskFailed'),
      });
    } catch {
      setState({ kind: 'error', message: t('taskFailed') });
    }
  };

  if (state.kind === 'done')
    return (
      <span className="text-success ms-1 inline-flex items-center gap-1 text-xs">
        <Check className="size-3.5" aria-hidden />
        {state.existing
          ? state.finished
            ? t('taskDone')
            : t('taskExists')
          : t('taskCreated')}
      </span>
    );

  return (
    <span className="ms-1 inline-flex flex-wrap items-center gap-1">
      <Button
        size="xs"
        variant="ghost"
        className="h-6 px-1.5"
        disabled={state.kind === 'busy'}
        onClick={() => void create()}
      >
        {state.kind === 'busy' ? (
          <Loader2 className="size-3.5 animate-spin" />
        ) : (
          <ListPlus className="size-3.5" />
        )}
        {t('createTask')}
      </Button>
      {state.kind === 'error' && (
        <span className="text-destructive text-xs">{state.message}</span>
      )}
    </span>
  );
}
