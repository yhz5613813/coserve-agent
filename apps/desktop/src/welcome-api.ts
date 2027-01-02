/** Operations available to the isolated native welcome renderer. */

import type { AccountView, SignInAttemptId } from '@deepseek-ai/dsh-deepseek-account/types'
import type { ProductEventMap } from '@deepseek-ai/dsh-client-product-analytics/types'
import type { DesktopLocale } from './locale.ts'

/** Private native welcome channels, installed only while its window exists. */
export const WELCOME_IPC = {
  saveApiKey: 'dsh-welcome:save-api-key',
  analytics: 'dsh-welcome:analytics',
  analyticsEnabled: 'dsh-welcome:analytics-enabled',
  skip: 'dsh-welcome:skip',
  start: 'dsh-welcome:start',
  cancel: 'dsh-welcome:cancel',
  copyLink: 'dsh-welcome:copy-link',
  state: 'dsh-welcome:state',
  takeNotice: 'dsh-welcome:take-notice',
  projectsFolder: 'dsh-welcome:projects-folder',
  chooseProjectsFolder: 'dsh-welcome:choose-projects-folder',
} as const

/** Wire protocols supported by the first-run provider editor. */
export const welcomeProtocols = {
  'openai-completions': 'OpenAI Chat Completions',
  'openai-responses': 'OpenAI Responses',
  'anthropic-messages': 'Anthropic Messages',
} as const

/** New connections always have their own endpoint and explicit model id. */
export interface WelcomeProfile {
  readonly api: keyof typeof welcomeProtocols
  readonly baseURL: string
  readonly model: string
}

/** @param value - untrusted native IPC payload.
 * @returns whether the selection names a supported protocol, HTTP endpoint and model.
 */
export function isWelcomeProfile(value: unknown): value is WelcomeProfile {
  if (!value || typeof value !== 'object'
    || !('api' in value) || typeof value.api !== 'string' || !Object.hasOwn(welcomeProtocols, value.api)
    || !('model' in value) || typeof value.model !== 'string' || !value.model.trim()
    || !('baseURL' in value) || typeof value.baseURL !== 'string' || !/^https?:\/\/\S+$/i.test(value.baseURL)) return false
  try {
    const url = new URL(value.baseURL)
    return !url.username && !url.password && !url.search && !url.hash
  } catch {
    return false
  }
}

/** Credential writes return a safe outcome without exposing Host diagnostics. */
export type WelcomeSaveResult = { readonly ok: true } | { readonly ok: false; readonly saved?: boolean }

/** Outcome of the CAD project folder picker; every status except `changed` keeps the previous folder. */
export type WelcomeFolderResult =
  | { readonly status: 'changed'; readonly folder: string }
  | { readonly status: 'cancelled' | 'invalid' | 'failed' }

/** One-time notification retained by the main process until Welcome receives it. */
export type WelcomeNotice = 'session-expired'

type WelcomeEventName = 'auth_page_view' | 'auth_page_click' | 'api_key_save_click'

/** Host-owned operations used by the welcome window. */
export interface WelcomeOperations {
  /** @param eventName - allowed welcome event. @param attributes - approved fields without credentials. */
  analytics?<K extends WelcomeEventName>(eventName: K, attributes: ProductEventMap[K]): Promise<void>
  /** @returns the Host's current effective collection policy. */
  analyticsEnabled(): Promise<boolean>
  /** @returns the pending notification, clearing it before another renderer can receive it. */
  takeNotice(): Promise<WelcomeNotice | undefined>
  /** @returns account state after starting a login attempt. */
  startSignIn(): Promise<AccountView>
  /** @param id - attempt to cancel. @returns the settled state. */
  cancelSignIn(id: SignInAttemptId): Promise<AccountView>
  /** @param id - current waiting attempt whose authorization URL is copied to the system clipboard. */
  copySignInLink(id: SignInAttemptId): Promise<void>

  /**
   * Create a new connection using the selected protocol.
   * @param value - validated, trimmed API key.
   * @param profile - protocol, endpoint and model selected by the user.
   * @returns whether the write completed, without private error details.
   */
  saveApiKey(value: string, profile: WelcomeProfile): Promise<WelcomeSaveResult>
  /** @returns the effective CAD project folder in portable builds, where the user may change it; otherwise undefined. */
  projectsFolder(): Promise<string | undefined>
  /** @returns the outcome after the native folder picker closes; a `changed` folder applies to CAStudio immediately. */
  chooseProjectsFolder(): Promise<WelcomeFolderResult>
  /**
   * `welcome` mode: enter the workspace; `setup` mode: dismiss the setup window without saving.
   * @returns completion after the workspace opens or the setup window closes.
   */
  skip(): Promise<void>
}

/**
 * `welcome`: the first-launch window whose only action enters the workspace through `skip`;
 * `setup`: the one-time modal over the workspace that saves the model API key, Base URL, and CAD project folder.
 */
export type WelcomeMode = 'welcome' | 'setup'

/** The renderer receives localized copy, login operations, and safe account snapshots. */
export type WelcomeApi = DesktopLocale & WelcomeOperations & {
  readonly mode: WelcomeMode
  /** @param listener - safe account snapshot recipient. @returns subscription disposer. */
  onAccountState(listener: (state: AccountView) => void): () => void
}

/** Authentication facts supplied at cold start or after a completed sign-out. */
export interface WelcomeAuthentication {
  readonly loggedIn: boolean
  readonly hasApiKey: boolean
}

/**
 * Decide whether a startup or sign-out requires the welcome entry.
 * @param authentication - current account and independently stored API-key facts.
 * @returns true only when neither authentication route is configured.
 */
export function needsWelcome(authentication: WelcomeAuthentication): boolean {
  return !authentication.loggedIn && !authentication.hasApiKey
}
