# Prompt Master

Improves your rough prompt before you send it.

- Press **✦ Prompt Master** in the row above the prompt box, or type `/prompt-master` in front of your draft.
- Answer up to three short questions, or press Skip.
- Read the better prompt, then press **Use this**, **Edit** or **Keep mine**. Undo puts your own text back.

It never sends anything: you always press send yourself. It calls Opus, or Sonnet when Opus is
unavailable, so each run counts toward your plan's usage. Fable may need paid usage credits, so it is off:
to use it, add `'fable'` to `MODELS` in `hooks/register.tsx`. It sends that
model your draft and up to 16,000 characters of the recent conversation, and stores nothing elsewhere.

Rewrite rules are in `hooks/rules.ts`, the interface in `hooks/register.tsx`, tests in `tests/`.
Run the tests with `claude plugin test <this folder>`.

## Install

At the prompt of a terminal session (answer `y` to add the marketplace, then pick a scope):

```
/plugin install prompt-master --marketplace haidermoulay3mk/prompt-master
```

From a shell:

```
claude plugin install prompt-master --marketplace haidermoulay3mk/prompt-master
```

In the desktop app: click + next to the prompt box, then Plugins, Add marketplace with
`haidermoulay3mk/prompt-master`, then Add plugin. Start a new session to see the button.

## License

MIT. See [LICENSE](LICENSE).
