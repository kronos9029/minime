# Agent Workflow Diagram (System Interaction Flow)

```mermaid
flowchart TD
  User[Telegram User] --> TG[Telegram Bot API]
  TG --> Monitor[Telegram Monitor]
  Monitor --> Handlers[Bot Handlers]
  Handlers --> Callback{Callback query?}

  Callback -- Yes --> Ack[answerCallbackQuery first]
  Ack --> Dispatch[dispatchReplyFromConfig]
  Callback -- No --> Dispatch

  Dispatch --> CmdCore[commands-core]
  CmdCore --> PluginCmd{Plugin command matched first?}

  PluginCmd -- Yes --> MiniCmd[Mini-Me Command Engine]
  MiniCmd --> Guard[DM guard + auth + idempotency + workspace resolve]
  Guard --> CommandType{Command type}

  CommandType -- /add /today /week /start /done /remember /memory /timezone /forgetme --> Crud[DB read/write via repositories]
  Crud --> Outbound[Outbound Telegram Adapter]

  CommandType -- /plan --> Reasoning[Mini-Me Reasoning Orchestrator]
  Reasoning --> BuildCtx[Build context pack from DB]
  BuildCtx --> Backend1[OpenClaw backend agent call]
  Backend1 --> Codex1[Codex CLI]
  Codex1 --> Struct[Parse/validate/repair or deterministic fallback]
  Struct --> Apply[Apply safe actions / create proposals]
  Apply --> Persist[Persist reasoning_runs + reasoning_outputs + events + distilled memories]
  Persist --> Outbound

  CommandType -- Decision callbacks --> Learning[A/B/C/D Learning Flow]
  Learning --> DS[decision_snapshots + pending_user_inputs]
  DS --> SO[solution_memories + solution_outcomes]
  SO --> PP[Update personality_profiles]
  PP --> Outbound

  PluginCmd -- No --> FreeText[Free-text path]
  FreeText --> Prep[runPreparedReply]
  Prep --> Bridge[Phase 6.5 bridge: build Mini-Me DB context]
  Bridge --> ContextData[memories + personality_profiles\nworkspace-scoped, redacted, token-limited]
  ContextData --> ExtraPrompt[Append into extraSystemPrompt]
  ExtraPrompt --> RunReply[runReplyAgent]
  RunReply --> Backend2[OpenClaw backend agent call]
  Backend2 --> Codex2[Codex CLI]
  Codex2 --> Reply[Model reply payload]
  Reply --> Outbound

  Outbound --> TG
  TG --> User

  Services[Service loop + cron] --> Auto[Daily briefing + weekly learning-batch]
  Auto --> Reasoning

  DB[(minime.sqlite)] --- Crud
  DB --- BuildCtx
  DB --- DS
  DB --- SO
  DB --- PP
  DB --- Persist
  DB --- ContextData
```
