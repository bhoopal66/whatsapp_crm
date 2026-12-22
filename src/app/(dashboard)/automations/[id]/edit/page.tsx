"use client"

import { use, useEffect, useState } from "react"
import { useRouter } from "next/navigation"
import { Loader2 } from "lucide-react"
import { useTranslations } from "next-intl"

import {
  AutomationBuilder,
  fromServerSteps,
  type BuilderInitial,
  type ServerStepNode,
} from "@/components/automations/automation-builder"
import { useFailureWords } from "@/hooks/use-failure-words"
import { RequestError } from "@/lib/http/failure"
import type { AutomationTriggerType } from "@/types"

export default function EditAutomationPage({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  const { id } = use(params)
  const router = useRouter()
  const t = useTranslations("Automations.edit")
  const failureWords = useFailureWords()
  const [initial, setInitial] = useState<BuilderInitial | null>(null)
  const [failure, setFailure] = useState<{ thrown: unknown } | null>(null)

  useEffect(() => {
    let cancelled = false
    async function load() {
      const res = await fetch(`/api/automations/${encodeURIComponent(id)}`)
      if (!res.ok) {
        throw new RequestError(res.status, await res.json().catch(() => null))
      }
      const body = await res.json()
      if (cancelled) return
      setInitial({
        id: body.automation.id,
        updated_at: body.automation.updated_at,
        name: body.automation.name ?? "",
        description: body.automation.description ?? "",
        trigger_type: body.automation.trigger_type as AutomationTriggerType,
        trigger_config: body.automation.trigger_config ?? {},
        is_active: !!body.automation.is_active,
        steps: fromServerSteps((body.steps ?? []) as ServerStepNode[]),
      })
    }
    load().catch((thrown) => {
      if (!cancelled) setFailure({ thrown })
    })
    return () => {
      cancelled = true
    }
  }, [id])

  if (failure) {
    return (
      <div className="flex min-h-[60vh] flex-col items-center justify-center gap-3">
        <p className="text-sm text-destructive">
          {t("loadError", { reason: failureWords(failure.thrown) })}
        </p>
        <button
          onClick={() => router.push("/automations")}
          className="text-sm text-primary hover:text-primary/80"
        >
          {t("back")}
        </button>
      </div>
    )
  }

  if (!initial) {
    return (
      <div className="flex min-h-[60vh] items-center justify-center">
        <Loader2 className="h-6 w-6 animate-spin text-primary" />
      </div>
    )
  }

  return <AutomationBuilder initial={initial} />
}
