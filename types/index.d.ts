/** Where the rough prompt came from: read in the prompt box, or typed elsewhere. */
export type Source = 'box' | 'typed'
export type Question = { question: string; options: string[] }
export type Answer = { question: string; answer: string | null }
export type Draft = { original: string; source: Source }

export type View =
  | { kind: 'idle'; note: string }
  | { kind: 'empty' }
  | ({ kind: 'working'; step: string } & Draft)
  | ({ kind: 'ask'; questions: Question[]; answers: Answer[] } & Draft)
  | ({
      kind: 'result' | 'edit'
      better: string
      why: string
      model: string
      note: string
    } & Draft)
  | { kind: 'rescue'; text: string; note: string }

/**
 * What Undo (or Redo) puts back in the prompt box. `sent` is the whole text last put
 * there and `shown` how the box reads it back: it may fold a long text into a stand-in.
 */
export type Undo = { text: string; label: 'Undo' | 'Redo'; sent: string; shown: string }

declare module 'claude-code' {
  interface PluginState {
    'prompt-master': { view: Shaped<View>; undo: Shaped<Undo | null> }
  }
}
