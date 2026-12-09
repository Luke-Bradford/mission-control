import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AttentionBrief } from "@mc/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildApp } from "../src/api.ts";
import { ChangeBus } from "../src/bus.ts";
import {
  collectNotifications,
  makeRest,
  notificationsView,
  type Rest,
  sourceReadUrl,
} from "../src/collectors/notifications.ts";
import type { CcConfig } from "../src/config.ts";
import { Store } from "../src/store.ts";

const NOW = Date.parse("2026-10-23T12:00:00Z");
const UPDATED = NOW - 8 * 86400_000;
const KEY = `person:101:${UPDATED}`;
const ROOT = "https://api.github.com/repos/o/shop/issues";
const config: CcConfig = {
  operator: { id: "operator", timezone: "Europe/London" },
  accounts: [],
  loops: [],
  repos: [{ id: "shop", github: "o/shop", project: 1, statusMap: {}, autonomy: "draft" }],
  poll: { usageMinutes: 30, githubSeconds: 60 },
};
let dir: string;
let store: Store;
let updated: number;
let body: string;
const comment = (id: number, text: string) => ({
  id,
  body: text,
  user: { login: "catalogue-helper" },
  created_at: new Date(UPDATED - 1000).toISOString(),
  updated_at: new Date(UPDATED).toISOString(),
  html_url: `https://github.com/o/shop/issues/12#issuecomment-${id}`,
});
const rest: Rest = async (url) => {
  const thread = {
    id: "101",
    reason: "mention",
    updated_at: new Date(updated).toISOString(),
    last_read_at: new Date(UPDATED - 1000).toISOString(),
    repository: { full_name: "o/shop" },
    subject: {
      type: "Issue",
      title: "Review the plan",
      url: `${ROOT}/12`,
      latest_comment_url: `${ROOT}/comments/555`,
    },
  };
  return {
    status: 200,
    headers: new Headers(),
    body: url.includes("/comments?")
      ? Array.from({ length: 25 }, (_, i) => comment(530 + i, `Earlier ${i}`))
      : url === `${ROOT}/comments/555`
        ? comment(555, body)
        : url.endsWith("/threads/101")
          ? thread
          : [thread],
  };
};
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mc-person-"));
  store = new Store(join(dir, "mc.sqlite"));
  updated = UPDATED;
  body = "Please review this plan";
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});
const hydrate = () => collectNotifications(config.repos, store, rest, NOW);
function required<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("Missing fixture value");
  return value;
}
const brief = (): AttentionBrief => ({
  context: "A follow-up",
  recommendation: "Check the plan",
  options: [],
  basis: "Read the thread",
  at: NOW,
  catchUp: {
    kind: "old",
    line: "An old thread needs a decision",
    story: ["A plan was proposed"],
    aware: ["No reply sent"],
  },
  checked: [{ source: "GitHub", finding: "The plan awaits review" }],
  person: {
    source: required(required(store.notification("101")).message).source,
    assessment: ["Review is needed"],
    related: [{ label: "shop#12", url: "https://github.com/o/shop/issues/12" }],
    decisionKey: "decision:plan",
    replies: [{ id: "review", label: "Review", text: "I will review the plan." }],
  },
});
const draft = async () => {
  await hydrate();
  store.addBrief({ key: KEY, ...brief() });
  return required(store.briefs().get(KEY)?.person?.replies?.[0]?.draftId);
};

