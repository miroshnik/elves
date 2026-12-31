# Claude Code prompt cache TTL

The API caches the start of each request (the prefix) and reads it again for a
tenth of the input price. A cache entry lives for its TTL after the last request
that read it. After a longer pause the next request finds no cache and writes
the whole context again. The flow often pauses: for CI, up to 9 minutes, for a
long test run, for a human who thinks over an answer. So the TTL decides what a
wait costs. Claude Code's reference: [prompt caching, "Cache
lifetime"](https://code.claude.com/docs/en/prompt-caching#cache-lifetime).

## Defaults

Claude Code chooses the TTL of every request by its bucket:

| Bucket                                            | Subscription, within plan usage | Usage credits, API key, cloud provider |
| ------------------------------------------------- | ------------------------------- | -------------------------------------- |
| Main conversation                                 | 1 hour                          | 5 minutes                              |
| Everything else: subagents, workflows, compaction | 5 minutes                       | 5 minutes                              |

So an executor subagent that waits for CI longer than 5 minutes loses its cache.
The main session does too, once a subscription has used up its plan and goes on
with usage credits. Measured in five projects over two weeks: 568 such turns
cost $842, and $384 of that was executor subagents after a CI wait (#665).

## Controls

| Bucket            | Setting in `~/.claude/settings.json` | Variable                                |
| ----------------- | ------------------------------------ | --------------------------------------- |
| Main conversation | `promptCacheTtl`                     | `CLAUDE_CODE_PROMPT_CACHE_TTL`          |
| Everything else   | `subagentPromptCacheTtl`             | `CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL` |

The value is `5m` or `1h`; Claude Code 2.1.242 or later reads it and ignores any
other. A variable wins over its setting. Two more variables cover both buckets:
`ENABLE_PROMPT_CACHING_1H=1` asks for the hour where neither of the above is
set, `FORCE_PROMPT_CACHING_5M=1` forces 5 minutes over everything. A variable
may also be in the `env` block of the settings file.

## Price and when the hour pays off

A cache write costs 1.25× the input price with 5 minutes and 2× with the hour. A
read costs 0.1× with both. After a pause of more than 5 minutes and less than an
hour the hour saves writing the context C again: 1.25·C − 0.1·C = 1.15·C. For
this every written token costs 0.75× more. So the hour pays off if between such
pauses the session writes less than about 1.5 of its context. A turn of an agent
adds a few thousand tokens to a context of 50–150 thousand, so one CI wait in
dozens of turns is enough. It doesn't pay off for short work without such
pauses.

## What the flow does

The owner chooses and pays. The flow only checks and recommends, and
`~/.claude/settings.json` changes only by a command that the owner runs.

- If a bucket has no TTL in a setting or a variable, `elves check -g`,
  `install -g`, `update -g` and the `SessionStart` hook print a line
  `prompt cache TTL:` with the command that sets the hour. An explicit `5m` is a
  choice too, so there is no line. There is none either if `claude` on PATH is
  older than 2.1.242.
- The command is one line for Bun. It copies the file to `settings.json.bak` (or
  `.bak2`, `.bak3`… if that exists), sets the hour only for the keys without an
  accepted value, keeps the other keys and prints what it set. A repeat changes
  nothing. The agent shows it to the user and doesn't run it.
- To keep 5 minutes without the line, set the same keys to `"5m"`.

## How to check

- Run `claude -p "hello" --output-format json` and look at
  `usage.cache_creation`: `ephemeral_1h_input_tokens` were written for the hour,
  `ephemeral_5m_input_tokens` for 5 minutes.
- In a transcript, `~/.claude/projects/<path-with-dashes>/<session>.jsonl`, or
  `<session>/subagents/agent-*.jsonl` for a subagent, every assistant record has
  the same fields in `message.usage.cache_creation`. If a turn after a pause has
  large `cache_creation_input_tokens` and small `cache_read_input_tokens`, the
  cache had expired.
- In a session `/usage` has the line `Prompt cache (main)`: the hit ratio and
  whether the cache is warm.

How a subagent waits is in `skills/ci-wait/SKILL.md`, "Rules around the wait".
