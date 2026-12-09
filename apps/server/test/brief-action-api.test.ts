import {
  type AttentionBrief,
  type BriefAction,
  COMMS_CAPCOM,
  NEW_LOOP,
  OPERATOR_HEADER,
} from "@mc/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type AppDeps, buildApp } from "../src/api.ts";
import { bindCompleteBrief } from "../src/brief/prepare.ts";
import { ChangeBus } from "../src/bus.ts";
import type { CcConfig } from "../src/config.ts";
import { FLIGHT_OPERATOR_ACTOR_HEADER } from "../src/flight/operator-call.ts";
import { attentionItems } from "../src/hud/hud.ts";
import { Store } from "../src/store.ts";
import { liveBriefSeat } from "./brief-fixture.ts";

const required = <T>(value: T | null | undefined): T => {
  if (value == null) throw new Error("Missing fixture value");
  return value;
};

const AT = Date.parse("2026-11-03T12:00:00Z"),
  SHA = "a".repeat(40),
  KEY = "note:decision:target";
const config: CcConfig = {
  operator: { id: "operator", timezone: "UTC" },
  accounts: [{ id: "a", vendor: "claude", alertAt: 85, stopAt: 95 }],
  repos: [{ id: "repo", github: "o/repo", project: 1, statusMap: {}, autonomy: "merge" }],
  loops: [],
  poll: { usageMinutes: 30, githubSeconds: 60 },
  crew: {
    worktrees: "/tmp/wt",
    maxSeats: 2,
    sessions: [
      {
        id: "s",
        repoId: "repo",
        checkout: "/tmp/co",
        seats: [
          { id: "FLIGHT-1", role: "FLIGHT", accountId: "a", model: "x", area: [] },
          { id: "GUIDO-1", role: "GUIDO", accountId: "a", model: "x", area: [] },
        ],
      },
    ],
  },
};
let store: Store;
let apps: ReturnType<typeof buildApp>[];
beforeEach(() => {
  store = new Store(":memory:");
  apps = [];
  liveBriefSeat(store, "FLIGHT-1", "flight", AT);
  liveBriefSeat(store, "GUIDO-1", "target", AT);
  store.addRunCommit({ runId: "target", repoId: "repo", branch: "feature/1", sha: SHA, at: AT });
  store.raiseNote({
    key: "decision:target",
    kind: "ready",
    runId: "target",
    seatId: "GUIDO-1",
    repoId: "repo",
    text: "A fixture operator decision",
    at: AT,
  });
});
afterEach(async () => {
  for (const app of apps) await app.close();
  store.close();
});
const app = (deps: Partial<AppDeps> = {}) => {
  const value = buildApp({
    config,
    store,
    bus: new ChangeBus(),
    now: () => AT,
    operatorToken: "operator-fixture",
    supervisor: {
      status: () => ({ enabled: true, note: null }),
    } as unknown as AppDeps["supervisor"],
    ...deps,
  });
  apps.push(value);
  return value;
};
async function brief(action: BriefAction, key = KEY) {
  const item = attentionItems(config, store, AT).find((entry) => entry.key === key);
  if (!item) throw new Error(`missing source ${key}`);
  const content: AttentionBrief = {
    for: "operator",
    at: AT,
    context: "The fixture needs a real operator choice.",
    ask: "Apply the displayed action?",
    recommendation: "Apply this fully specified action.",
    basis: "Retained fixture source",
    did: [],
    checked: [],
    decision: {
      whyOperator: {
        kind: "reserved-approval",
        explanation: "This action needs the operator's explicit choice.",
      },
      consulted: [],
      costOfDelay: "The fixture remains waiting.",
      waiting: "An explicit operator choice.",
    },
    recommendedOptionId: "apply",
    options: [
      {
        id: "apply",
        label: "Apply",
        answer: "Apply the specified action.",
        consequence: "Perform only the typed displayed action.",
        reversibility: {
          kind: "partly-reversible",
          detail: "Depends on the exact displayed action.",
        },
        action,
      },
      {
        id: "wait",
        label: "Wait",
        answer: "Keep waiting.",
        consequence: "Keep the operator hold.",
        reversibility: { kind: "reversible", detail: "The operator can refresh this choice." },
        action: {
          kind: "attention-hold",
          reason: "Wait for the operator.",
          condition: { kind: "manual" },
        },
      },
    ],
  };
  const bound = await bindCompleteBrief({ config, store, now: () => AT }, item, content, {
    seatId: "FLIGHT-1",
    runId: "flight",
  });
  store.addBrief({ key, ...bound });
  const saved = required(store.briefs().get(key));
  return {
    briefId: required(saved.id),
    sourceRevision: required(saved.binding).sourceRevision,
    optionId: "apply",
    requestId: "request-one",
  };
}
const post = (
  a: ReturnType<typeof app>,
  payload: object,
  key = KEY,
  headers: Record<string, string> = {},
) =>
  a.inject({
    method: "POST",
    url: `/api/attention/${encodeURIComponent(key)}/choice`,
    headers: { [OPERATOR_HEADER]: "operator-fixture", ...headers },
    payload,
  });

