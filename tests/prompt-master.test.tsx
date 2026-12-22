import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'
import type { Engine } from 'claude-code/testing'

const BAND = {
  plugin: 'prompt-master',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 40,
    bodyColumns: 100,
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const
const SURFACES = ['desktop', 'terminal'] as const
const usage = { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }

type Say = Partial<{ action: string; questions: unknown[]; prompt: string; why: string }>
const say = (reply: Say) =>
  JSON.stringify({ action: 'rewrite', questions: [], prompt: '', why: 'Clearer.', ...reply })

type World = {
  box: string
  asked: { model: string; prompt: string; maxTokens?: number }[]
  submits: number
  canFill: boolean
  replies: (string | object | 'reject')[]
  shown: () => string
  gate: Promise<void> | null
}
/** Stands for the engine: a prompt box, a conversation and a scripted model. */
function world(on: On, options: { box?: string; replies?: (string | object | 'reject')[]; rows?: object[]; canFill?: boolean; folds?: number } = {}) {
  const w: World = {
    box: options.box ?? '',
    asked: [] as { model: string; prompt: string; maxTokens?: number }[],
    submits: 0,
    canFill: options.canFill ?? true,
    replies: [...(options.replies ?? [])],
    /** A box may fold a long text and read back only a stand-in for it. */
    shown: () => (w.box.length > (options.folds ?? Infinity) ? `[Pasted text #1 +${w.box.length} lines]` : w.box),
    gate: null as Promise<void> | null,
  }
  on('prompt.read', () => ({ value: { text: w.shown(), cursor: 0 } }))
  on('prompt.fill', (_, e) => {
    if (!w.canFill) return { isFilled: false }
    w.box = e.mode === 'append' ? w.box + e.text : e.text
    return { isFilled: true }
  })
  on('prompt.submit', (_, e) => {
    w.submits += 1
    return { text: e.text }
  })
  on('session.messages', () => ({ value: (options.rows ?? []) as never }))
  on('session.surfaces', () => ({ value: ['desktop'] as const }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', () => ({ value: { command: 'prompt-master' } }) as never)
  on('model.complete', async (_, e) => {
    w.asked.push({ model: e.model, prompt: e.prompt, maxTokens: e.maxTokens })
    if (w.gate) await w.gate
    const next = w.replies.shift()
    if (next === undefined) throw new Error('no reply scripted')
    if (next === 'reject') throw new Error('model not allowed')
    if (typeof next === 'object') return { value: { isAnswered: false, usage, ...next } as never }
    return { value: { isAnswered: true, text: next, usage, model: `claude-${e.model}` } }
  })
  return w
}
const open = ($: Engine, surface: (typeof SURFACES)[number]) => $.ui.mount({ ...BAND, surface })
const command = ($: Engine, args: string) =>
  $.command.run({
    command: 'prompt-master',
    args,
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 100 },
  })

for (const surface of SURFACES) {
  test(`${surface}: a rough prompt is asked about, rewritten, used and undone`, async ($, on) => {
    const w = world(on, {
      box: 'write smth about my cafe',
      replies: [
        say({ action: 'ask', questions: [
          { question: 'Who is it for?', options: ['Tourists', 'Locals'] },
          { question: 'What tone?', options: ['Warm', 'Formal'] },
        ] }),
        say({ prompt: 'Write a warm post about my cafe for Locals.' }),
      ],
    })
    const ui = await open($, surface)
    await ui.press({ key: 'start' })
    expect(await ui.find({ type: 'Text', text: /Who is it for/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /What tone/ })).toBeUndefined()
    await ui.press({ key: 'q0-1' })
    await ui.input({ key: 'q1-own', text: 'cosy, a bit funny' })
    expect(w.asked[1]?.prompt).toContain('A: Locals')
    expect(w.asked[1]?.prompt).toContain('A: cosy, a bit funny')
    expect(w.box).toBe('write smth about my cafe')
    await ui.press({ key: 'use' })
    expect(w.box).toBe('Write a warm post about my cafe for Locals.')
    await ui.press({ key: 'undo' })
    expect(w.box).toBe('write smth about my cafe')
    await ui.press({ key: 'undo' })
    expect(w.box).toBe('Write a warm post about my cafe for Locals.')
    expect(w.submits).toBe(0)
    await ui.unmount()
  })
}

test('a vague "fix it" carries the conversation to the model', async ($, on) => {
  const w = world(on, {
    box: 'fix it',
    rows: [
      { role: 'user', text: 'The login button on checkout.tsx does nothing', toolUses: [] },
      { role: 'assistant', text: 'The onClick is missing.', toolUses: [] },
    ],
    replies: [say({ prompt: 'Fix the login button in checkout.tsx: its onClick is missing.' })],
  })
  const ui = await open($, 'desktop')
  await ui.press({ key: 'start' })
  expect(w.asked[0]?.prompt).toContain('PERSON: The login button on checkout.tsx does nothing')
  await ui.press({ key: 'keep' })
  expect(w.box).toBe('fix it')
  await ui.unmount()
})

test('a very long prompt is sent whole, comes back whole and draws', async ($, on) => {
  const para = (n: number) => `Paragraph ${n}: ` + `detail ${n} `.repeat(150)
  const long = 'Summarise this.\n\n' + Array.from({ length: 60 }, (_, n) => para(n)).join('\n\n') + '\n\nEND-OF-DRAFT'
  expect(long.length).toBeGreaterThan(80_000)
  const w = world(on, {
    box: long,
    replies: [say({ prompt: 'Summarise the notes below in 5 bullets.\n\n⟦BLOCK 1⟧\n\nEND-OF-DRAFT' })],
  })
  const ui = await open($, 'desktop')
  await ui.press({ key: 'start' })
  expect(w.asked[0]?.prompt).toContain(long.slice(20, 80_000))
  expect(w.asked[0]?.maxTokens).toBe(64_000)
  expect(await ui.find({ type: 'Text', text: /more characters/ })).toBeDefined()
  await ui.press({ key: 'use' })
  expect(w.box).toContain(Array.from({ length: 60 }, (_, n) => para(n)).join('\n\n').trim())
  await ui.unmount()
})

test('code comes back byte for byte', async ($, on) => {
  const code = '```ts\nconst a = "x"  // 1. keep\n\n\nif (a) { run(`${a}`) }\n```'
  const w = world(on, {
    box: `why broken\n\n${code}\n\nin src/app/main.ts`,
    replies: [say({ prompt: 'Explain why this code from src/app/main.ts fails.\n\n⟦BLOCK 1⟧' })],
  })
  const ui = await open($, 'desktop')
  await ui.press({ key: 'start' })
  await ui.press({ key: 'use' })
  expect(w.box).toContain(code)
  await ui.unmount()
})

test('Skip on every question still gives a rewrite', async ($, on) => {
  const q = (question: string) => ({ question, options: ['A', 'B'] })
  const w = world(on, {
    box: 'make a poster',
    replies: [
      say({ action: 'ask', questions: [q('One?'), q('Two?'), q('Three?'), q('Four?')] }),
      say({ prompt: 'Make a poster for [fill this in: the event].' }),
    ],
  })
  const ui = await open($, 'desktop')
  await ui.press({ key: 'start' })
  for (const n of [0, 1, 2]) await ui.press({ key: `q${n}-skip` })
  expect(w.asked.length).toBe(2)
  expect(w.asked[1]?.prompt).toContain('skipped')
  expect(await ui.find({ key: 'use' })).toBeDefined()
  await ui.unmount()
})

test('an empty box opens a field and calls no model', async ($, on) => {
  const w = world(on, { box: '  ', replies: [say({ prompt: 'Better text' })] })
  const ui = await open($, 'desktop')
  await ui.press({ key: 'start' })
  expect(w.asked.length).toBe(0)
  await ui.input({ key: 'typed', text: '   ' })
  expect(w.asked.length).toBe(0)
  await ui.input({ key: 'typed', text: 'rough text' })
  await ui.press({ key: 'keep' })
  expect(w.box).toContain('rough text')
  await ui.unmount()
})

test('double clicks start one run and answer one question', async ($, on) => {
  const w = world(on, {
    box: 'make a logo',
    replies: [
      say({ action: 'ask', questions: [{ question: 'One?', options: ['A', 'B'] }, { question: 'Two?', options: ['C', 'D'] }] }),
    ],
  })
  const ui = await open($, 'desktop')
  await Promise.all([ui.press({ key: 'start' }), ui.press({ key: 'start' }).catch(() => {})])
  expect(w.asked.length).toBe(1)
  await Promise.all([ui.press({ key: 'q0-0' }), ui.press({ key: 'q0-0' }).catch(() => {})])
  expect(await ui.find({ type: 'Text', text: /Two\?/ })).toBeDefined()
  expect(w.asked.length).toBe(1)
  await ui.unmount()
})

test('it shows it is working, and Cancel drops the late reply', async ($, on) => {
  const w = world(on, { box: 'make a logo', replies: [say({ prompt: 'Late' })] })
  let release = () => {}
  w.gate = new Promise<void>(resolve => { release = resolve })
  const ui = await open($, 'desktop')
  const pressed = ui.press({ key: 'start' })
  for (let i = 0; i < 200 && w.asked.length === 0; i += 1) await Promise.resolve()
  while (!(await ui.find({ key: 'cancel' }))) await Promise.resolve()
  await Promise.all([ui.press({ key: 'cancel' }), Promise.resolve().then(release)])
  await pressed
  expect(await ui.find({ key: 'start' })).toBeDefined()
  expect(await ui.find({ key: 'use' })).toBeUndefined()
  expect(w.box).toBe('make a logo')
  await ui.unmount()
})

test('a failure leaves the draft alone and says why', async ($, on) => {
  const limit = { reason: 'api-error', status: 429, error: 'rate_limit' }
  const w = world(on, { box: 'make a logo', replies: [limit, limit] })
  const ui = await open($, 'desktop')
  await ui.press({ key: 'start' })
  expect(await ui.find({ type: 'Text', text: /unchanged: your Claude usage limit/ })).toBeDefined()
  expect(w.box).toBe('make a logo')
  await ui.unmount()
})

test('a model that is not allowed falls to the next strongest', async ($, on) => {
  const w = world(on, { box: 'make a logo', replies: ['reject', 'reject', say({ prompt: 'Design a logo.' })] })
  const ui = await open($, 'desktop')
  await ui.press({ key: 'start' })
  expect(w.asked.map(a => a.model)).toEqual(['opus', 'opus', 'sonnet'])
  expect(await ui.find({ key: 'use' })).toBeDefined()
  await ui.unmount()
})

test('a changed number or a cut reply is retried, then refused', async ($, on) => {
  const w = world(on, {
    box: 'invoice for 1,250.50 BHD to sara@example.com',
    replies: ['{"action":"rewrite","prompt":"Write an inv', say({ prompt: 'Write an invoice for 1250.5 BHD to sara@example.com' })],
  })
  const ui = await open($, 'desktop')
  await ui.press({ key: 'start' })
  expect(await ui.find({ type: 'Text', text: /unchanged: the rewrite failed its check/ })).toBeDefined()
  expect(w.box).toContain('1,250.50')
  await ui.unmount()
})

test('replies, slash commands and collapsed pastes are left as they are', async ($, on) => {
  const w = world(on)
  const ui = await open($, 'desktop')
  for (const box of ['yes', 'Continue.', '/compact now', 'sum [Pasted text #1 +90 lines]']) {
    w.box = box
    await ui.press({ key: 'start' })
    expect(w.box).toBe(box)
    expect(await ui.find({ key: 'start' })).toBeDefined()
  }
  expect(w.asked.length).toBe(0)
  await ui.unmount()
})

test('Edit changes what is used', async ($, on) => {
  const w = world(on, { box: 'make a logo', replies: [say({ prompt: 'Design a logo.' })] })
  const ui = await open($, 'desktop')
  await ui.press({ key: 'start' })
  await ui.press({ key: 'edit' })
  await ui.input({ key: 'edit', text: 'Design a blue logo.', kind: 'change' })
  await ui.press({ key: 'use' })
  expect(w.box).toBe('Design a blue logo.')
  await ui.unmount()
})

test('text typed while it worked is what Undo brings back', async ($, on) => {
  const w = world(on, { box: 'make a logo', replies: [say({ prompt: 'Design a logo.' })] })
  const ui = await open($, 'desktop')
  await ui.press({ key: 'start' })
  w.box = 'make a logo, in blue'
  await ui.press({ key: 'use' })
  await ui.press({ key: 'undo' })
  expect(w.box).toBe('make a logo, in blue')
  await ui.unmount()
})

test('a box that refuses the text keeps the card and offers Copy', async ($, on) => {
  const w = world(on, { box: 'make a logo', canFill: false, replies: [say({ prompt: 'Design a logo.' })] })
  const ui = await open($, 'desktop')
  await ui.press({ key: 'start' })
  await ui.press({ key: 'use' })
  expect(w.box).toBe('make a logo')
  expect(await ui.find({ key: 'copy' })).toBeDefined()
  await ui.unmount()
})

test('/prompt-master works on the text after it and gives it back', async ($, on) => {
  const clock = mock.clock(on)
  const w = world(on, { replies: [say({ prompt: 'Design a logo.' })] })
  const ui = await open($, 'desktop')
  await command($, 'make a logo')
  await clock.advance(10)
  expect(await ui.find({ key: 'use' })).toBeDefined()
  // A second command while the card is open must not lose its text either.
  await command($, 'another idea')
  expect(w.box).toContain('another idea')
  await ui.press({ key: 'keep' })
  expect(w.box).toContain('make a logo')
  expect(w.submits).toBe(0)
  await ui.unmount()
})

test('a model that refuses the reply cap is asked again with a lower one', async ($, on) => {
  const w = world(on, { box: 'make a logo', replies: ['reject', say({ prompt: 'Design a logo.' })] })
  const ui = await open($, 'desktop')
  await ui.press({ key: 'start' })
  expect(w.asked.map(a => [a.model, a.maxTokens])).toEqual([['opus', 64_000], ['opus', 32_000]])
  await ui.unmount()
})

const FAITHFUL: [string, string][] = [
  [
    'write smth for insta about my friends cafe opening friday, 20% off',
    'Act as a social media copywriter. Write an Instagram caption announcing that my friend\'s cafe opens Friday with 20% off. Keep it short and friendly.',
  ],
  [
    'why this no work, C:\\shop\\cart.py line 42, error says "\'(\' was never closed"',
    'Explain why C:\\shop\\cart.py fails at line 42 with the error "\'(\' was never closed", then show the corrected line.',
  ],
  ['اكتب رسالة للزبون ان الجهاز جاهز والسعر 15 دينار', 'اكتب رسالة قصيرة ومهذبة للزبون تخبره أن الجهاز جاهز وأن السعر 15 دينار.'],
  [
    '1. check https://shop.example/a?b=1. 2) then compare v2.1.3 and/or 10:30-11:00',
    'Check https://shop.example/a?b=1, then compare v2.1.3 and/or 10:30-11:00.',
  ],
]
test('faithful rewrites pass the exact-copy check, unfaithful ones do not', async ($, on) => {
  const w = world(on)
  const ui = await open($, 'desktop')
  for (const [draft, prompt] of FAITHFUL) {
    w.box = draft
    w.replies = [say({ prompt })]
    await ui.press({ key: 'start' })
    await ui.press({ key: 'use' })
    expect(w.box).toBe(prompt)
  }
  w.box = 'summarise my notes'
  w.replies = [say({ prompt: 'Summarise https://made.up/x' }), say({ prompt: 'Summarise https://made.up/x' })]
  await ui.press({ key: 'start' })
  expect(await ui.find({ type: 'Text', text: /invented: https:..made.up/ })).toBeDefined()
  await ui.unmount()
})

test('Undo and Redo keep a long text the box folds', async ($, on) => {
  const better = 'Design a logo. ' + 'Detail. '.repeat(50)
  const w = world(on, { box: 'make a logo', folds: 100, replies: [say({ prompt: better })] })
  const ui = await open($, 'desktop')
  await ui.press({ key: 'start' })
  await ui.press({ key: 'use' })
  await ui.press({ key: 'undo' })
  expect(w.box).toBe('make a logo')
  await ui.press({ key: 'undo' })
  expect(w.box).toBe(better)
  await ui.unmount()
})

test('a paste made while it worked is never overwritten', async ($, on) => {
  const paste = 'pasted '.repeat(50)
  const w = world(on, { box: 'make a logo', folds: 100, replies: [say({ prompt: 'Design a logo.' })] })
  const ui = await open($, 'desktop')
  await ui.press({ key: 'start' })
  w.box = paste
  await ui.press({ key: 'use' })
  expect(w.box).toBe(paste)
  expect(await ui.find({ key: 'copy' })).toBeDefined()
  await ui.press({ key: 'keep' })
  w.box = 'make a logo'
  w.replies = [say({ prompt: 'Design a logo.' })]
  await ui.press({ key: 'start' })
  await ui.press({ key: 'use' })
  w.box = paste
  await ui.press({ key: 'undo' })
  expect(w.box).toBe(paste)
  await ui.unmount()
})

test('code without fences must come back unchanged, prose may change', async ($, on) => {
  const code = 'function add(a, b) {\n  total = a + b\n  return total;\n}'
  const changed = say({ prompt: 'Explain this:\n' + code.replace('a + b', 'a - b') })
  const w = world(on, { box: `why wrong\n${code}`, replies: [changed, changed] })
  const ui = await open($, 'desktop')
  await ui.press({ key: 'start' })
  expect(await ui.find({ type: 'Text', text: /missing or changed: total = a . b/ })).toBeDefined()
  w.box = 'help me plan (see below):\nfood; music; and maybe if we can, games: something fun'
  w.replies = [say({ prompt: 'Plan a party with food, music and fun games.' })]
  await ui.press({ key: 'start' })
  expect(await ui.find({ key: 'use' })).toBeDefined()
  await ui.unmount()
})

test('Windows line endings keep instructions apart from code and long notes', async ($, on) => {
  const code = '```js\r\nlet a = 1\r\n```'
  const notes = Array.from({ length: 60 }, (_, n) => `Note ${n} ` + 'word '.repeat(160)).join('\r\n\r\n')
  const w = world(on, {
    box: `summarise pls\r\n\r\n${notes}\r\n\r\nand explain\r\n\r\n${code}`,
    replies: [say({ prompt: 'Summarise the notes, then explain the code.\n\n⟦BLOCK 1⟧\n\n⟦BLOCK 2⟧' })],
  })
  const ui = await open($, 'desktop')
  await ui.press({ key: 'start' })
  await ui.press({ key: 'use' })
  expect(w.box).toContain(notes.trim())
  expect(w.box).toContain(code)
  expect(w.box).not.toContain('summarise pls')
  await ui.unmount()
})
