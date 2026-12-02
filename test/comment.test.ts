import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LinearClient } from "../src/client.js";
import { commentCommand } from "../src/commands/comment.js";
import { documentCommand } from "../src/commands/document.js";
import { initiativeCommand } from "../src/commands/initiative.js";
import { issueCommand } from "../src/commands/issue.js";
import { projectCommand } from "../src/commands/project.js";

afterEach(() => vi.unstubAllGlobals());

const ROOT = "a1b2c3d4-abcd-4000-8000-0123456789ab";
const REPLY = "e5f6a7b8-abcd-4000-8000-0123456789ab";
const RESOURCE = "b3c4d5e6-abcd-4000-8000-0123456789ab";
const CONTENT = "f3e4d5c6-abcd-4000-8000-0123456789ab";
const LINK = "https://linear.app/example/initiative/launch-plan/overview#comment-a1b2c3d4";
const BODY = "body ".repeat(200);
const QUOTE = "quote ".repeat(200);
const root = {
  id: ROOT,
  body: BODY,
  quotedText: QUOTE,
  parentId: null,
  url: LINK,
  resolvedAt: null,
  user: { email: "reader@example.com" },
  documentContentId: CONTENT,
};
const reply = { id: REPLY, body: "Reply", parentId: ROOT, externalUser: { displayName: "External reader" } };
const kinds = [["issue", "issues"], ["project", "projects"], ["initiative", "initiatives"], ["document", "documents"]] as const;

interface Call {
  query: string;
  variables: Record<string, unknown>;
}

function stubLinear(responses: Record<string, unknown>): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
    const call = JSON.parse(String(init?.body)) as Call;
    calls.push(call);
    const name = /(?:query|mutation)\s+(\w+)/.exec(call.query)?.[1] ?? "";
    if (!(name in responses)) throw new Error(`unexpected operation ${name}`);
    const response = responses[name];
    const data = typeof response === "function" ? response(call) : response;
    return new Response(JSON.stringify({ data }), { status: 200 });
  }));
  return calls;
}

const page = (nodes: unknown[], cursor: string | null = null) => ({ nodes, pageInfo: { hasNextPage: !!cursor, endCursor: cursor } });
const client = () => new LinearClient({ apiKey: "test-key" });
const resolveTarget = (plural: string) => ({
  ResolveIssue: { issue: { id: RESOURCE } },
  Resolve: { [plural]: page([{ id: RESOURCE, title: "Launch plan", name: "Launch plan" }]) },
});

describe("comment discovery", () => {
  it.each(kinds)("lists %s comments using the resource and content relationships", async (kind, plural) => {
    const calls = stubLinear({ ...resolveTarget(plural), Comments: { comments: page([root, reply]) } });
    const output = await commentCommand(["list", kind, kind === "issue" ? "ENG-123" : "Launch plan", "--fields", "id,quotedText,author,parentId,url", "--full"], client());
    const match = { [kind]: { id: { eq: RESOURCE } } };
    expect(calls.at(-1)?.variables.filter).toEqual(kind === "document"
      ? { documentContent: match }
      : { or: [match, { documentContent: match }] });
    expect(output).toEqual({
      count: "2 of 2 total",
      comments: [
        { id: ROOT, quotedText: QUOTE, author: "reader@example.com", parentId: null, url: LINK },
        { id: REPLY, quotedText: null, author: "External reader", parentId: ROOT, url: null },
      ],
    });
  });

  it("uses a single filtered cursor chain for counting and paging, preserving the paging flags", async () => {
    const calls = stubLinear({
      ...resolveTarget("initiatives"),
      Comments: ({ variables }: Call) => ({
        comments: variables.after ? page([reply]) : page([root], "cursor-1"),
      }),
    });
    const args = ["list", "initiative", "Launch plan", "--include-archived", "--limit", "1", "--fields", "id,body", "--full"];
    expect(await commentCommand(args, client())).toMatchObject({
      count: "1 of 2 total",
      comments: [{ id: ROOT, body: BODY }],
      page: { endCursor: "cursor-1" },
      help: ["Run `linear-axi comment list initiative 'Launch plan' --fields 'id,body' --full --include-archived --limit 1 --after cursor-1` for the next page"],
    });
    expect(calls[1]?.variables).toMatchObject({ first: 1, after: null, includeArchived: true });
    expect(calls[2]?.variables).toMatchObject({ first: 250, after: "cursor-1", filter: calls[1]?.variables.filter });
    expect(calls[2]?.query).toContain("nodes { id }");

    calls.length = 0;
    expect(await commentCommand([...args, "--after", "cursor-1"], client())).toEqual({ count: 1, comments: [{ id: REPLY, body: "Reply" }] });
    expect(calls).toHaveLength(2);
  });

  it("finds replies by the root parent even when given a reply", async () => {
    const calls = stubLinear({ CommentGet: { comment: reply }, Comments: { comments: page([]) } });
    expect(await commentCommand(["list", "thread", REPLY], client())).toMatchObject({ count: 0, comments: "0 replies found" });
    expect(calls.at(-1)?.variables.filter).toEqual({ parent: { id: { eq: ROOT } } });
  });

  it("looks up a comment URL by hash and shows quotes and body previews", async () => {
    const calls = stubLinear({ CommentGet: { comment: { ...root, resolvedAt: "2026-09-02", resolvingCommentId: REPLY } } });
    const output = await commentCommand(["get", LINK], client());
    expect(calls[0]?.variables).toEqual({ hash: "a1b2c3d4" });
    expect(output).toMatchObject({
      comment: {
        id: ROOT, body: expect.stringContaining("(truncated"), quotedText: expect.stringContaining("(truncated"),
        url: LINK, resolvedAt: "2026-09-02", resolvingCommentId: REPLY,
      },
    });
  });
});