it("2595 still lets the operator answer a brief saved with a reason principle 2 has since retired", async () => {
  const request = await brief({ kind: "record-decision" });
  const saved = required(store.briefs().get(KEY));
  store.addBrief({
    key: KEY,
    ...saved,
    decision: {
      ...required(saved.decision),
      whyOperator: { kind: "security-exception" as never, explanation: "Saved before the change." },
    },
  });
  const response = await post(app(), {
    ...request,
    briefId: required(store.briefs().get(KEY)?.id),
  });
  expect(response.statusCode, response.body).toBe(200);
});

it("records a displayed floor grant only through the authenticated existing operator route", async () => {
  const request = await brief({
    kind: "floor-grant",
    rule: "repo-rules",
    scope: "fixture exact scope",
    until: new Date(AT + 60_000).toISOString(),
    reason: "Explicit fixture grant",
  });
  const a = app();
  expect(
    (await a.inject({ method: "POST", url: `/api/attention/${KEY}/choice`, payload: request }))
      .statusCode,
  ).toBe(401);
  expect(store.getSetting("flight.approvals")).toBeNull();
  const response = await post(a, request);
  expect(response.statusCode).toBe(200);
  expect(response.json()).toMatchObject({ state: "applied" });
  expect(store.getSetting("flight.approvals")).toContain("fixture exact scope");
  expect(store.flightDecisions(0, 10)).toContainEqual(
    expect.objectContaining({ kind: "approval", basis: "Explicit fixture grant" }),
  );
});
it("requires the operator for a genuine decision even when its action only records a local decision", async () => {
  const request = await brief({ kind: "record-decision" });
  const a = app();
  const response = await post(a, request, KEY, {
    [FLIGHT_OPERATOR_ACTOR_HEADER]: JSON.stringify({ seatId: "FLIGHT-1", runId: "flight" }),
  });
  expect(response.statusCode).toBe(403);
  expect(response.json()).toMatchObject({ state: "refused" });
  expect(store.acks().has(KEY)).toBe(false);
  expect(store.flightDecisions(0, 10)).toEqual([]);
  expect((await post(a, { ...request, requestId: "operator-answer" })).json()).toMatchObject({
    state: "applied",
  });
});