it("hydrates bounded earlier comments and source identity, with no assessment before FLIGHT briefs it", async () => {
  await hydrate();
  const view = required(notificationsView(config, store, NOW).open[0]);
  expect(view.history).toHaveLength(20);
  expect(view.history?.[0]).toMatchObject({ author: "catalogue-helper", text: "Earlier 5" });
  expect(view.message).toMatchObject({ text: body, source: { kind: "github", messageId: "555" } });
  expect(view.catchUp).toBe("old");
  expect(view.brief).toBeUndefined();
});
it("round-trips legacy and structured briefs, binds drafts and never posts on generation or GET", async () => {
  const id = await draft();
  expect(id).toBeTypeOf("number");
  const legacyId = store.addBrief({
    key: "legacy",
    context: "Legacy",
    recommendation: "Wait",
    options: [],
    basis: "Read",
    at: NOW,
  });
  expect(store.briefs().get("legacy")).toEqual({
    id: legacyId,
    context: "Legacy",
    recommendation: "Wait",
    options: [],
    basis: "Read",
    at: NOW,
  });
  const gh = vi.fn();
  const app = buildApp({ config, store, bus: new ChangeBus(), gh, notificationRest: rest });
  try {
    const view = (await app.inject("/api/notifications")).json().open[0];
    expect(view.brief).toMatchObject({
      catchUp: brief().catchUp,
      person: { assessment: ["Review is needed"] },
    });
    expect(gh).not.toHaveBeenCalled();
  } finally {
    await app.close();
  }
});
it.each(["edit", "arrival"])(
  "refuses a stale reply after source %s, including through the generic draft route",
  async (change) => {
    const id = await draft();
    if (change === "edit") body = "Edited request";
    else updated++;
    const gh = vi.fn();
    const app = buildApp({ config, store, bus: new ChangeBus(), gh, notificationRest: rest });
    try {
      for (const url of [`/api/attention/${KEY}/replies/review/post`, `/api/drafts/${id}/post`]) {
        expect((await app.inject({ method: "POST", url, payload: {} })).statusCode).toBe(409);
      }
      expect(gh).not.toHaveBeenCalled();
      expect(store.drafts()).toHaveLength(1);
    } finally {
      await app.close();
    }
  },
);
it("posts only on explicit approval, makes repeated Post idempotent and records handled-through", async () => {
  await draft();
  const gh = vi.fn(async () => ({ code: 0, stdout: "", stderr: "" }));
  const app = buildApp({
    config,
    store,
    bus: new ChangeBus(),
    gh,
    notificationRest: rest,
    knownSecrets: async () => [],
  });
  try {
    for (let i = 0; i < 2; i++)
      expect(
        (
          await app.inject({
            method: "POST",
            url: `/api/attention/${KEY}/replies/review/post`,
            payload: {},
          })
        ).statusCode,
      ).toBe(200);
    expect(gh).toHaveBeenCalledTimes(1);
    expect(store.notification("101")).toMatchObject({
      handledHow: "replied",
      handledThrough: UPDATED,
    });
    updated++;
    await hydrate();
    expect(required(notificationsView(config, store, NOW).open[0]).key).not.toBe(KEY);
  } finally {
    await app.close();
  }
});
it("keeps a failed post pending and does not mark it handled", async () => {
  await draft();
  const gh = vi.fn(async () => ({ code: 1, stdout: "", stderr: "failure" }));
  const app = buildApp({
    config,
    store,
    bus: new ChangeBus(),
    gh,
    notificationRest: rest,
    knownSecrets: async () => [],
  });
  try {
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/attention/${KEY}/replies/review/post`,
          payload: {},
        })
      ).statusCode,
    ).toBe(502);
    expect(store.drafts()).toHaveLength(1);
    expect(store.notification("101")?.handledAt).toBeNull();
  } finally {
    await app.close();
  }
});

it("never posts Teams replies, records copying locally and supports Let FLIGHT handle it", async () => {
  await hydrate();
  const n = store.notification("101");
  if (!n?.message) throw new Error("Missing message");
  n.message.source.kind = "teams";
  store.upsertNotifications([n], false, NOW);
  store.addBrief({ key: KEY, ...brief() });
  expect(store.drafts()).toEqual([]);
  const gh = vi.fn();
  const app = buildApp({ config, store, bus: new ChangeBus(), gh });
  try {
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/attention/${KEY}/replies/review/post`,
          payload: {},
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/attention/${KEY}/handled`,
          payload: { how: "copied", replyId: "review" },
        })
      ).statusCode,
    ).toBe(200);
    expect(notificationsView(config, store, NOW).handledToday[0]?.how).toBe(
      "reply copied for Teams",
    );
    expect(gh).not.toHaveBeenCalled();
  } finally {
    await app.close();
  }
});
it("does not expose an assessment or copy a reply after the source is edited", async () => {
  await draft();
  const n = store.notification("101");
  if (!n?.message) throw new Error("Missing message");
  n.message.source.revision = "edited";
  store.upsertNotifications([n], false, NOW);
  expect(notificationsView(config, store, NOW).open[0]?.brief).toBeUndefined();
});
it("serializes approval across different replies and draft routes for the same item", async () => {
  await draft();
  const b = brief();
  b.person?.replies?.push({ id: "later", label: "Later", text: "I will check tomorrow." });
  store.addBrief({ key: KEY, ...b });
  let release = () => {};
  let started = () => {};
  const ready = new Promise<void>((r) => {
    started = r;
  });
  let calls = 0;
  const gh = vi.fn(async () => {
    if (++calls === 1) {
      started();
      await new Promise<void>((r) => {
        release = r;
      });
    }
    return { code: 0, stdout: "", stderr: "" };
  });
  const app = buildApp({
    config,
    store,
    bus: new ChangeBus(),
    gh,
    notificationRest: rest,
    knownSecrets: async () => [],
  });
  try {
    const first = app
      .inject({ method: "POST", url: `/api/attention/${KEY}/replies/review/post`, payload: {} })
      .then((r) => r);
    await ready;
    const other = store.briefs().get(KEY)?.person?.replies?.[1]?.draftId;
    expect(
      (await app.inject({ method: "POST", url: `/api/drafts/${other}/post`, payload: {} }))
        .statusCode,
    ).toBe(409);
    release();
    expect((await first).statusCode).toBe(200);
    expect(gh).toHaveBeenCalledTimes(1);
  } finally {
    release();
    await app.close();
  }
});

it("keeps JSON and origin guards on explicit approval and refuses unreadable sources", async () => {
  await draft();
  const gh = vi.fn();
  const app = buildApp({
    config,
    store,
    bus: new ChangeBus(),
    gh,
    notificationRest: async () => {
      throw new Error("unavailable");
    },
  });
  try {
    const url = `/api/attention/${KEY}/replies/review/post`;
    expect(
      (
        await app.inject({
          method: "POST",
          url,
          headers: { "content-type": "text/plain" },
          payload: "{}",
        })
      ).statusCode,
    ).toBe(415);
    expect(
      (
        await app.inject({
          method: "POST",
          url,
          headers: { origin: "https://foreign.example" },
          payload: {},
        })
      ).statusCode,
    ).toBe(403);
    expect((await app.inject({ method: "POST", url, payload: {} })).statusCode).toBe(502);
    expect(gh).not.toHaveBeenCalled();
    expect(store.drafts()).toHaveLength(1);
  } finally {
    await app.close();
  }
});
it("Let FLIGHT handle it records a local handoff with the catalogue promise", async () => {
  await hydrate();
  const gh = vi.fn();
  const app = buildApp({ config, store, bus: new ChangeBus(), gh });
  try {
    const response = await app.inject({
      method: "POST",
      url: `/api/attention/${KEY}/handled`,
      payload: { how: "flight" },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().message).toBe(
      "I will handle catalogue-helper's message: I will check what is needed, draft a reply and bring it back to you before anything is sent.",
    );
    expect(notificationsView(config, store, NOW).handledToday[0]?.how).toBe("with FLIGHT");
    expect(gh).not.toHaveBeenCalled();
  } finally {
    await app.close();
  }
});

it("hydrates and approves a reply when configured owner/repo casing differs", async () => {
  const mixedConfig = { ...config, repos: config.repos.map((r) => ({ ...r, github: "O/Shop" })) };
  await collectNotifications(mixedConfig.repos, store, rest, NOW);
  expect(store.notification("101")?.message?.text).toBe(body);
  store.addBrief({ key: KEY, ...brief() });
  const gh = vi.fn(async () => ({ code: 0, stdout: "", stderr: "" }));
  const app = buildApp({
    config: mixedConfig,
    store,
    bus: new ChangeBus(),
    gh,
    notificationRest: rest,
    knownSecrets: async () => [],
  });
  try {
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/attention/${KEY}/replies/review/post`,
          payload: {},
        })
      ).statusCode,
    ).toBe(200);
    expect(gh).toHaveBeenCalledTimes(1);
    expect(sourceReadUrl("O/Shop", `${ROOT}/comments/555`)).toBe(true);
    for (const url of [
      "http://api.github.com/repos/o/shop/issues/12",
      "https://API.github.com/repos/o/shop/issues/12",
      "https://api.github.com/Repos/o/shop/issues/12",
      "https://api.github.com/repos/o/shop/Issues/12",
      "https://api.github.com/repos/o/shop/issues/0",
      "https://api.github.com/repos/o/shop/issues/12?x=1",
      "https://api.github.com/repos/o/other/issues/12",
    ])
      expect(sourceReadUrl("O/Shop", url)).toBe(false);
  } finally {
    await app.close();
  }
});

