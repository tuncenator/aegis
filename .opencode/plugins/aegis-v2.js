// Aegis adapter for OpenCode v2 (plugin API 2.x).
//
// v2 plugins export a definition object ({ id, setup }) instead of v1's
// factory function, so OpenCode v2 refuses aegis.js. aegis.js stays as the
// v1 adapter for MiMo Code and older OpenCode; this file reuses its helpers.
//
// v2 also changes where Aegis can step in. v1 had to force bash/edit/write to
// "ask" through the config hook and then answer the permission.asked event.
// v2 has a permission "evaluate" hook that runs after OpenCode's own rules
// and before any prompt, and awaits the callback, so Aegis sets the effect
// directly: allow, deny (with a reason), or ask (OpenCode prompts the user).
//
// OpenCode v2 sends shell and edit requests with effect "allow" by default,
// so guarded actions are classified whatever the incoming effect, except an
// explicit deny, which Aegis never loosens. Other actions are classified only
// when OpenCode would prompt anyway (effect "ask"), as in v1.
import { isAbsolute, resolve } from "node:path"

import AegisV1 from "./aegis.js"

const { defaultAegisRoot, parseAegisDecision, runAegis } = AegisV1

// v2 permission actions that Aegis classifies even when OpenCode allows them.
// The write tool raises action "edit" too.
const GUARDED_ACTIONS = new Set(["shell", "edit"])

// v2 tool ids to the Claude Code tool names the orchestrator dispatches on.
const TOOL_NAMES = Object.freeze({
  shell: "Bash",
  edit: "Edit",
  write: "Write",
  read: "Read",
  glob: "Glob",
  grep: "Grep",
  webfetch: "WebFetch",
  websearch: "WebSearch",
  subagent: "Task",
})

const MAX_CACHED_CALLS = 512
const HANDLED = Symbol.for("aegis.opencode.v2.handledEvaluations")
const handledEvaluations = globalThis[HANDLED] ??= new WeakSet()

function callKey(sessionID, callID) {
  return `${sessionID}:${callID}`
}

function absolutePath(path, directory) {
  if (typeof path !== "string" || !path) return undefined
  return isAbsolute(path) || !directory ? path : resolve(directory, path)
}

function capitalize(raw) {
  return raw ? raw.slice(0, 1).toUpperCase() + raw.slice(1) : "unknown"
}

// Builds the Claude Code hook payload for one evaluation. `call` is the tool
// call recorded by execute.before ({ tool, input }), when there is one.
function buildV2Payload(evaluation, call, directory, aegisRoot) {
  const input = call?.input && typeof call.input === "object" ? call.input : {}
  const tool = typeof call?.tool === "string" ? call.tool : undefined
  const resources = Array.isArray(evaluation.resources) ? evaluation.resources.map(String) : []
  const base = {
    session_id: String(evaluation.sessionID ?? "opencode"),
    cwd: String(directory ?? aegisRoot),
  }

  if (evaluation.action === "shell") {
    const command = typeof input.command === "string" && tool === "shell"
      ? input.command
      : resources.join("\n")
    return { ...base, tool_name: "Bash", tool_input: { command } }
  }

  if (evaluation.action === "edit") {
    const filePath = absolutePath(input.path ?? input.filePath ?? resources[0], directory)
    if (tool === "write") {
      return {
        ...base,
        tool_name: "Write",
        tool_input: { file_path: filePath, content: String(input.content ?? "") },
      }
    }
    const toolInput = { file_path: filePath }
    if (tool === "edit") {
      if (input.oldString !== undefined) toolInput.old_string = String(input.oldString)
      if (input.newString !== undefined) toolInput.new_string = String(input.newString)
      if (input.replaceAll !== undefined) toolInput.replace_all = Boolean(input.replaceAll)
    }
    return { ...base, tool_name: "Edit", tool_input: toolInput }
  }

  // Anything else (read, external_directory, webfetch, ...): pass the tool's
  // own input, with a path renamed to the file_path the orchestrator reads.
  const toolInput = { ...input }
  const filePath = absolutePath(input.path ?? input.filePath, directory)
  if (filePath) toolInput.file_path = filePath
  return {
    ...base,
    tool_name: TOOL_NAMES[evaluation.action] ?? capitalize(evaluation.action),
    tool_input: toolInput,
  }
}

function createSetup(overrides = {}) {
  return async (ctx) => {
    const options = ctx?.options && typeof ctx.options === "object" ? ctx.options : {}
    const aegisRoot = overrides.aegisRoot ?? options.aegisRoot ?? process.env.AEGIS_ROOT ?? defaultAegisRoot()
    const runner = overrides.runner ?? runAegis
    const directory = ctx?.location?.directory
    const calls = new Map()

    const registrations = await Promise.all([
      ctx.tool.hook("execute.before", (call) => {
        calls.set(callKey(call.sessionID, call.id), { tool: call.tool, input: call.input })
        if (calls.size > MAX_CACHED_CALLS) calls.delete(calls.keys().next().value)
      }),
      ctx.tool.hook("execute.after", (call) => {
        calls.delete(callKey(call.sessionID, call.id))
      }),
      ctx.permission.hook("evaluate", async (evaluation) => {
        if (!evaluation || typeof evaluation !== "object") return
        if (evaluation.effect === "deny") return
        const guarded = GUARDED_ACTIONS.has(evaluation.action)
        if (!guarded && evaluation.effect !== "ask") return
        // A second copy of the plugin sees the same object after the first
        // one decided; classifying again would only double the cost.
        if (handledEvaluations.has(evaluation)) return
        handledEvaluations.add(evaluation)

        const call = evaluation.source?.type === "tool"
          ? calls.get(callKey(evaluation.sessionID, evaluation.source.id))
          : undefined
        try {
          const payload = buildV2Payload(evaluation, call, directory, aegisRoot)
          const decision = parseAegisDecision(await runner(aegisRoot, payload))
          evaluation.effect = decision.decision
          if (decision.decision !== "allow" && decision.reason) evaluation.message = decision.reason
        } catch (error) {
          // Never let a broken classifier run a guarded action unasked.
          evaluation.effect = "ask"
          evaluation.message = `aegis failed: ${error?.message ?? error}`
        }
      }),
    ])

    return async () => {
      calls.clear()
      await Promise.all(registrations.map((registration) => registration?.dispose?.()))
    }
  }
}

const AegisV2Plugin = {
  id: "aegis",
  setup: createSetup(),
}

// Test seams, attached like aegis.js does rather than exported by name.
Object.defineProperty(AegisV2Plugin, "internals", {
  enumerable: false,
  value: Object.freeze({ buildV2Payload, createSetup }),
})

export default AegisV2Plugin