it("keeps delegated FLIGHT provenance on protected grants, while the direct operator route remains usable", async () => {
  const action = {
    kind: "floor-grant" as const,
    rule: "repo-rules" as const,
    scope: "fixture",
    until: new Date(AT + 60_000).toISOString(),
    reason: "Explicit fixture grant",
  };
  const request = await brief(action),
    a = app();
  const response = await post(a, request, KEY, {
    [FLIGHT_OPERATOR_ACTOR_HEADER]: JSON.stringify({ seatId: "FLIGHT-1", runId: "flight" }),
  });
  expect(response.statusCode).toBe(403);
  expect(response.json()).toMatchObject({ state: "refused" });
  expect(store.getSetting("flight.approvals")).toBeNull();
  const accepted = await post(a, { ...request, requestId: "actual-operator-choice" });
  expect(accepted.statusCode, accepted.body).toBe(200);
  expect(accepted.json()).toMatchObject({ state: "applied", actor: { operator: true } });
  const refusedAgain = await post(a, request, KEY, {
    [FLIGHT_OPERATOR_ACTOR_HEADER]: JSON.stringify({ seatId: "FLIGHT-1", runId: "flight" }),
  });
  expect(refusedAgain.statusCode).toBe(403);
  expect(refusedAgain.json()).toMatchObject({ state: "refused" });
  const { kind: _kind, ...payload } = action;
  expect(
    (
      await a.inject({
        method: "POST",
        url: "/api/flight/approvals",
        headers: { [OPERATOR_HEADER]: "operator-fixture" },
        payload,
      })
    ).statusCode,
  ).toBe(200);
});
it.each(["review-resume", "review-rework"] as const)(
  "dispatches %s to the displayed review park with the existing engine hook",
  async (kind) => {
    store.setRunLoop("target", {
      ...NEW_LOOP,
      phase: "parked",
      hold: { kind: "review", reason: "Findings", ended: false, worktree: null, wake: false },
    });
    const request = await brief(
      kind === "review-resume"
        ? { kind, runId: "target", sha: SHA }
        : { kind, runId: "target", sha: SHA, text: "Address the displayed findings." },
    );
    const onOperatorMessage = vi.fn(async (_run, _by, options) => {
      if (options?.beforeLift) await options.beforeLift();
      return { lifted: true as const };
    });
    const a = app({ engine: { status: () => ({ on: true, note: null }), onOperatorMessage } });
    const response = await post(a, request);
    expect(response.statusCode).toBe(200);
    expect(onOperatorMessage).toHaveBeenCalledWith("target", "CAPCOM", expect.any(Object));
    if (kind === "review-rework")
      expect(
        store.comms(0, "target").some((line) => line.text === "Address the displayed findings."),
      ).toBe(true);
  },
);
it("does not release a choice for replay after a rework message was stored but waking was refused", async () => {
  store.setRunLoop("target", {
    ...NEW_LOOP,
    phase: "parked",
    hold: { kind: "review", reason: "Findings", ended: false, worktree: null, wake: false },
  });
  const request = await brief({
    kind: "review-rework",
    runId: "target",
    sha: SHA,
    text: "Address the displayed findings.",
  });
  const onOperatorMessage = vi.fn(async (_run, _by, options) => {
    await options?.beforeLift?.();
    return { lifted: false as const, reason: "held" as const };
  });
  const a = app({ engine: { status: () => ({ on: true, note: null }), onOperatorMessage } });
  expect((await post(a, request)).json()).toMatchObject({ state: "unknown" });
  expect(store.comms(0, "target")).toHaveLength(1);
  expect((await post(a, request)).json()).toMatchObject({ state: "unknown" });
  expect(onOperatorMessage).toHaveBeenCalledOnce();
});