describe("comment mutations", () => {
  it.each(kinds)("creates a root on a %s using a resolved parent", async (kind, plural) => {
    const calls = stubLinear({
      ...resolveTarget(plural),
      CommentContent: { target: { documentContentId: CONTENT } },
      CommentCreate: { commentCreate: { success: true, comment: root } },
    });
    const ref = kind === "issue" ? "ENG-123" : "Launch plan";
    const association = kind === "document" ? { documentContentId: CONTENT } : { [`${kind}Id`]: RESOURCE };
    await expect(commentCommand(["create", kind, ref, "--body", "Feedback", "--quote", "Rollout"], client()))
      .resolves.toMatchObject({ result: "comment created", comment: { id: ROOT } });
    expect(calls.at(-1)?.variables).toEqual({ input: { ...association, body: "Feedback", quotedText: "Rollout" } });
  });

  it.each(kinds.slice(0, 3))("can target a %s's backing content explicitly", async (kind, plural) => {
    const calls = stubLinear({
      ...resolveTarget(plural),
      CommentContent: { target: { documentContent: { id: CONTENT } } },
      CommentCreate: { commentCreate: { success: true, comment: root } },
    });
    const ref = kind === "issue" ? "ENG-123" : "Launch plan";
    await commentCommand(["create", kind, ref, "--on-content", "--body", "Feedback"], client());
    expect(calls[1]?.query).toContain(`target: ${kind}(id: $id) { documentContent { id } }`);
    expect(calls[2]?.variables).toEqual({ input: { documentContentId: CONTENT, body: "Feedback" } });
  });

  it("stops before the mutation if the selected resource has no content record", async () => {
    const calls = stubLinear({ ...resolveTarget("documents"), CommentContent: { target: { documentContentId: null } } });
    await expect(commentCommand(["create", "document", "Launch plan", "--body", "Feedback"], client()))
      .rejects.toMatchObject({ code: "VALIDATION_ERROR", message: "This resource has no content to comment on" });
    expect(calls).toHaveLength(2);
  });

  it("replies to the root and uses its exact target when the reference is a child", async () => {
    const calls = stubLinear({
      CommentGet: ({ variables }: Call) => ({ comment: variables.id === ROOT ? { ...root, issueId: RESOURCE } : reply }),
      CommentCreate: { commentCreate: { success: true, comment: reply } },
    });
    await expect(commentCommand(["reply", "e5f6a7b8", "--body", "Follow-up"], client()))
      .resolves.toMatchObject({ result: "comment replied", comment: { id: REPLY, parentId: ROOT } });
    expect(calls.map(({ variables }) => variables)).toEqual([
      { hash: "e5f6a7b8" }, { id: ROOT }, { input: { documentContentId: CONTENT, parentId: ROOT, body: "Follow-up" } },
    ]);
  });

  it("updates and deletes the exact comment using the resolved ID", async () => {
    const dir = await mkdtemp(join(tmpdir(), "linear-axi-test-"));
    try {
      const body = "Revised feedback\n\n- More details\n";
      const path = join(dir, "reply.md");
      await writeFile(path, body);
      const calls = stubLinear({
        CommentGet: { comment: reply },
        CommentUpdate: { commentUpdate: { success: true, comment: { ...reply, body } } },
        CommentDelete: { commentDelete: { success: true, entityId: REPLY } },
      });
      await expect(commentCommand(["update", "e5f6a7b8", "--body-file", path], client()))
        .resolves.toMatchObject({ result: "comment updated", comment: { id: REPLY, body } });
      expect(calls[1]?.variables).toEqual({ id: REPLY, input: { body } });
      await expect(commentCommand(["delete", "e5f6a7b8"], client()))
        .resolves.toEqual({ result: "comment deleted", comment: { id: REPLY } });
      expect(calls[3]?.variables).toEqual({ id: REPLY });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("resolves with a reply and reopens that root when given its child", async () => {
    const calls = stubLinear({
      CommentGet: { comment: reply },
      CommentResolve: { commentResolve: { success: true, comment: { ...root, resolvingCommentId: REPLY, resolvedAt: "2026-09-02" } } },
      CommentUnresolve: { commentUnresolve: { success: true, comment: root } },
    });
    await expect(commentCommand(["resolve", REPLY, "--resolution", "e5f6a7b8"], client()))
      .resolves.toMatchObject({ result: "comment resolved", comment: { id: ROOT, resolvingCommentId: REPLY, resolvedAt: "2026-09-02" } });
    expect(calls[2]?.variables).toEqual({ id: ROOT, resolvingCommentId: REPLY });
    await expect(commentCommand(["unresolve", REPLY], client()))
      .resolves.toMatchObject({ result: "comment unresolved", comment: { id: ROOT, resolvedAt: null } });
    expect(calls[4]?.variables).toEqual({ id: ROOT });
  });

  it("rejects a resolution outside the selected thread before mutating", async () => {
    const calls = stubLinear({ CommentGet: ({ variables }: Call) => ({ comment: variables.id === ROOT ? root : { ...reply, parentId: RESOURCE } }) });
    await expect(commentCommand(["resolve", ROOT, "--resolution", REPLY], client()))
      .rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(calls).toHaveLength(2);
  });

  it("preserves the original issue comment command and output", async () => {
    const calls = stubLinear({
      ...resolveTarget("issues"),
      CommentCreate: { commentCreate: { success: true, comment: { ...root, body: "Verified" } } },
    });
    await expect(issueCommand(["comment", "ENG-123", "--body", "Verified"], client())).resolves.toEqual({
      result: "comment created",
      comment: { id: ROOT, body: "Verified", author: "reader@example.com" },
    });
    expect(calls.at(-1)?.variables).toEqual({ input: { issueId: RESOURCE, body: "Verified" } });
  });
});

describe("comment validation", () => {
  it.each([
    ["list", "issue", "ENG-123", "--fields", "unknown"],
    ["list", "issue", "ENG-123", "--limit", "0"],
    ["list", "roadmap", "Launch"],
    ["get", "not-a-comment"],
    ["create", "issue", "ENG-123"],
    ["reply", ROOT, "--body", "text", "--body-file", "reply.md"],
    ["update", ROOT, "--body-file", "missing.md"],
    ["resolve", ROOT, "--resolution", "not-a-comment"],
    ["delete", ROOT, "--unsupported"],
  ].map((args) => [args]))("rejects invalid usage %j before calling Linear", async (args) => {
    const calls = stubLinear({});
    await expect(commentCommand(args, client())).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(calls).toHaveLength(0);
  });
});

const contentCommands = [
  { noun: "issue", plural: "issues", operation: "Issue", handler: issueCommand, fields: ["description"] },
  { noun: "project", plural: "projects", operation: "Project", handler: projectCommand, fields: ["description", "content"] },
  { noun: "initiative", plural: "initiatives", operation: "Initiative", handler: initiativeCommand, fields: ["description", "content"] },
  { noun: "document", plural: "documents", operation: "Document", handler: documentCommand, fields: ["content"] },
];

describe("editable resource text", () => {
  it.each(contentCommands)("reads complete $noun text and replaces the selected fields from files", async ({ noun, plural, operation, handler, fields }) => {
    const dir = await mkdtemp(join(tmpdir(), "linear-axi-test-"));
    try {
      const sourceText = Object.fromEntries(fields.map((field) => [field, `${field} \n\n`.repeat(240)]));
      const node = { id: RESOURCE, title: "Launch plan", name: "Launch plan", ...sourceText };
      const calls = stubLinear({
        ...resolveTarget(plural),
        [`${operation}Get`]: { [noun]: node },
        [`${operation}Update`]: { [`${noun}Update`]: { success: true, [noun]: node } },
      });
      const resource = noun === "issue" ? "ENG-123" : "Launch plan";
      const selection = ["--fields", fields.join(",")];
      const preview = await handler(["get", resource, ...selection], client());
      expect(preview).toMatchObject({
        [noun]: Object.fromEntries(fields.map((field) => [field, expect.stringContaining("(truncated")])),
      });
      const full = await handler(["get", resource, "--full", ...selection], client());
      expect(full).toEqual({ [noun]: sourceText });

      const args = ["update", resource];
      const replacements: Record<string, string> = {};
      for (const field of fields) {
        const path = join(dir, `${field}.md`);
        const text = `# replacement ${field}\n\n- details\n`;
        await writeFile(path, text);
        args.push(`--${field}-file`, path);
        replacements[field] = text;
      }
      await handler(args, client());
      expect(calls.at(-1)?.variables).toEqual({ id: RESOURCE, input: replacements });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
