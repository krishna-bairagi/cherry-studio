import * as z from 'zod'

import type {
  CaptionPlace,
  CaptionWindowPlacement,
  InterpretationEngineInfo,
  InterpretationSessionEvent,
  InterpretationSessionState,
  InterpretationSnapshot
} from '@shared/ai/interpretation'

import { defineRoute } from '../define'

const languageTag = z
  .string()
  .max(64)
  .regex(/^[a-zA-Z]{2,8}(?:-[a-zA-Z0-9]{1,8})*$/)
const directions = z
  .array(z.strictObject({ source: languageTag, target: languageTag }))
  .min(1)
  .max(2)
const session = z.strictObject({ sessionId: z.uuid() })
const sessionState = z.custom<InterpretationSessionState>()
const cssPixels = z.number().finite().nonnegative()
const screenPixels = z.number().int().min(-100_000).max(100_000)
const screenRect = z.strictObject({
  x: screenPixels,
  y: screenPixels,
  width: screenPixels.positive(),
  height: screenPixels.positive()
})

export const interpretationRequestSchemas = {
  'ai.interpretation.engine.list': defineRoute({
    input: z.void(),
    output: z.custom<InterpretationEngineInfo[]>()
  }),
  /** Resolves once the session is admitted, in phase `starting`. Later outcomes arrive as `state` events. */
  'ai.interpretation.session.start': defineRoute({
    input: z.strictObject({
      engineId: z.string().min(1).max(256),
      directions
    }),
    output: sessionState
  }),
  /** Resolves in phase `switching`. The end of the change arrives as a `state` event. */
  'ai.interpretation.session.set_directions': defineRoute({
    input: session.extend({ directions }),
    output: sessionState
  }),
  'ai.interpretation.session.pause': defineRoute({ input: session, output: sessionState }),
  'ai.interpretation.session.resume': defineRoute({ input: session, output: sessionState }),
  /** Resolves when the session has ended and its last segment is settled. */
  'ai.interpretation.session.stop': defineRoute({ input: session, output: sessionState }),
  'ai.interpretation.session.get_snapshot': defineRoute({
    input: z.void(),
    output: z.custom<InterpretationSnapshot>()
  }),
  /** For any window that lets people choose the place, with or without a session. */
  'ai.interpretation.caption_window.get_place': defineRoute({ input: z.void(), output: z.custom<CaptionPlace>() }),
  /** Moves an open caption window at once. The result is the place inside the display. */
  'ai.interpretation.caption_window.set_place': defineRoute({
    input: z.strictObject({
      /** Null for the bottom of the display with the pointer. */
      box: screenRect.nullable(),
      width: z.number().int().min(1).max(100).nullable()
    }),
    output: z.custom<CaptionPlace>()
  }),
  // The routes below act on the calling window and do nothing for any other window than the caption window.
  /** Sizes the window around what it shows. The captions stay where they are on the screen. */
  'ai.interpretation.caption_window.set_layout': defineRoute({
    input: z.strictObject({
      /** Absent for the usual width of the captions. */
      width: cssPixels.optional(),
      height: cssPixels,
      /** Room beside the captions, on the side the main process chooses. */
      stripHeight: cssPixels
    }),
    output: z.custom<CaptionWindowPlacement | null>()
  }),
  /** The main process reads the pointer's position itself, so `move` only says that it changed. */
  'ai.interpretation.caption_window.drag': defineRoute({ input: z.enum(['start', 'move', 'end']), output: z.void() }),
  'ai.interpretation.caption_window.move_by': defineRoute({
    input: z.strictObject({ x: z.number().int().min(-100).max(100), y: z.number().int().min(-100).max(100) }),
    output: z.void()
  })
}

export type InterpretationEventSchemas = {
  'ai.interpretation.session_event': InterpretationSessionEvent
  /** Sent to every window after someone moved or widened the captions. */
  'ai.interpretation.caption_window.place_changed': CaptionPlace
  /** Sent to the caption window after it moved or a display changed. */
  'ai.interpretation.caption_window.placed': CaptionWindowPlacement
}