it("dispatches a run controller verdict with exact head and evidence, preserving independence", async () => {
  store.setRunLoop("target", {
    ...NEW_LOOP,
    phase: "parked",
    hold: { kind: "controller-check", reason: "Check", ended: false, worktree: null, wake: false },
    controllerCheck: { sha: SHA, from: "ci", pass: false },
    touches: { sha: SHA, paths: ["apps/server/src/flight/tools.ts"] },
  });
  const request = await brief({
    kind: "controller-check",
    target: { kind: "run", runId: "target", sha: SHA },
    verdict: "pass",
    evidence: "fixture receipt",
  });
  const controllerCheck = vi.fn(async () => ({ lifted: true as const }));
  const a = app({
    engine: {
      status: () => ({ on: true, note: null }),
      onOperatorMessage: vi.fn(),
      controllerCheck,
    },
  });
  const response = await post(a, request, KEY, {
    [FLIGHT_OPERATOR_ACTOR_HEADER]: JSON.stringify({ seatId: "FLIGHT-1", runId: "flight" }),
  });
  expect(response.statusCode).toBe(403);
  expect(response.json()).toMatchObject({ state: "refused" });
  expect(controllerCheck).not.toHaveBeenCalled();
  const accepted = await post(a, { ...request, requestId: "independent-controller-choice" });
  expect(accepted.statusCode, accepted.body).toBe(200);
  expect(accepted.json()).toMatchObject({ state: "applied" });
  expect(controllerCheck).toHaveBeenCalledWith("target", "pass", SHA, "Evidence: fixture receipt");
  // A confirmed refusal leaves the real operator free to choose; the normal direct route also retains authority.
  expect(
    (
      await a.inject({
        method: "POST",
        url: "/api/runs/target/controller-check",
        headers: { [OPERATOR_HEADER]: "operator-fixture" },
        payload: { sha: SHA, verdict: "pass", note: "Evidence: fixture receipt" },
      })
    ).statusCode,
  ).toBe(200);
  expect(controllerCheck).toHaveBeenCalledWith("target", "pass", SHA, "Evidence: fixture receipt");
});
it("records an external decision honestly without performing an external operation", async () => {
  const request = await brief({ kind: "record-decision" });
  const response = await post(app(), request);
  expect(response.json()).toMatchObject({
    state: "applied",
    text: "Decision recorded. No external action was performed.",
  });
  expect(store.flightDecisions(0, 10)).toContainEqual(
    expect.objectContaining({
      decision: expect.stringContaining("No external action was performed"),
    }),
  );
});
it("shares attention-hold guards and does not treat a wait as a grant", async () => {
  const request = await brief({
    kind: "attention-hold",
    reason: "Hold this exact decision.",
    condition: { kind: "manual" },
  });
  const response = await post(app(), request);
  expect(response.statusCode).toBe(200);
  expect(store.getSetting("attention-holds")).toContain("Hold this exact decision.");
  expect(store.getSetting("flight.approvals")).toBeNull();
});
it("dispatches run UAT acceptance to the exact displayed PR head without supplying a merge", async () => {
  store.upsertPullRequests(
    "repo",
    [
      {
        repoId: "repo",
        number: 7,
        title: "Fixture PR",
        url: "https://example.test/7",
        branch: "feature/1",
        base: "main",
        ticket: "repo#1",
        state: "open",
        isDraft: false,
        review: null,
        ci: "passing",
        createdAt: AT,
        updatedAt: AT,
        mergedAt: null,
        headSha: SHA,
        mergeable: "MERGEABLE",
      },
    ],
    AT,
  );
  store.setRunLoop("target", {
    ...NEW_LOOP,
    phase: "parked",
    prNumber: 7,
    hold: { kind: "uat", reason: "Operator acceptance", ended: false, worktree: null, wake: false },
    uat: { sha: SHA, from: "ci", accepted: false },
  });
  const request = await brief({
    kind: "uat",
    repoId: "repo",
    number: 7,
    sha: SHA,
    action: "accept",
  });
  const uat = vi.fn(async () => ({ lifted: true as const }));
  const a = app({
    engine: { status: () => ({ on: true, note: null }), onOperatorMessage: vi.fn(), uat },
  });
  const response = await post(a, request);
  expect(response.statusCode).toBe(200);
  expect(uat).toHaveBeenCalledWith("target", "accept", SHA, undefined);
  expect(store.pullRequest("repo", 7)?.state).toBe("open");
});
it.each(["hold", "release"] as const)(
  "shares the run merge-%s service and keeps the configured actor",
  async (action) => {
    store.setRunLoop("target", {
      ...NEW_LOOP,
      phase: "parked",
      hold: {
        kind: "merge-hold",
        reason: "Operator hold",
        ended: false,
        worktree: null,
        wake: false,
      },
      mergeHold: { by: "CAPCOM", reason: "Fixture hold", at: AT },
    });
    const request = await brief({
      kind: "merge-hold",
      target: { kind: "run", runId: "target", sha: SHA },
      action,
      ...(action === "hold" ? { reason: "Explicit displayed reason" } : {}),
    });
    const holdMerge = vi.fn(async () => ({ ok: true as const })),
      releaseMergeHold = vi.fn(async () => ({ ok: true as const }));
    const a = app({
      engine: {
        status: () => ({ on: true, note: null }),
        onOperatorMessage: vi.fn(),
        holdMerge,
        releaseMergeHold,
      },
    });
    const response = await post(a, request);
    expect(response.statusCode).toBe(200);
    if (action === "hold")
      expect(holdMerge).toHaveBeenCalledWith("target", "CAPCOM", "Explicit displayed reason");
    else expect(releaseMergeHold).toHaveBeenCalledWith("target", "CAPCOM");
  },
);
describe("a held PR named by a Comms question", () => {
  const holdRun = (prNumber: number) => {
    store.upsertPullRequests(
      "repo",
      [
        {
          repoId: "repo",
          number: prNumber,
          title: "Held PR",
          url: `https://example.test/${prNumber}`,
          branch: "feature/1",
          base: "main",
          ticket: "repo#1",
          state: "open",
          isDraft: false,
          review: null,
          ci: "passing",
          createdAt: AT,
          updatedAt: AT,
          mergedAt: null,
          headSha: SHA,
          mergeable: "MERGEABLE",
        },
      ],
      AT,
    );
    store.setRunLoop("target", {
      ...NEW_LOOP,
      phase: "parked",
      prNumber,
      hold: {
        kind: "merge-hold",
        reason: "Operator hold",
        ended: false,
        worktree: null,
        wake: false,
      },
      mergeHold: { by: "CAPCOM", reason: "Fixture hold", at: AT },
    });
  };
  const ask = (ticket: string) => {
    store.addComms(
      {
        from: "FLIGHT-1",
        to: COMMS_CAPCOM,
        senderKind: "flight",
        label: "question",
        ticket,
        text: "Release the merge hold?",
        at: AT - 60_000,
      },
      undefined,
    );
    const item = attentionItems(config, store, AT).find(
      (entry) => entry.ticket === ticket && entry.key !== KEY,
    );
    return required(item).key;
  };
  const release = (runId = "target", sha = SHA): BriefAction => ({
    kind: "merge-hold",
    target: { kind: "run", runId, sha },
    action: "release",
  });
  it.each(["repo#7", "repo#1"])("releases the hold on the run of %s", async (ticket) => {
    holdRun(7);
    const key = ask(ticket);
    const request = await brief(release(), key);
    const releaseMergeHold = vi.fn(async () => ({ ok: true as const }));
    const a = app({
      engine: {
        status: () => ({ on: true, note: null }),
        onOperatorMessage: vi.fn(),
        holdMerge: vi.fn(),
        releaseMergeHold,
      },
    });
    const response = await post(a, request, key);
    expect(response.statusCode, response.body).toBe(200);
    expect(releaseMergeHold).toHaveBeenCalledWith("target", "CAPCOM");
  });
  it("refuses a run the item's PR or ticket does not name", async () => {
    holdRun(7);
    store.addRunCommit({ runId: "other", repoId: "repo", branch: "x", sha: SHA, at: AT });
    store.upsertRun({ ...required(store.run("target")), id: "other", ticket: "repo#2" });
    store.setRunLoop("other", { ...NEW_LOOP, prNumber: 9 });
    const key = ask("repo#7");
    await expect(brief(release("other"), key)).rejects.toThrow(
      "The approval target is not this item's run",
    );
  });
  it("refuses a controller-check on a run the item only names through its PR", async () => {
    holdRun(7);
    const key = ask("repo#7");
    await expect(
      brief(
        {
          kind: "controller-check",
          target: { kind: "run", runId: "target", sha: SHA },
          verdict: "pass",
          evidence: "Fixture check.",
        },
        key,
      ),
    ).rejects.toThrow("The approval target is not this item's run");
  });
  it("refuses at dispatch when the head moved after the brief", async () => {
    holdRun(7);
    const key = ask("repo#7");
    const request = await brief(release(), key);
    store.upsertPullRequests(
      "repo",
      [{ ...required(store.pullRequest("repo", 7)), headSha: "b".repeat(40) }],
      AT,
    );
    const releaseMergeHold = vi.fn(async () => ({ ok: true as const }));
    const a = app({
      engine: {
        status: () => ({ on: true, note: null }),
        onOperatorMessage: vi.fn(),
        holdMerge: vi.fn(),
        releaseMergeHold,
      },
    });
    const response = await post(a, request, key);
    expect(response.statusCode).not.toBe(200);
    expect(releaseMergeHold).not.toHaveBeenCalled();
  });
});
it("uses only explicit operator authority to recover the actual runaway breaker", async () => {
  store.setSetting("flight.runaway", JSON.stringify({ at: AT, reason: "Fixture loop" }));
  store.raiseNote({
    key: "flight-runaway",
    kind: "flag",
    runId: null,
    seatId: null,
    repoId: null,
    text: "Fixture runaway",
    at: AT,
  });
  const key = "note:flight-runaway",
    request = await brief({ kind: "breaker-recovery" }, key);
  const response = await post(app(), request, key);
  expect(response.statusCode).toBe(200);
  expect(store.getSetting("flight.runaway")).toBeNull();
  expect(store.flightDecisions(0, 20)).toContainEqual(
    expect.objectContaining({ kind: "hub", about: "runaway breaker" }),
  );
});
it("preserves a handler's strict payload contract and never accepts a producer URL", async () => {
  const request = await brief({ kind: "record-decision" });
  const a = app();
  expect((await post(a, { ...request, action: { url: "/api/flight/approvals" } })).statusCode).toBe(
    400,
  );
  expect(store.briefChoice(required(required(store.briefs().get(KEY)).binding).epoch)).toBeNull();
  expect(store.getSetting("flight.approvals")).toBeNull();
});