it("merges bounded issue and review comment history in time order using GET only", async () => {
  const pullRoot = "https://api.github.com/repos/o/shop/pulls";
  const doFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    expect(init?.method).toBe("GET");
    const url = String(input);
    let result: unknown;
    let headers = {};
    const timed = (id: number) => ({
      ...comment(id, `Earlier ${id}`),
      created_at: new Date(UPDATED - (100 - id) * 1000).toISOString(),
    });
    if (url.includes("/notifications?"))
      result = [
        {
          id: "101",
          reason: "mention",
          updated_at: new Date(UPDATED).toISOString(),
          repository: { full_name: "o/shop" },
          subject: {
            type: "PullRequest",
            title: "Review",
            url: `${pullRoot}/12`,
            latest_comment_url: `${pullRoot}/comments/555`,
          },
        },
      ];
    else if (url === `${pullRoot}/comments/555`) result = comment(555, body);
    else if (url.endsWith("&page=3")) {
      result = [
        ...Array.from({ length: 25 }, (_, i) => timed(i * 2 + 1)),
        comment(555, body),
        { ...timed(99), created_at: new Date(NOW).toISOString() },
      ];
    } else if (url === `${pullRoot}/12/comments?per_page=100`) {
      result = [timed(0)];
      headers = { link: `<${url}&page=3>; rel="last"` };
    } else if (url === `${ROOT}/12/comments?per_page=100`)
      result = Array.from({ length: 25 }, (_, i) => timed(i * 2));
    else throw new Error(`Unexpected URL: ${url}`);
    return new Response(JSON.stringify(result), { headers });
  });
  await collectNotifications(config.repos, store, makeRest("token", doFetch as typeof fetch), NOW);
  expect(store.notification("101")?.history?.map((m) => m.source.messageId)).toEqual(
    Array.from({ length: 20 }, (_, i) => String(30 + i)),
  );
  expect(doFetch.mock.calls.map(([url]) => String(url))).toContain(
    `${pullRoot}/12/comments?per_page=100&page=3`,
  );
});

