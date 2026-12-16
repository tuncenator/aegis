import test from "node:test"
import assert from "node:assert/strict"

import AegisV2Plugin from "../../.opencode/plugins/aegis-v2.js"

const { buildV2Payload, createSetup } = AegisV2Plugin.internals

const ALLOW = { status: 0, stdout: '{"hookSpecificOutput":{"permissionDecision":"allow"}}' }
const ASK = { status: 0, stdout: '{"hookSpecificOutput":{"permissionDecision":"ask","permissionDecisionReason":"git push with force flag"}}' }

// A stand-in for the v2 plugin context: records hook callbacks so a test can
// fire them the way OpenCode does.
function fakeContext(directory = "/repo") {
  const hooks = {}
  const disposed = []
  const register = (domain) => async (name, callback) => {
    hooks[`${domain}.${name}`] = callback
    return { dispose: async () => { disposed.push(`${domain}.${name}`) } }
  }
  return {
    hooks,
    disposed,
    ctx: {
      location: { directory },
      options: {},
      tool: { hook: register("tool") },
      permission: { hook: register("permission") },
    },
  }
}

function evaluation(overrides = {}) {
  return {
    sessionID: "s1",
    agent: "build",
    action: "shell",
    resources: ["git status"],
    source: { type: "tool", messageID: "m1", id: "c1" },
    effect: "allow",
    ...overrides,
  }
}

async function setupWith(runner) {
  const fake = fakeContext()
  const payloads = []
  const cleanup = await createSetup({
    aegisRoot: "/aegis",
    runner: async (_root, payload) => {
      payloads.push(payload)
      return typeof runner === "function" ? runner(payload) : runner
    },
  })(fake.ctx)
  return { ...fake, payloads, cleanup }
}

test("default export is a v2 plugin definition", () => {
  assert.equal(typeof AegisV2Plugin, "object")
  assert.equal(AegisV2Plugin.id, "aegis")
  assert.equal(typeof AegisV2Plugin.setup, "function")
})

test("shell call maps to Bash with the tool's own command", () => {
  const payload = buildV2Payload(
    evaluation({ resources: ["git", "status"] }),
    { tool: "shell", input: { command: "git status" } },
    "/repo",
    "/aegis",
  )
  assert.deepEqual(payload, {
    session_id: "s1",
    cwd: "/repo",
    tool_name: "Bash",
    tool_input: { command: "git status" },
  })
})

test("shell without a recorded call falls back to the resources", () => {
  const payload = buildV2Payload(evaluation({ resources: ["ls", "pwd"] }), undefined, "/repo", "/aegis")
  assert.deepEqual(payload.tool_input, { command: "ls\npwd" })
})

test("edit tool maps to Edit with an absolute path and both strings", () => {
  const payload = buildV2Payload(
    evaluation({ action: "edit", resources: ["src/a.js"] }),
    { tool: "edit", input: { path: "src/a.js", oldString: "a", newString: "b" } },
    "/repo",
    "/aegis",
  )
  assert.deepEqual(payload, {
    session_id: "s1",
    cwd: "/repo",
    tool_name: "Edit",
    tool_input: { file_path: "/repo/src/a.js", old_string: "a", new_string: "b" },
  })
})

test("write tool raises action edit but maps to Write with its content", () => {
  const payload = buildV2Payload(
    evaluation({ action: "edit", resources: ["new.txt"] }),
    { tool: "write", input: { path: "new.txt", content: "abc" } },
    "/repo",
    "/aegis",
  )
  assert.equal(payload.tool_name, "Write")
  assert.deepEqual(payload.tool_input, { file_path: "/repo/new.txt", content: "abc" })
})

test("guarded shell allowed by OpenCode still goes through Aegis", async () => {
  const { hooks, payloads } = await setupWith(ASK)
  await hooks["tool.execute.before"]({ tool: "shell", id: "c1", sessionID: "s1", input: { command: "git push --force" } })
  const request = evaluation({ resources: ["git push --force"] })

  await hooks["permission.evaluate"](request)

  assert.equal(payloads.length, 1)
  assert.deepEqual(payloads[0].tool_input, { command: "git push --force" })
  assert.equal(request.effect, "ask")
  assert.equal(request.message, "git push with force flag")
})

test("Aegis allow turns an ask into allow without a message", async () => {
  const { hooks } = await setupWith(ALLOW)
  const request = evaluation({ effect: "ask" })

  await hooks["permission.evaluate"](request)

  assert.equal(request.effect, "allow")
  assert.equal(request.message, undefined)
})

test("hard deny exit becomes deny with a reason", async () => {
  const { hooks } = await setupWith({ status: 2, stdout: "" })
  const request = evaluation()

  await hooks["permission.evaluate"](request)

  assert.equal(request.effect, "deny")
  assert.equal(request.message, "aegis hard deny")
})

test("an OpenCode deny is never loosened or classified", async () => {
  const { hooks, payloads } = await setupWith(ALLOW)
  const request = evaluation({ effect: "deny" })

  await hooks["permission.evaluate"](request)

  assert.equal(payloads.length, 0)
  assert.equal(request.effect, "deny")
})

test("unguarded actions OpenCode allows are left alone", async () => {
  const { hooks, payloads } = await setupWith(ASK)
  const request = evaluation({ action: "read", resources: ["a.txt"], effect: "allow" })

  await hooks["permission.evaluate"](request)

  assert.equal(payloads.length, 0)
  assert.equal(request.effect, "allow")
})

test("unguarded actions OpenCode would prompt for are classified", async () => {
  const { hooks, payloads } = await setupWith(ALLOW)
  const request = evaluation({ action: "webfetch", resources: ["https://example.com"], effect: "ask" })

  await hooks["permission.evaluate"](request)

  assert.equal(payloads[0].tool_name, "WebFetch")
  assert.equal(request.effect, "allow")
})

test("a failed process never allows, even with allow on stdout", async () => {
  const { hooks } = await setupWith({ status: 1, stdout: ALLOW.stdout, stderr: "classifier failed" })
  const request = evaluation()

  await hooks["permission.evaluate"](request)

  assert.equal(request.effect, "ask")
  assert.equal(request.message, "classifier failed")
})

test("a throwing runner falls back to ask", async () => {
  const { hooks } = await setupWith(() => { throw new Error("spawn failed") })
  const request = evaluation()

  await hooks["permission.evaluate"](request)

  assert.equal(request.effect, "ask")
  assert.match(request.message, /spawn failed/)
})

test("a request is classified once when the plugin is loaded twice", async () => {
  let runs = 0
  const runner = () => { runs += 1; return ALLOW }
  const first = fakeContext()
  const second = fakeContext()
  await createSetup({ aegisRoot: "/aegis", runner })(first.ctx)
  await createSetup({ aegisRoot: "/aegis", runner })(second.ctx)
  const request = evaluation()

  await first.hooks["permission.evaluate"](request)
  await second.hooks["permission.evaluate"](request)

  assert.equal(runs, 1)
})

test("cleanup disposes every hook", async () => {
  const { disposed, cleanup } = await setupWith(ALLOW)

  await cleanup()

  assert.deepEqual(disposed.sort(), ["permission.evaluate", "tool.execute.after", "tool.execute.before"])
})