it("1389 keeps explicit budget recovery bound to the displayed park and never defaults it", async () => {
  store.setRunLoop("target", {
    ...NEW_LOOP,
    phase: "parked",
    hold: {
      kind: "budget",
      reason: "Fixture budget exhausted",
      ended: false,
      worktree: null,
      wake: false,
    },
  });
  const request = await brief({ kind: "run-resume", runId: "target", parkKind: "budget" });
  expect(store.briefs().get(KEY)?.defaultAt).toBeUndefined();
  const onOperatorMessage = vi.fn(async () => ({ lifted: true as const }));
  const a = app({ engine: { status: () => ({ on: true, note: null }), onOperatorMessage } });
  const response = await post(a, request);
  expect(response.statusCode, response.body).toBe(200);
  expect(onOperatorMessage).toHaveBeenCalledWith("target", "CAPCOM");
});

it("releases a no-effect refusal so a new request can retry the same decision", async () => {
  store.setRunLoop("target", {
    ...NEW_LOOP,
    phase: "parked",
    hold: {
      kind: "budget",
      reason: "Fixture budget exhausted",
      ended: false,
      worktree: null,
      wake: false,
    },
  });
  const request = await brief({ kind: "run-resume", runId: "target", parkKind: "budget" });
  let on = false;
  const onOperatorMessage = vi.fn(async () => ({ lifted: true as const }));
  const a = app({ engine: { status: () => ({ on, note: null }), onOperatorMessage } });
  const denied = await post(a, request);
  expect(denied.statusCode).toBe(409);
  expect(denied.json()).toMatchObject({ state: "refused" });
  expect(onOperatorMessage).not.toHaveBeenCalled();
  on = true;
  const retried = await post(a, { ...request, requestId: "retry-after-service-recovers" });
  expect(retried.statusCode, retried.body).toBe(200);
  expect(retried.json()).toMatchObject({ state: "applied" });
  expect(onOperatorMessage).toHaveBeenCalledOnce();
});

