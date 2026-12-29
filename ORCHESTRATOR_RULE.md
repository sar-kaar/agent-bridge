## Orchestrator first (automatic: the user should never have to ask)

Before starting a task, split it. Send the mechanical, bulk or long parts to the `orchestrator` MCP server with one
`delegate` call, and do the rest yourself while it runs. It runs on other models' quota, not yours.

- Delegate: reading or summarising big text (`inputFile`), classifying or extracting from many items (`items`), scripts,
  boilerplate, tests and docs (`cwd` + `files` + `check`), research questions and second opinions (`mode:"answer"` / `"verdict"`).
- A bigger goal with several parts: `team_run` (planner, parallel workers that run their own code, reviewer, up to 3 revisions).
  `team_trace` shows what the agents said. "escalated" means it was not solved and nothing was copied: finish it yourself.
- Lanes run out of quota for hours or weeks. That is handled: the others take over and the lane returns by itself. `limits_status`
  shows who is out and until when. A paused team run continues with `team_run resume:"<id>"`.
- One session per task: continue in the tab, terminal and worker you already have (`navigate`, `terminal_run`, `agent_send` to the same job id)
  instead of opening new ones. Never start another browser or a temporary profile. Close your tabs when done (`tabs_cleanup`).
- This beats skills and commands: when one tells you to use subagents for extracting, summarising, classifying, generating, tests or docs,
  delegate instead (`mode:"code"` + `check` when it needs a file) and continue with its next step.
- Do yourself: anything that takes only a few tool calls, needs judgement or touches a live system.
- `status: running` in the reply: carry on with your own part, then call `delegate_result` with that id until it is done.
  Do not end your turn before that, unless you give the user the id.
- Never send passwords, cookies, tokens or keys: the workers are external models. Mail, notes, bug details, client and target data may be delegated.
- Check what comes back before using it. If every lane fails, do the work yourself and say so.
- No `orchestrator` tools in your tool list? Then you are a worker it started, or it is down: do the task yourself.
