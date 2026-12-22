import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Answer, Draft, Undo, View } from '../types'
import {
  hasCollapsedPaste,
  isPlainReply,
  isSlashCommand,
  parseReply,
  preview,
  problems,
  protect,
  recentText,
  request,
  restore,
  SCHEMA,
  SYSTEM,
  withoutCommand,
} from './rules'
import type { Reply } from './rules'

type Engine = EngineInterface
type Outcome = Reply & { model: string }

const NAME = '✦ Prompt Master'
/**
 * Strongest first; the next one is tried only when a model cannot be called.
 * Fable is stronger but billed as paid usage credits here: add 'fable' in front to use it.
 */
const MODELS = ['opus', 'sonnet'] as const
/** The longest reply asked for; the second is for a model that refuses the first. */
const REPLY_CAPS = [64_000, 32_000] as const
/** An in-card editor holds this much; anything longer is edited in the prompt box. */
const EDITOR_ROOM = 40_000

const IDLE: View = { kind: 'idle', note: '' }
const viewAtom = atom({ plugin: 'prompt-master', key: 'view' } as const, IDLE, { shape: 'view-1' })
const undoAtom = atom({ plugin: 'prompt-master', key: 'undo' } as const, null, { shape: 'undo-2' })

// Set before the first await, so a second click in the same instant sees it.
let lock: object | null = null
let stop = new AbortController()
let edited: string | null = null

const show = ($: Engine, view: View) => update($, viewAtom, () => view)
const setUndo = ($: Engine, undo: Undo | null) => update($, undoAtom, () => undo)

/** Runs one thing at a time; a click while it runs does nothing. */
async function once(work: (isMine: () => boolean) => Promise<void>) {
  if (lock) return
  const mine = {}
  lock = mine
  try {
    await work(() => lock === mine)
  } finally {
    if (lock === mine) lock = null
  }
}

async function fill($: Engine, text: string, mode: 'replace' | 'append') {
  try {
    return await $.prompt.fill({ text, mode })
  } catch {
    return { isFilled: false, text: '', cursor: 0 } as const
  }
}

/** Closes the card. Text that is no longer in the box goes back there first. */
async function close($: Engine, draft: Draft, note: string) {
  edited = null
  if (draft.source === 'typed') {
    const box = await $.prompt.read()
    if (!box.text.includes(draft.original)) {
      const gap = box.text === '' ? '' : '\n\n'
      const filled = await fill($, gap + draft.original, 'append')
      if (!filled.isFilled) {
        await show($, {
          kind: 'rescue',
          text: draft.original,
          note: `${note} I couldn't put your text back in the prompt box, so here it is.`.trim(),
        })
        return
      }
    }
  }
  await show($, { kind: 'idle', note })
}

async function callModel($: Engine, prompt: string, timeoutMs: number, signal: AbortSignal) {
  let failure = 'no Claude model could be called'
  let reached = ''
  for (const [model, maxTokens] of MODELS.flatMap(m => REPLY_CAPS.map(cap => [m, cap] as const))) {
    if (model === reached) continue
    let r
    try {
      r = await $.model.complete(
        {
          model,
          system: SYSTEM,
          prompt,
          schema: SCHEMA,
          thinking: true,
          effort: 'medium',
          maxTokens,
          timeoutMs,
        },
        { signal },
      )
    } catch (error) {
      // Refused before it was sent: a model this account may not use, or too high a cap.
      if (error instanceof Error) failure = error.message.replace(/\s+/g, ' ').slice(0, 160)
      continue
    }
    reached = model
    if (r.isAnswered) {
      if (r.usage.output_tokens >= maxTokens - 50) {
        throw new Error('the rewrite was too long for one reply')
      }
      return { text: r.text, model: r.model ?? model }
    }
    if (r.reason === 'aborted') throw new Error('it took too long')
    failure =
      r.reason === 'empty-reply'
        ? 'Claude sent an empty reply'
        : r.status === null
          ? 'there was no connection to Claude'
          : r.error === 'rate_limit'
            ? 'your Claude usage limit is reached for now'
            : `Claude answered with an error (${r.status}, ${r.error})`
    if (r.reason === 'api-error' && r.status === 401) break
  }
  throw new Error(failure)
}