it("keeps an uncertain effect unknown but lets an explicit acknowledgement clear its unchanged item", async () => {
  store.setRunLoop("target", {
    ...NEW_LOOP,
    phase: "parked",
    hold: {
      kind: "budget",
      reason: "Fixture budget exhausted",
      ended: false,
      worktree: null,
      wake: false,
    },
  });
  const request = await brief({ kind: "run-resume", runId: "target", parkKind: "budget" });
  const a = app({
    engine: {
      status: () => ({ on: true, note: null }),
      onOperatorMessage: async () => {
        throw new Error("Effect cannot be confirmed");
      },
    },
  });
  const uncertain = await post(a, request);
  expect(uncertain.json()).toMatchObject({ state: "unknown" });
  store.ack([KEY], AT + 1);
  expect(attentionItems(config, store, AT + 1).find((i) => i.key === KEY)?.acked).toBe(true);
});

it.each([false, true])(
  "answers the exact set-aside question with replacement=%s",
  async (replacement) => {
    const id = store.addQuestion({
      agentId: "GUIDO-1",
      runId: "target",
      text: "The displayed question",
      at: AT,
    });
    store.passQuestion(id, AT);
    const key = `ask:${id}`;
    const request = await brief(
      { kind: "answer", seatId: "GUIDO-1", runId: "target", text: "Use the approved path." },
      key,
    );
    store.setRunLoop("target", {
      ...NEW_LOOP,
      hold: { kind: null, reason: null, ended: false, worktree: "/fixture", wake: false, ask: id },
    });
    const old = required(store.seatSession("GUIDO-1"));
    store.setSeatSession({ ...old, runId: null });
    if (replacement) liveBriefSeat(store, "GUIDO-1", "replacement", AT + 1);
    const replacementBefore = store.run("replacement");
    const message = vi.fn(async () => {});
    const reconcileRun = vi.fn(async () => {});
    const a = app({
      supervisor: {
        status: () => ({ enabled: true, note: null }),
        message,
      } as unknown as AppDeps["supervisor"],
      engine: {
        status: () => ({ on: true, note: null }),
        onOperatorMessage: vi.fn(),
        reconcileRun,
      },
    });
    const response = await post(a, request, key);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({ state: "applied" });
    expect(message).not.toHaveBeenCalled();
    expect(store.question(id)?.answeredAt).toBe(AT);
    expect(store.commsInboxRun("GUIDO-1", "target").map((m) => m.text)).toContain(
      "Use the approved path.",
    );
    expect(reconcileRun).toHaveBeenCalledExactlyOnceWith("target");
    expect(store.commsInboxRun("GUIDO-1", "replacement")).toEqual([]);
    expect(store.run("replacement")).toEqual(replacementBefore);
    expect(store.seatSession("GUIDO-1")?.runId).toBe(replacement ? "replacement" : null);
  },
);