async function boundPersonChoice(kind: "person-post" | "person-handled", teams = false) {
  await hydrate();
  if (teams) {
    const n = required(store.notification("101"));
    required(n.message).source.kind = "teams";
    store.upsertNotifications([n], false, NOW);
  }
  const { attentionItems } = await import("../src/hud/hud.ts");
  const { bindCompleteBrief } = await import("../src/brief/prepare.ts");
  const source = required(attentionItems(config, store, NOW).find((item) => item.key === KEY));
  const content: AttentionBrief = {
    ...brief(),
    for: "operator",
    ask: "Use the displayed reply?",
    did: [],
    decision: {
      whyOperator: {
        kind: "outside-access",
        explanation: "The operator must approve the external reply or record copying.",
      },
      consulted: [],
      costOfDelay: "The sender continues waiting.",
      waiting: "Explicit reply approval.",
    },
    recommendedOptionId: "reply",
    options: [
      {
        id: "reply",
        label: teams ? "Record copied reply" : "Post reply",
        answer: "Use the displayed reply.",
        consequence: teams
          ? "Record copying locally; no Teams post is performed."
          : "Post the exact source-bound draft.",
        reversibility: {
          kind: "partly-reversible",
          detail: "An external recipient may already have read a posted reply.",
        },
        action:
          kind === "person-post"
            ? { kind, replyId: "review" }
            : { kind, how: "copied", replyId: "review" },
      },
      {
        id: "handled",
        label: "Mark handled",
        answer: "Handle locally.",
        consequence: "Only mark this source handled locally.",
        reversibility: { kind: "reversible", detail: "External unread state is unchanged." },
        action: { kind: "person-handled", how: "marked" },
      },
    ],
  };
  const bound = await bindCompleteBrief({ config, store, now: () => NOW }, source, content, {
    seatId: "fixture-flight",
    runId: "fixture-run",
  });
  store.addBrief({ key: KEY, ...bound });
  const saved = required(store.briefs().get(KEY));
  return {
    briefId: saved.id,
    sourceRevision: saved.binding?.sourceRevision,
    optionId: "reply",
    requestId: "person-choice",
  };
}
it("1389 posts an explicit bound choice through the actual source re-read and draft service", async () => {
  const request = await boundPersonChoice("person-post");
  const gh = vi.fn(async () => ({ code: 0, stdout: "", stderr: "" }));
  const app = buildApp({
    config,
    store,
    bus: new ChangeBus(),
    gh,
    notificationRest: rest,
    knownSecrets: async () => [],
    now: () => NOW,
    operatorToken: "person-operator",
  });
  try {
    const response = await app.inject({
      method: "POST",
      url: `/api/attention/${KEY}/choice`,
      headers: { "x-mc-operator": "person-operator" },
      payload: request,
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({ state: "applied" });
    expect(gh).toHaveBeenCalledOnce();
    expect(store.notification("101")?.handledAt).toBe(NOW);
    expect(store.drafts()).toEqual([]);
  } finally {
    await app.close();
  }
});
it("1389 refuses a source edited remotely during bound reply dispatch without posting", async () => {
  const request = await boundPersonChoice("person-post");
  body = "Edited remote source";
  const gh = vi.fn();
  const app = buildApp({
    config,
    store,
    bus: new ChangeBus(),
    gh,
    notificationRest: rest,
    knownSecrets: async () => [],
    now: () => NOW,
    operatorToken: "person-operator",
  });
  try {
    const response = await app.inject({
      method: "POST",
      url: `/api/attention/${KEY}/choice`,
      headers: { "x-mc-operator": "person-operator" },
      payload: request,
    });
    expect(response.json()).toMatchObject({
      state: "refused",
      text: expect.stringContaining("Source changed"),
    });
    expect(gh).not.toHaveBeenCalled();
    expect(store.notification("101")?.handledAt).toBeNull();
    expect(store.drafts()).toHaveLength(1);
  } finally {
    await app.close();
  }
});
it("1389 records a bound Teams copied reply locally and never posts", async () => {
  const request = await boundPersonChoice("person-handled", true),
    gh = vi.fn();
  const app = buildApp({
    config,
    store,
    bus: new ChangeBus(),
    gh,
    now: () => NOW,
    operatorToken: "person-operator",
  });
  try {
    const response = await app.inject({
      method: "POST",
      url: `/api/attention/${KEY}/choice`,
      headers: { "x-mc-operator": "person-operator" },
      payload: request,
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(gh).not.toHaveBeenCalled();
    expect(notificationsView(config, store, NOW).handledToday[0]?.how).toBe(
      "reply copied for Teams",
    );
  } finally {
    await app.close();
  }
});