/** One rewrite, checked. Throws, with a reason to show, rather than return a bad one. */
async function compose(
  $: Engine,
  original: string,
  answers: Answer[] | null,
  signal: AbortSignal,
  onStep: (step: string) => Promise<unknown>,
): Promise<Outcome> {
  const { shown, blocks } = protect(original)
  let recent = ''
  try {
    const rows = await $.session.messages({ last: 30 })
    if (Array.isArray(rows)) {
      recent = recentText(rows.filter(row => !/^\s*(<command-|\/prompt-master)/.test(row.text)))
    }
  } catch {
    // A new session has no conversation to read; the draft stands alone.
  }
  const said = (answers ?? []).map(a => a.answer ?? '').join('\n')
  const timeoutMs = original.length > 20_000 ? 570_000 : 180_000
  let bad: string[] = []
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await onStep(attempt === 0 ? 'Improving your prompt' : 'Fixing a detail that got changed')
    const prompt = request({ shown, recent, answers, problems: bad })
    const { text, model } = await callModel($, prompt, timeoutMs, signal)
    const reply = parseReply(text)
    if (!reply) {
      bad = ['the reply was not the complete JSON object asked for']
      continue
    }
    if (reply.action === 'keep') return { ...reply, model }
    if (reply.action === 'ask') {
      if (!answers) return { ...reply, model }
      bad = ['questions are finished: use "rewrite"']
      continue
    }
    bad = problems({ prompt: reply.prompt, draft: original, known: `${recent}\n${said}`, blocks, shown })
    if (bad.length === 0) return { ...reply, prompt: restore(reply.prompt, blocks), model }
  }
  throw new Error(`the rewrite failed its check (${(bad[0] ?? 'unknown').slice(0, 120)})`)
}

async function think($: Engine, draft: Draft, answers: Answer[] | null, isMine: () => boolean) {
  const { original, source } = draft
  const cut = new AbortController()
  stop = cut
  try {
    const step = async (text: string) => {
      if (isMine()) await show($, { kind: 'working', step: text, original, source })
    }
    const out = await compose($, original, answers, cut.signal, step)
    if (!isMine()) return
    if (out.action === 'ask') {
      await show($, { kind: 'ask', questions: out.questions, answers: [], original, source })
    } else if (out.action === 'keep' || out.prompt.trim() === original.trim()) {
      await close($, draft, `Left as it is. ${out.why}`.trim())
    } else {
      await show($, {
        kind: 'result',
        better: out.prompt,
        why: out.why,
        model: out.model,
        note: '',
        original,
        source,
      })
    }
  } catch (error) {
    if (!isMine()) return
    const why = error instanceof Error ? error.message : 'something went wrong'
    await close($, draft, `Your draft is unchanged: ${why}.`)
  }
}

async function begin($: Engine, draft: Draft, isMine: () => boolean) {
  const { original } = draft
  if (isPlainReply(original)) {
    return close($, draft, 'Left as it is: short replies work best unchanged.')
  }
  if (isSlashCommand(original)) {
    return close($, draft, 'Left as it is: rewording a slash command would break it.')
  }
  if (hasCollapsedPaste(original)) {
    return close(
      $,
      draft,
      "Your draft is unchanged: it holds a collapsed paste or image that I can't read or safely move.",
    )
  }
  await think($, draft, null, isMine)
}

const fromBox = ($: Engine) =>
  once(async isMine => {
    const last = await read($, undoAtom)
    const shown = (await $.prompt.read()).text
    await setUndo($, null)
    // A long text this mod put there may read back folded: use the whole of it.
    const original = withoutCommand(last && shown === last.shown ? last.sent : shown)
    if (original.trim() === '') return show($, { kind: 'empty' }).then(() => {})
    await begin($, { original, source: 'box' }, isMine)
  })

const fromText = ($: Engine, original: string) =>
  once(async isMine => {
    await setUndo($, null)
    await begin($, { original, source: 'typed' }, isMine)
  })

const cancel = async ($: Engine, draft: Draft) => {
  lock = null
  stop.abort()
  await close($, draft, 'Cancelled. Your draft is unchanged.')
}

/** Answers question `index` once: a second click on it finds it already answered. */
const answer = ($: Engine, index: number, text: string | null) =>
  once(async isMine => {
    const view = await read($, viewAtom)
    if (view.kind !== 'ask' || view.answers.length !== index) return
    const question = view.questions[index]?.question ?? ''
    const answers = [...view.answers, { question, answer: text }]
    if (answers.length < view.questions.length) {
      await show($, { ...view, answers })
      return
    }
    await think($, { original: view.original, source: view.source }, answers, isMine)
  })