it.each(["preserved-run hold", "seat stop"])(
  "keeps %s in the source binding while replacement work occupies the seat",
  async (guard) => {
    const id = store.addQuestion({
      agentId: "GUIDO-1",
      runId: "target",
      text: "The displayed question",
      at: AT,
    });
    store.passQuestion(id, AT);
    const key = `ask:${id}`;
    const request = await brief(
      { kind: "answer", seatId: "GUIDO-1", runId: "target", text: "Use the approved path." },
      key,
    );
    store.setRunLoop("target", {
      ...NEW_LOOP,
      hold: { kind: null, reason: null, ended: false, worktree: "/fixture", wake: false, ask: id },
    });
    liveBriefSeat(store, "GUIDO-1", "replacement", AT + 1);
    if (guard === "preserved-run hold") {
      store.setRunLoop("target", {
        ...required(store.run("target")?.loop),
        mergeHold: { by: "CAPCOM", reason: "Keep the original hold", at: AT + 1 },
      });
    } else {
      store.setSeatSession({ ...required(store.seatSession("GUIDO-1")), state: "stopped" });
    }
    const message = vi.fn();
    const reconcileRun = vi.fn();
    const a = app({
      supervisor: {
        status: () => ({ enabled: true, note: null }),
        message,
      } as unknown as AppDeps["supervisor"],
      engine: {
        status: () => ({ on: true, note: null }),
        onOperatorMessage: vi.fn(),
        reconcileRun,
      },
    });
    expect((await post(a, request, key)).statusCode).toBe(409);
    expect(store.question(id)?.answeredAt).toBeNull();
    expect(store.commsInboxRun("GUIDO-1", "target")).toEqual([]);
    expect(store.commsInboxRun("GUIDO-1", "replacement")).toEqual([]);
    expect(message).not.toHaveBeenCalled();
    expect(reconcileRun).not.toHaveBeenCalled();
  },
);

it("retains uncertainty after an aside answer is stored but run reconciliation fails", async () => {
  const id = store.addQuestion({
    agentId: "GUIDO-1",
    runId: "target",
    text: "The displayed question",
    at: AT,
  });
  store.passQuestion(id, AT);
  const key = `ask:${id}`;
  const request = await brief(
    { kind: "answer", seatId: "GUIDO-1", runId: "target", text: "Use the approved path." },
    key,
  );
  store.setRunLoop("target", {
    ...NEW_LOOP,
    hold: { kind: null, reason: null, ended: false, worktree: "/fixture", wake: false, ask: id },
  });
  store.setSeatSession({ ...required(store.seatSession("GUIDO-1")), runId: null });
  const reconcileRun = vi.fn(async () => {
    throw new Error("Wake outcome unavailable");
  });
  const a = app({
    engine: { status: () => ({ on: true, note: null }), onOperatorMessage: vi.fn(), reconcileRun },
  });
  const response = await post(a, request, key);
  expect(response.json()).toMatchObject({ state: "unknown" });
  expect(store.question(id)?.answeredAt).toBe(AT);
  expect(store.commsInboxRun("GUIDO-1", "target").map((m) => m.text)).toEqual([
    "Use the approved path.",
  ]);
  expect((await post(a, request, key)).json()).toMatchObject({ state: "unknown" });
  expect(store.commsInboxRun("GUIDO-1", "target")).toHaveLength(1);
  expect(reconcileRun).toHaveBeenCalledExactlyOnceWith("target");
});

it("1389 sends an explicit ordinary answer to the displayed run without an unpark", async () => {
  const request = await brief({
    kind: "answer",
    seatId: "GUIDO-1",
    runId: "target",
    text: "Use the existing approved path.",
  });
  const message = vi.fn(async (_seat, _text, options) => {
    options.beforeWrite();
  });
  const a = app({
    supervisor: {
      status: () => ({ enabled: true, note: null }),
      message,
    } as unknown as AppDeps["supervisor"],
  });
  const response = await post(a, request);
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json()).toMatchObject({
    state: "applied",
    text: "Answer sent to the displayed run.",
  });
  expect(message).toHaveBeenCalledWith(
    "GUIDO-1",
    "Use the existing approved path.",
    expect.objectContaining({
      expectedRunId: "target",
      interrupt: false,
      questions: "none",
      enforcePause: true,
    }),
  );
});

