/**
 * Wire contract for the cross-device Remote Input (touchpad, mouse, shortcuts,
 * direct text/voice injection) channel.
 *
 * Kept free of native addons so the exact same `@dsh-mesh/plugin` bundle runs
 * on Android, macOS, and Windows. Desktop hosts supply a `RemoteInputHandler`
 * via Cordis service `orbRemoteInput`.
 */
import { z } from 'zod'

export const REMOTE_INPUT_CAPABILITY = 'mesh.input.v1' as const
export const REMOTE_INPUT_STATUS_METHOD = 'mesh.input.status' as const
export const REMOTE_INPUT_SEND_METHOD = 'mesh.input.send' as const
export const REMOTE_INPUT_METHODS = [
  REMOTE_INPUT_STATUS_METHOD,
  REMOTE_INPUT_SEND_METHOD,
] as const

export type RemoteInputMethod = typeof REMOTE_INPUT_METHODS[number]

export const remoteInputButtonSchema = z.enum(['left', 'right', 'middle'])
export type RemoteInputButton = z.infer<typeof remoteInputButtonSchema>

export const remoteInputEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('move'),
    dx: z.number().finite().min(-4000).max(4000),
    dy: z.number().finite().min(-4000).max(4000),
  }).strict(),
  z.object({
    type: z.literal('mouseDown'),
    button: remoteInputButtonSchema,
  }).strict(),
  z.object({
    type: z.literal('mouseUp'),
    button: remoteInputButtonSchema,
  }).strict(),
  z.object({
    type: z.literal('click'),
    button: remoteInputButtonSchema,
    count: z.union([z.literal(1), z.literal(2)]).optional(),
  }).strict(),
  z.object({
    type: z.literal('scroll'),
    dx: z.number().finite().min(-2000).max(2000),
    dy: z.number().finite().min(-2000).max(2000),
  }).strict(),
  z.object({
    type: z.literal('key'),
    keys: z.array(z.string().min(1).max(32)).min(1).max(4),
  }).strict(),
  z.object({
    type: z.literal('text'),
    text: z.string().min(1).max(8000),
    submit: z.boolean().optional(),
  }).strict(),
  z.object({
    type: z.literal('orb'),
    action: z.enum(['pin', 'draft']),
    text: z.string().min(1).max(8000).optional(),
  }).strict(),
  z.object({
    type: z.literal('releaseAll'),
  }).strict(),
])

export type RemoteInputEvent = z.infer<typeof remoteInputEventSchema>

export const remoteInputSendParams = z.object({
  events: z.array(remoteInputEventSchema).min(1).max(64),
}).strict()

export type RemoteInputSendParams = z.infer<typeof remoteInputSendParams>

export const remoteInputStatusParams = z.object({}).strict()

export interface RemoteInputStatusResult {
  supported: boolean
  platform: string
  accessibilityGranted: boolean
  reason?: string
}

export interface RemoteInputSendResult {
  ok: true
  applied: number
  warning?: string
}

export interface RemoteInputHandler {
  status(): Promise<RemoteInputStatusResult> | RemoteInputStatusResult
  apply(events: readonly RemoteInputEvent[]): Promise<RemoteInputSendResult>
  releaseAll(): Promise<void> | void
}