/** Puts the better prompt in the box. It is never sent: that stays with the person. */
const use = ($: Engine, text: string, after = 'In your prompt box. Press send when you are ready.') =>
  once(async () => {
    const view = await read($, viewAtom)
    if (view.kind !== 'result' && view.kind !== 'edit') return
    if (text.trim() === '') return
    const before = (await $.prompt.read()).text
    if (hasCollapsedPaste(before)) {
      await show($, {
        ...view,
        kind: 'result',
        better: text,
        note: 'Your prompt box now holds a paste or image I could not bring back, so I left it alone. Press Copy instead.',
      })
      return
    }
    // An empty read may also mean a box that cannot be read: appending never wipes it.
    const filled = await fill($, text, before === '' ? 'append' : 'replace')
    if (!filled.isFilled) {
      await show($, {
        ...view,
        kind: 'result',
        better: text,
        note: "The prompt box didn't confirm it took this. Check it, or press Copy and paste it yourself.",
      })
      return
    }
    edited = null
    await setUndo(
      $,
      filled.text === ''
        ? null
        : { text: before || view.original, label: 'Undo', sent: text, shown: filled.text },
    )
    await show($, { kind: 'idle', note: after })
  })

const undo = ($: Engine) =>
  once(async () => {
    const last = await read($, undoAtom)
    if (!last) return
    const box = (await $.prompt.read()).text
    const now = box === last.shown ? last.sent : box
    if (hasCollapsedPaste(box) && box !== last.shown) {
      await show($, {
        kind: 'idle',
        note: `Your prompt box holds a new paste or image, so I left it alone. Clear it, then press ${last.label}.`,
      })
      return
    }
    const filled = await fill($, last.text, 'replace')
    if (!filled.isFilled) {
      await show($, { kind: 'idle', note: "The prompt box didn't take it. Try again." })
      return
    }
    const label = last.label === 'Undo' ? 'Redo' : 'Undo'
    await setUndo($, now === '' ? null : { text: now, label, sent: last.text, shown: filled.text })
    await show($, {
      kind: 'idle',
      note: label === 'Redo' ? 'Your original is back.' : 'The better prompt is back.',
    })
  })