it("1389 answers only the displayed question and leaves other questions unresolved", async () => {
  const first = store.addQuestion({
    agentId: "GUIDO-1",
    runId: "target",
    text: "Displayed question",
    at: AT,
  });
  const second = store.addQuestion({
    agentId: "GUIDO-1",
    runId: "target",
    text: "Other open question",
    at: AT,
  });
  const key = `ask:${first}`,
    request = await brief(
      {
        kind: "answer",
        seatId: "GUIDO-1",
        runId: "target",
        text: "Use the approved path for this question.",
      },
      key,
    );
  const message = vi.fn(async (_seat, _text, options) => {
    options.beforeWrite();
  });
  const a = app({
    supervisor: {
      status: () => ({ enabled: true, note: null }),
      message,
    } as unknown as AppDeps["supervisor"],
  });
  const response = await post(a, request, key);
  expect(response.statusCode, response.body).toBe(200);
  expect(store.question(first)?.answeredAt).toBe(AT);
  expect(store.question(second)?.answeredAt).toBeNull();
  expect(message).toHaveBeenCalledWith(
    "GUIDO-1",
    expect.any(String),
    expect.objectContaining({ questions: "none" }),
  );
});
it("1389 refuses a newly held question source before sending an unrelated answer", async () => {
  const first = store.addQuestion({
    agentId: "GUIDO-1",
    runId: "target",
    text: "Displayed question",
    at: AT,
  });
  const key = `ask:${first}`,
    request = await brief(
      { kind: "answer", seatId: "GUIDO-1", runId: "target", text: "Only the displayed answer." },
      key,
    );
  const second = store.addQuestion({
    agentId: "GUIDO-1",
    runId: "target",
    text: "Another genuine operator question",
    at: AT,
  });
  store.passQuestion(second, AT);
  const message = vi.fn();
  const a = app({
    supervisor: {
      status: () => ({ enabled: true, note: null }),
      message,
    } as unknown as AppDeps["supervisor"],
  });
  const response = await post(a, request, key);
  expect(response.statusCode).toBe(409);
  expect(message).not.toHaveBeenCalled();
  expect(store.question(first)?.answeredAt).toBeNull();
  expect(store.question(second)?.answeredAt).toBeNull();
});

it("1389 invalidates changed canonical escalation question facts before any choice", async () => {
  const initial = {
    id: "repo#99",
    repoId: "repo",
    issueNumber: 99,
    title: "[operator-decision] Choose a budget",
    kind: "operator-decision" as const,
    source: "title" as const,
    openedAt: AT,
    url: "https://example.test/99",
    question: {
      question: "Spend 10 dollars?",
      recommendation: "Cap at 10",
      reasoning_quote: "Known bound",
      effort_sunk: "None",
      default_if_ignored: "Wait",
      answers: ["10", "wait"],
    },
  };
  store.replaceEscalations("repo", [initial]);
  const key = "esc:repo#99";
  const request = await brief({ kind: "record-decision" }, key);
  const oldEpoch = required(required(store.briefs().get(key)).binding).epoch;
  store.replaceEscalations("repo", [
    {
      ...initial,
      question: {
        ...initial.question,
        question: "Spend 10000 dollars?",
        recommendation: "Cap at 10000",
        answers: ["10000", "wait"],
      },
    },
  ]);
  expect(
    attentionItems(config, store, AT).find((item) => item.key === key)?.brief?.state?.freshness,
  ).toBe("stale");
  const response = await post(app(), request, key);
  expect(response.statusCode).toBe(409);
  expect(store.acks().has(key)).toBe(false);
  expect(store.flightDecisions(0, 10)).toEqual([]);
  const refreshed = await brief({ kind: "record-decision" }, key);
  expect(refreshed.sourceRevision).not.toBe(request.sourceRevision);
  expect(required(required(store.briefs().get(key)).binding).epoch).not.toBe(oldEpoch);
  expect(store.briefs().get(key)?.defaultAt).toBeUndefined();
});
it("1389 refuses a recording-only seat-question brief and leaves the passed question visible", async () => {
  const id = store.addQuestion({
    agentId: "GUIDO-1",
    runId: "target",
    text: "Choose the required authority",
    at: AT,
  });
  store.passQuestion(id, AT);
  const key = `ask:${id}`;
  await expect(brief({ kind: "record-decision" }, key)).rejects.toThrow(/typed answer action/);
  expect(store.question(id)?.answeredAt).toBeNull();
  expect(store.briefs().has(key)).toBe(false);
  expect(attentionItems(config, store, AT).find((item) => item.key === key)?.acked).toBe(false);
  expect(store.acks().has(key)).toBe(false);
  expect(store.flightDecisions(0, 10)).toEqual([]);
});
