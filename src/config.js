/**
 * The bundle's Config schema.
 *
 * Declaring it is what turns `away`/`awayUntil` into a *setting*: DSH's
 * settings service projects `.volatile()` fields into its document, so the
 * Settings → General row and `ctx.settings.update()` can change them while the
 * plugin keeps running (the Loader commits the new values into the live
 * references and emits `loader/volatile-update`).
 *
 * Only the two away fields are volatile. Transport and pairing fields are
 * ordinary startup wiring: changing them remounts the plugin, and the form
 * projection deliberately strips them, so the pairing key and the Web Push
 * private key never reach a browser even though they live in Config.
 *
 * Plain JS on purpose: the dependency is the same published package the DSH
 * installation resolves, and it is declared in package.json.
 */
import z from '@deepseek-ai/schemastery'

export const Config = z.object({
  /** Master switch: false keeps the plugin out of the approval waterfall. */
  enabled: z.boolean().default(true),
  /**
   * Legacy static arm flag. Used only to seed `away` when the `away` field has
   * never been written. It is volatile too, so the Settings row can show a
   * legacy-seeded profile as away instead of "off" while the host is routing.
   */
  armed: z.boolean().default(false).volatile(),
  /** Whether sandbox escalations route to the paired phone right now. */
  away: z.boolean().volatile(),
  /** Epoch milliseconds when away mode ends; 0 means no deadline. */
  awayUntil: z.number().volatile(),
  /** Fail-closed wait for one phone decision. */
  timeoutMs: z.number().default(60_000),
  /** Lifetime of a signed decision; `apply` computes timeoutMs + 5 s when absent. */
  ttlMs: z.number(),
  /** The out-of-band device identity this host may ask (key never leaves the host). */
  pairing: z.object({
    deviceId: z.string(),
    key: z.string().role('secret'),
  }),
  /** Scripted stand-in behaviour for the offline in-memory carrier. */
  phoneBehavior: z.union(['approve', 'deny', 'ignore']).default('approve'),
  /** The ntfy relay base URL; absent keeps the offline in-memory carrier. */
  ntfy: z.object({
    baseUrl: z.string(),
  }),
  /** An already-built carrier (tests or a self-hosted transport). */
  carrier: z.any(),
  /** The approver page the wake notification opens. */
  approvalUrl: z.string(),
  /** Whether the contentless wake ping is published beside the sealed question. */
  ping: z.boolean().default(true),
  /** VAPID keys for the approver's own Web Push notification. */
  push: z.object({
    publicKey: z.string(),
    privateKey: z.string().role('secret'),
    subject: z.string(),
  }),
})
