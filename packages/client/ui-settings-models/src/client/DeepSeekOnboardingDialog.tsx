/** Shared model setup. The original step id remains addressable from account menus. */
import type { TrackProductEvent } from '@deepseek-ai/dsh-client-product-analytics/client'
import { useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { InjectFace, PropsRuntime, PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots'
import type { ModelsSettingsState, ModelsSettingsStore } from './store.ts'
import { onboardingReadiness, standardProtocols, reasoningLevelChoices } from './store.ts'
import { CustomProviderCard } from './CustomProviderCard.tsx'
import { protocolLabel } from './protocol-label.ts'
import type { ModelsOperations } from './operations.ts'
import type { SettingsSchemaOperations } from './schema-operations.ts'
import type {} from './slot-contract.ts'
import type { en } from './locales.ts'
import { OnboardingModal } from './OnboardingModal.tsx'
import models from './ModelsSection.module.css'
import styles from './DeepSeekOnboardingDialog.module.css'

/** Registration-side dependencies of {@link DeepSeekOnboardingDialog}. */
export interface DeepSeekOnboardingInjected {
  /** Desktop-only event collection. */
  track?: TrackProductEvent
  /** Whether first-run setup should show automatically. Explicit requests remain available. */
  automatic: boolean
  hooks: {
    /** Shared Models-page join state, bound by the slot renderer. */
    models: SnapshotStore<ModelsSettingsState>
  }
  /** Shared Models-page join controller. */
  controller: ModelsSettingsStore
  /** The Host operations the reused Models credential editor writes through. */
  operations: ModelsOperations
  /** Settings schema and immutable path callbacks. */
  schema: SettingsSchemaOperations
  /** Feature copy. */
  t: (key: keyof typeof en) => string
}

/** Slot owner props plus the feature's injected dependencies. */
export type DeepSeekOnboardingDialogProps =
  PropsRuntime<'settings.onboarding'> & PropsRenderSlots<'settings.models.sign-in'> & InjectFace<DeepSeekOnboardingInjected>

/**
 * Create a standard connection when no provider is ready or setup was requested.
 * @param props - settings-shell owner state and Models feature dependencies.
 * @returns the onboarding modal or null when onboarding needs no intervention.
 */
export function DeepSeekOnboardingDialog(props: DeepSeekOnboardingDialogProps): ReactNode {
  const { complete, controller, useModels, operations, schema, t, renderSlot, automatic, explicit = false } = props
  const [apiKey, setApiKey] = useState(explicit)
  const [selected, setProtocol] = useState('')
  const [savingProfile, setSavingProfile] = useState(false)
  const [busy, setBusy] = useState(false)
  const state = useModels(snapshot => snapshot)
  const readiness = onboardingReadiness(state)
  const pi = state.namespaces.get('llm-pi-ai')
  const choices = standardProtocols(pi, schema)
  const protocol = choices.includes(selected) ? selected : choices[0]
  // Profile/credential pushes can arrive before the saved route finishes its
  // chat check. Keep the editor mounted through checks and any key retry.
  const skip = (!automatic && !explicit) || readiness.kind === 'adapter-absent'
    || readiness.kind === 'unavailable'
    || (!explicit && !savingProfile && readiness.kind === 'provider-ready')
    || (readiness.kind !== 'loading' && (!state.writable || protocol === undefined))

  useEffect(() => {
    if ((automatic || explicit) && state.status === 'idle') void controller.load()
  }, [controller, state.status, automatic, explicit])

  useEffect(() => {
    if (skip) complete()
  }, [complete, skip])

  if (skip || readiness.kind === 'loading' || !pi || !protocol) return null

  const editor = (
    <OnboardingModal title={t('onboardingTitle')}>
      <label className={styles.protocol}>
        {t('customApi')}
        <select className={models.selectInput} value={protocol} disabled={busy} onChange={event => setProtocol(event.target.value)}>
          {choices.map(id => <option key={id} value={id}>{protocolLabel(t, id)}</option>)}
        </select>
      </label>
      <div className={styles.editor}>
        <CustomProviderCard key={protocol}
          taken={state.rows.map(item => item.entry.provider)}
          reservedRefs={state.rows.flatMap(item => item.apiKeyEnv ? [item.apiKeyEnv] : [])}
          protocols={[protocol]} onboarding
          reasoningLevels={reasoningLevelChoices(pi, schema)}
          revision={pi.revision} operations={operations} t={t}
          readOnly={!state.writable} onBusyChange={setBusy}
          onSubmitProfile={() => { setSavingProfile(true); props.track?.('api_key_save_click', {}) }}
          onClose={changed => { if (changed) void controller.load(); complete() }}
        />
      </div>
    </OnboardingModal>
  )
  return apiKey ? editor : renderSlot('settings.models.sign-in', { complete, useApiKey: () => { setApiKey(true) } }, { fallback: editor })
}