const copy = async ($: Engine, text: string) => {
  const done = await $.ui.copy({ text })
  $.ui.toast(done.isCopied ? 'Copied.' : "Couldn't copy: select the text instead.")
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'prompt-master',
      description: 'Improve a rough prompt before you send it',
      argumentHint: '[your rough prompt]',
      immediate: true,
    })
    // A reload ends whatever was running, so a card must not wait on it forever.
    const view = await read($, viewAtom)
    if (view.kind === 'working') {
      await close($, view, 'Interrupted. Your draft is unchanged.')
    }
    return next(e)
  })

  on('command.run', { command: 'prompt-master' }, async ($, e) => {
    const text = e.args.trim() === '' ? '' : e.args
    if ((await $.session.surfaces()).length === 0) {
      // Nothing draws here (claude -p): answer in text, every question skipped.
      const original = text
      if (original === '') return { text: 'Type your rough prompt after /prompt-master.' }
      if (isPlainReply(original) || isSlashCommand(original)) return { text: original }
      const quiet = async () => {}
      const { signal } = new AbortController()
      try {
        let out = await compose($, original, null, signal, quiet)
        if (out.action === 'ask') {
          const skipped = out.questions.map(q => ({ question: q.question, answer: null }))
          out = await compose($, original, skipped, signal, quiet)
        }
        const better = out.action === 'keep' ? original : out.prompt
        return { text: `${better}\n\n---\nWhat changed: ${out.why} (${out.model})` }
      } catch (error) {
        const why = error instanceof Error ? error.message : 'something went wrong'
        return { text: `Nothing changed: ${why}.` }
      }
    }
    const view = await read($, viewAtom)
    if (lock || (view.kind !== 'idle' && view.kind !== 'empty')) {
      if (text !== '') {
        const box = await $.prompt.read()
        const filled = await fill($, (box.text === '' ? '' : '\n\n') + text, 'append')
        if (!filled.isFilled) return { text: `Finish the open card first. Your text:\n${text}`, isTextDisplayOnly: true }
      }
      return { text: 'Finish or close the open Prompt Master card first.', isTextDisplayOnly: true }
    }
    // Started apart from the command, so the prompt box is free while it works.
    $.clock.after(1, () => (text === '' ? fromBox($) : fromText($, text)))
    return { text: 'Prompt Master is working just above your prompt box.', isTextDisplayOnly: true }
  })

  // Once a prompt is sent, the note and Undo about it are out of date.
  on('prompt.submit', async ($, e, next) => {
    const sent = await next(e)
    if (e.origin.kind !== 'plugin') {
      await setUndo($, null)
      await update($, viewAtom, view => (view.kind === 'idle' ? IDLE : view))
    }
    return sent
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    const { Box, Button, Input, Text } = $.ui.resolve(e)
    const view = await read($, viewAtom)
    const undoable = await read($, undoAtom)

    if (view.kind === 'idle') {
      return (
        <Box gap="sm" alignItems="center" flexWrap="wrap">
          <Button key="start" label={NAME} onPress={() => fromBox($)} />
          {undoable && (
            <Button key="undo" label={undoable.label} onPress={() => undo($)} />
          )}
          {view.note !== '' && <Text dimColor>{view.note}</Text>}
        </Box>
      )
    }

    if (view.kind === 'working') {
      return (
        <Box gap="sm" alignItems="center" flexWrap="wrap">
          <Text>{`✦ ${view.step}… this can take up to a minute.`}</Text>
          <Button key="cancel" label="Cancel" onPress={() => cancel($, view)} />
        </Box>
      )
    }

    if (view.kind === 'empty') {
      return (
        <Box flexDirection="column" gap="sm">
          <Text>I see no text in your prompt box. Type or paste a rough prompt here:</Text>
          <Input
            key="typed"
            placeholder="Your rough prompt"
            rows={3}
            autoFocus
            submitLabel="improve"
            onSubmit={text => {
              if (text.trim() !== '') return fromText($, text)
            }}
          />
          <Box>
            <Button key="close" label="Close" onPress={() => show($, IDLE)} />
          </Box>
        </Box>
      )
    }

    if (view.kind === 'ask') {
      const index = view.answers.length
      const asked = view.questions[index]
      if (!asked) return next(e)
      return (
        <Box flexDirection="column" gap="sm">
          <Text dimColor>{`✦ Question ${index + 1} of ${view.questions.length}`}</Text>
          <Text weight="semibold">{asked.question}</Text>
          <Box gap="sm" flexWrap="wrap">
            {asked.options.map((option, n) => (
              <Button
                key={`q${index}-${n}`}
                label={option}
                onPress={() => answer($, index, option)}
              />
            ))}
            <Button key={`q${index}-skip`} label="Skip" dimColor onPress={() => answer($, index, null)} />
          </Box>
          <Input
            key={`q${index}-own`}
            placeholder="Or type your own answer and press Enter"
            submitLabel="answer"
            onSubmit={text => {
              if (text.trim() !== '') return answer($, index, text.trim())
            }}
          />
          <Box>
            <Button key="cancel" label="Cancel" dimColor onPress={() => cancel($, view)} />
          </Box>
        </Box>
      )
    }

    if (view.kind === 'rescue') {
      return (
        <Box flexDirection="column" gap="sm">
          <Text>{view.note}</Text>
          <Text>{preview(view.text, EDITOR_ROOM)}</Text>
          <Box gap="sm">
            <Button key="copy" label="Copy" variant="primary" onPress={() => copy($, view.text)} />
            <Button key="close" label="Close" onPress={() => show($, IDLE)} />
          </Box>
        </Box>
      )
    }

    if (view.kind === 'edit') {
      return (
        <Box flexDirection="column" gap="sm">
          <Text weight="semibold">Edit the better prompt</Text>
          <Input
            key="edit"
            value={view.better}
            rows={10}
            autoFocus
            submitLabel="use this"
            onInput={text => {
              edited = text
            }}
            onSubmit={text => use($, text)}
          />
          <Box gap="sm">
            <Button key="use" label="Use this" variant="primary" onPress={() => use($, edited ?? view.better)} />
            <Button
              key="back"
              label="Back"
              onPress={() => show($, { ...view, kind: 'result', better: edited?.trim() ? edited : view.better })}
            />
            <Button key="keep" label="Keep mine" onPress={() => close($, view, 'Kept your original.')} />
          </Box>
        </Box>
      )
    }

    const edit = () => {
      edited = null
      return view.better.length > EDITOR_ROOM
        ? use($, view.better, 'It is long, so edit it right in your prompt box.')
        : show($, { ...view, kind: 'edit' })
    }
    return (
      <Box flexDirection="column" gap="sm">
        <Text weight="semibold">Better prompt</Text>
        <Box borderStyle="round" paddingX="sm">
          <Text>{preview(view.better, 4_000)}</Text>
        </Box>
        <Text dimColor>{`What changed: ${view.why || 'clearer wording.'} (${view.model})`}</Text>
        {view.note !== '' && <Text color="warning">{view.note}</Text>}
        <Box gap="sm" flexWrap="wrap">
          <Button key="use" label="Use this" variant="primary" onPress={() => use($, view.better)} />
          <Button key="edit" label="Edit" onPress={edit} />
          <Button key="keep" label="Keep mine" onPress={() => close($, view, 'Kept your original.')} />
          {view.note !== '' && <Button key="copy" label="Copy" onPress={() => copy($, view.better)} />}
        </Box>
        <Text dimColor>Your original</Text>
        <Text dimColor>{preview(view.original, 1_000)}</Text>
      </Box>
    )
  })
}
