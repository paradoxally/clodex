# GitHub Copilot provider

clodex can run the Claude models of a GitHub Copilot seat (Claude Opus 5.5, Sonnet 5.5, Haiku 5.5,
Opus 5, Sonnet 5, Haiku 4.5) inside Claude Code, next to the first-party Claude models. Requests
for them are paid from the seat's Copilot AI credits, not from a Claude plan.

## Setup

clodex has no Copilot sign-in of its own yet. It reuses the login OpenCode already holds:

1. Sign in to GitHub Copilot in OpenCode (for a GitHub Enterprise seat, with its enterprise
   domain).
2. Run:

   ```bash
   clodex providers auth github-copilot --from-opencode
   ```

   This reads OpenCode's database (`$XDG_DATA_HOME/opencode/opencode.db`, by default
   `~/.local/share/opencode/opencode.db`) read-only, stores the token in clodex's credential store
   and lists the seat's Claude models. For a GitHub Enterprise login it also records the enterprise
   domain; clodex then sends the token only to `api.githubcopilot.com`, its `*.githubcopilot.com`
   plan hosts, or exactly `copilot-api.<that domain>`. Reading the database needs Node.js 22.13 or later.

   If Copilot later rejects the saved token (HTTP 401), clodex reads OpenCode's login again; when
   OpenCode holds a different token for the same Copilot address, clodex saves it, resends the
   request once, and carries on. Signing in to Copilot in OpenCode again is therefore picked up on
   its own. When OpenCode has nothing newer, or is gone, the 401 reaches Claude Code with a line
   saying to sign in again and re-run this command. The single-model `clodex claude --endpoint`
   launch shows that line but does not re-read OpenCode.

3. Add the models you want as favorites and give each a short name that is **not** a first-party
   Claude id, so Claude Code's own `haiku`/`sonnet`/`opus` keep reaching Anthropic:

   ```bash
   clodex models            # pick the GitHub Copilot models as favorites
   clodex models --alias cp-opus=clodex:github-copilot:claude-opus-5.5
   clodex models --alias cp-sonnet=clodex:github-copilot:claude-sonnet-5.5
   clodex models --alias cp-haiku=clodex:github-copilot:claude-haiku-5.5
   clodex patch             # puts the aliases in /model and the Agent tool's model choices
   ```

   Then use `/model cp-sonnet`, `claude --model cp-opus`, or `model: cp-haiku` in an agent
   definition.

4. Optional: stop Claude Code's "isn't described by this version's model catalog" notice and show a
   readable name, with `modelPicker.options` rows in `~/.claude/settings.json`:

   ```json
   {
     "modelPicker": {
       "options": [
         { "model": "cp-opus", "label": "Opus 5.5 (Copilot)", "description": "GitHub Copilot credits", "behavesAs": "claude-opus-5-5" },
         { "model": "cp-sonnet", "label": "Sonnet 5.5 (Copilot)", "description": "GitHub Copilot credits", "behavesAs": "claude-sonnet-5-5" },
         { "model": "cp-haiku", "label": "Haiku 5.5 (Copilot)", "description": "GitHub Copilot credits", "behavesAs": "claude-haiku-5-5" }
       ]
     }
   }
   ```

## What clodex changes on the way to Copilot

Copilot serves Claude on its own `/v1/messages` endpoint, so these models use clodex's Anthropic
passthrough rather than a translation. The endpoint is stricter than Anthropic's about the request,
so clodex:

- sends Copilot's headers: `X-GitHub-Api-Version`, `Openai-Intent: conversation-edits`,
  `x-initiator` (`user` for a turn you typed, `agent` for a tool-loop continuation) and
  `Copilot-Vision-Request` when an image is attached;
- forwards Claude Code's `anthropic-beta` header in proxy mode too (Copilot accepts
  `context_management` and `tool_addition` blocks only with their betas), minus the
  `advisor-tool-*` and `dangerous-tool-use-*` betas;
- removes what Copilot rejects: the advisor tool, `cache_control.scope`, the top-level
  `thread`, `diagnostics`, `data_flow`, `fallbacks` and `safeguards` fields, and each tool's
  `ownership_metadata`;
- if Copilot still rejects a request with `<field>: Extra inputs are not permitted` or an
  unexpected `anthropic-beta` value, removes that one field or beta and resends once. Each such
  repair is logged as an `upstream_request_repaired` line in `logs/inference-requests.jsonl`, naming
  the field, so a new Claude Code field can be added to the fixed list. A foreground `clodex server`
  also prints it; `clodex claude` keeps it out of Claude Code's screen.

Prompt caching works as on Anthropic, including the one-hour TTL.

## Models, context and cost

The model list comes from the seat's `GET /models`. Only models served on `/v1/messages` with an
`enabled` policy are listed; Copilot's GPT models (`/responses`) and Gemini models
(`/chat/completions`) are not offered yet. The context window reported to Claude Code is the
smaller of the catalog's `max_context_window_tokens` and `max_prompt_tokens` (936,000 for most 1M
models, 136,000 for Haiku 4.5), so Claude Code compacts before Copilot's prompt limit.

Effort levels also come from the catalog: each model offers exactly the levels Copilot lists for it
(`low` through `max` for the 5.x models), and Claude Haiku 4.5, which lists none, offers no effort
setting. After `clodex patch`, `/model` shows the effort selector for the Copilot aliases, and the
chosen level reaches Copilot. If you imported the models with an earlier clodex, run
`clodex providers refresh-models github-copilot` and then `clodex patch`; `clodex patch` alone gives
the 5.x models only `low`, `medium` and `high`.

Prices come from the catalog's default tier: Copilot quotes AI credits per million tokens, and one
credit is one US cent. Some models also have a higher long-context tier (Haiku 5.5 costs five times
as much above 100,000 input tokens); clodex records only the default tier.

## Web search

Claude Code runs the WebSearch tool as a separate request. A Claude Code server-side setting decides
whether that request goes on Claude Haiku or on the session's main model, and Copilot does not run
Anthropic's web search tool. So in proxy mode (the default) clodex sends any search request bound
for a Copilot model to Anthropic instead, as `claude-haiku-5-5` on your own Claude login, exactly as
Claude Code's own Haiku search request would go. Searches therefore cost a little of your Claude
plan, not Copilot credits, and work whichever way that setting points. Each one is logged as a
`web_search_rerouted` line in `logs/inference-requests.jsonl`.

Endpoint mode (`clodex server --endpoint`, `clodex claude --endpoint`) has no Claude login to send
the search to. There a search request on a Copilot model is refused with a message naming proxy
mode, and logged as `web_search_refused`, instead of reaching Copilot.
