import { AxiError } from "axi-sdk-js";
import {
  booleanFlag, boundedLimit, commandHelp, LIST_FLAGS, parseArgs, stringFlag, textInput,
  type CommandDefinition, type ParsedArgs,
} from "../args.js";
import { attachTotalCount, mutationEntity, type Connection, type LinearClient } from "../client.js";
import { PAGE_INFO, THREAD_COMMENT_SELECTION } from "../graphql.js";
import { listOutput, mutationOutput, selectFields, truncate, type OutputRecord } from "../output.js";
import { commentReference, resolveComment, resolveIssue, resolveLookup } from "../resolve.js";

const COMMENT_HELP = `usage: linear-axi comment <subcommand> [args] [flags]
subcommands[8]: list, get, create, reply, update, delete, resolve, unresolve
examples:
  linear-axi comment list initiative "Q4 reliability"
  linear-axi comment list thread <comment>
  linear-axi comment create issue ENG-123 --body "Verified the fix"
  linear-axi comment get <comment> --full
`;

const targetTypes = ["issue", "project", "initiative", "document"] as const;
type TargetType = typeof targetTypes[number];
const targetArgs = [{ name: "target type", required: true }, { name: "target reference", required: true }];
const commentArg = [{ name: "comment UUID, hash, or Linear comment URL", required: true }];
const outputFlags = {
  "--full": { type: "boolean", description: "Show the complete body and quoted text" },
  "--fields": { type: "string", description: "Comma-separated output fields" },
} as const;
const bodyFlags = {
  "--body": { type: "string", description: "Comment body in Markdown" },
  "--body-file": { type: "string", description: "Read the comment body from a Markdown file" },
} as const;
const definitions = {
  list: {
    usage: "linear-axi comment list <issue|project|initiative|document|thread> <reference>",
    description: "List comments on a resource, or replies in a thread",
    positionals: targetArgs,
    flags: { ...LIST_FLAGS, ...outputFlags },
    examples: [
      'linear-axi comment list project "Q4 reliability" --fields id,body,quotedText,parentId,url',
      "linear-axi comment list thread <comment> --limit 10",
    ],
  },
  get: {
    usage: "linear-axi comment get <comment>",
    description: "Get a comment by UUID, short hash, or Linear comment URL",
    positionals: commentArg,
    flags: outputFlags,
    examples: ["linear-axi comment get <comment-id> --full", "linear-axi comment get a1b2c3d4 --fields id,parentId,url"],
  },
  create: {
    usage: "linear-axi comment create <issue|project|initiative|document> <reference>",
    description: "Start a comment thread on a Linear resource",
    positionals: targetArgs,
    flags: {
      ...bodyFlags,
      "--on-content": { type: "boolean", description: "Discuss the description or overview content. Documents always use their body" },
      "--quote": { type: "string", description: "Associate a quoted passage as text" },
    },
    examples: [
      'linear-axi comment create issue ENG-123 --body "Verified the fix"',
      'linear-axi comment create initiative "Q4 reliability" --on-content --body-file feedback.md --quote "Rollout begins Monday"',
    ],
  },
  reply: {
    usage: "linear-axi comment reply <comment>",
    description: "Reply to the thread containing the given comment",
    positionals: commentArg,
    flags: bodyFlags,
    examples: ['linear-axi comment reply <comment-id> --body "I can take this"', "linear-axi comment reply a1b2c3d4 --body-file reply.md"],
  },
  update: {
    usage: "linear-axi comment update <comment>",
    description: "Replace the comment body",
    positionals: commentArg,
    flags: bodyFlags,
    examples: ['linear-axi comment update <comment-id> --body "Updated details"', "linear-axi comment update a1b2c3d4 --body-file revised.md"],
  },
  delete: {
    usage: "linear-axi comment delete <comment>",
    description: "Delete a comment, including its replies if it is a thread root",
    positionals: commentArg,
    examples: ["linear-axi comment delete <comment-id>", "linear-axi comment delete a1b2c3d4"],
  },
  resolve: {
    usage: "linear-axi comment resolve <comment>",
    description: "Mark the comment's thread as resolved",
    positionals: commentArg,
    flags: { "--resolution": { type: "string", description: "Reply to mark as the resolution" } },
    examples: ["linear-axi comment resolve <comment-id>", "linear-axi comment resolve <thread-id> --resolution <reply-id>"],
  },
  unresolve: {
    usage: "linear-axi comment unresolve <comment>",
    description: "Reopen the comment's thread",
    positionals: commentArg,
    examples: ["linear-axi comment unresolve <comment-id>", "linear-axi comment unresolve a1b2c3d4"],
  },
} satisfies Record<string, CommandDefinition>;

const listFields = ["id", "author", "body", "parentId", "resolvedAt"];
const detailFields = [...listFields, "quotedText", "url", "resolvingUser", "resolvingCommentId", "createdAt", "updatedAt", "editedAt"];
const allowedFields = [...detailFields, "archivedAt", "issueId", "projectId", "initiativeId", "documentContentId", "projectUpdateId", "initiativeUpdateId"];

export async function commentCommand(args: string[], client: LinearClient): Promise<OutputRecord | string> {
  const [action, ...rest] = args;
  if (!action || action === "--help") return COMMENT_HELP;
  if (!Object.hasOwn(definitions, action)) {
    throw new AxiError(`Unknown comment subcommand: ${action}`, "VALIDATION_ERROR", ["Run `linear-axi comment --help`"]);
  }
  const definition = definitions[action as keyof typeof definitions];
  if (rest.includes("--help")) return commandHelp(definition);
  const parsed = parseArgs(rest, definition);
  switch (action) {
    case "list": return listComments(parsed, client);
    case "get": {
      const select = commentOutput(parsed, detailFields);
      const comment = await resolveComment(client, commentReference(parsed.positionals[0]!));
      return { comment: select(comment) };
    }
    case "create": return createComment(parsed, client);
    case "reply": return replyToComment(parsed, client);
    case "update": return updateComment(parsed, client);
    case "delete": return deleteComment(parsed, client);
    case "resolve": return setCommentResolution(parsed, client, true);
    case "unresolve": return setCommentResolution(parsed, client, false);
    default: throw new AxiError(`Unknown comment subcommand: ${action}`, "VALIDATION_ERROR");
  }
}

async function listComments(parsed: ParsedArgs, client: LinearClient): Promise<OutputRecord> {
  const [kind, reference] = parsed.positionals as [string, string];
  const select = commentOutput(parsed, listFields);
  const limit = boundedLimit(parsed);
  const after = stringFlag(parsed, "--after");
  const includeArchived = booleanFlag(parsed, "--include-archived");
  let filter: OutputRecord;
  if (kind === "thread") {
    const comment = await resolveComment(client, commentReference(reference));
    filter = { parent: { id: { eq: comment.parentId ?? comment.id } } };
  } else {
    const target = targetType(kind);
    const id = await targetId(client, target, reference);
    const match = { [target]: { id: { eq: id } } };
    filter = target === "document" ? { documentContent: match } : { or: [match, { documentContent: match }] };
  }
  const fetchPage = async <T>(first: number, cursor: string | null, selection: string) => {
    const data = await client.request<{ comments: Connection<T> }>(
      `query Comments($first: Int!, $after: String, $includeArchived: Boolean!, $filter: CommentFilter!) {
        comments(first: $first, after: $after, includeArchived: $includeArchived, filter: $filter) {
          nodes { ${selection} }
          ${PAGE_INFO}
        }
      }`,
      { first, after: cursor, includeArchived, filter },
    );
    return data.comments;
  };
  const connection = await fetchPage<OutputRecord>(limit, after ?? null, THREAD_COMMENT_SELECTION);
  await attachTotalCount(connection, (cursor) => fetchPage<{ id: string }>(250, cursor, "id"), {
    startsAtBeginning: after === undefined,
  });
  const command = ["linear-axi comment list", kind, shellQuote(reference), ...pageFlags(parsed)].join(" ");
  return listOutput("comments", connection, connection.nodes.map(select), {
    limit, command, emptyContext: kind === "thread" ? "replies" : "comments",
  });
}

function pageFlags(parsed: ParsedArgs): string[] {
  const flags = [];
  const fields = stringFlag(parsed, "--fields");
  if (fields) flags.push("--fields", shellQuote(fields));
  if (booleanFlag(parsed, "--full")) flags.push("--full");
  if (booleanFlag(parsed, "--include-archived")) flags.push("--include-archived");
  if (parsed.flags["--limit"] !== undefined) flags.push("--limit", String(parsed.flags["--limit"]));
  return flags;
}

function shellQuote(value: string): string {
  return /^[\w.-]+$/.test(value) ? value : "'" + value.replaceAll("'", "'\\''") + "'";
}

function targetType(value: string): TargetType {
  if (!(targetTypes as readonly string[]).includes(value)) {
    throw new AxiError(`Unknown comment target type: ${value}. Use issue, project, initiative, or document`, "VALIDATION_ERROR");
  }
  return value as TargetType;
}

async function targetId(client: LinearClient, kind: TargetType, reference: string): Promise<string> {
  if (!reference.trim()) throw new AxiError("Comment target reference must not be empty", "VALIDATION_ERROR");
  const target = kind === "issue" ? await resolveIssue(client, reference) : await resolveLookup(client, kind, reference);
  return target.id;
}

async function commentBody(parsed: ParsedArgs): Promise<string> {
  return (await textInput(parsed, "--body", "--body-file", { required: true, label: "comment body" }))!;
}

async function newCommentBody(parsed: ParsedArgs): Promise<string> {
  const body = await commentBody(parsed);
  if (!body.trim()) throw new AxiError("comment body must not be empty", "VALIDATION_ERROR");
  return body;
}

async function createComment(parsed: ParsedArgs, client: LinearClient): Promise<OutputRecord> {
  const kind = targetType(parsed.positionals[0]!);
  const body = await newCommentBody(parsed);
  const quotedText = stringFlag(parsed, "--quote");
  const id = await targetId(client, kind, parsed.positionals[1]!);
  const target = kind === "document" || booleanFlag(parsed, "--on-content")
    ? { documentContentId: await targetContentId(client, kind, id) }
    : { [`${kind}Id`]: id };
  return submitComment(client, { ...target, body, quotedText }, "created");
}

async function targetContentId(client: LinearClient, kind: TargetType, id: string): Promise<string> {
  const selection = kind === "document" ? "documentContentId" : "documentContent { id }";
  const data = await client.request<{ target: { documentContentId?: string; documentContent?: { id: string } } | null }>(
    `query CommentContent($id: String!) { target: ${kind}(id: $id) { ${selection} } }`,
    { id },
  );
  const contentId = data.target?.documentContentId ?? data.target?.documentContent?.id;
  if (!contentId) throw new AxiError("This resource has no content to comment on", "VALIDATION_ERROR");
  return contentId;
}

async function replyToComment(parsed: ParsedArgs, client: LinearClient): Promise<OutputRecord> {
  const reference = commentReference(parsed.positionals[0]!);
  const body = await newCommentBody(parsed);
  const source = await resolveComment(client, reference);
  const root = source.parentId ? await resolveComment(client, { id: source.parentId }) : source;
  const target = ["documentContentId", "issueId", "projectId", "initiativeId", "projectUpdateId", "initiativeUpdateId"]
    .find((key) => typeof root[key] === "string");
  if (!target) throw new AxiError("Linear returned no supported parent resource for this thread", "VALIDATION_ERROR");
  return submitComment(client, { [target]: root[target], parentId: root.id, body }, "replied");
}

async function submitComment(client: LinearClient, input: OutputRecord, action: string): Promise<OutputRecord> {
  const data = await client.request<{ commentCreate: CommentPayload }>(
    `mutation CommentCreate($input: CommentCreateInput!) {
      commentCreate(input: $input) { success comment { ${THREAD_COMMENT_SELECTION} } }
    }`,
    { input },
  );
  return commentMutationOutput(action, data.commentCreate);
}

async function updateComment(parsed: ParsedArgs, client: LinearClient): Promise<OutputRecord> {
  const reference = commentReference(parsed.positionals[0]!);
  const body = await commentBody(parsed);
  const { id } = await resolveComment(client, reference);
  const data = await client.request<{ commentUpdate: CommentPayload }>(
    `mutation CommentUpdate($id: String!, $input: CommentUpdateInput!) {
      commentUpdate(id: $id, input: $input) { success comment { ${THREAD_COMMENT_SELECTION} } }
    }`,
    { id, input: { body } },
  );
  return commentMutationOutput("updated", data.commentUpdate);
}

async function deleteComment(parsed: ParsedArgs, client: LinearClient): Promise<OutputRecord> {
  const { id } = await resolveComment(client, commentReference(parsed.positionals[0]!));
  const data = await client.request<{ commentDelete: { success: boolean; entityId: string } }>(
    "mutation CommentDelete($id: String!) { commentDelete(id: $id) { success entityId } }",
    { id },
  );
  return mutationOutput("comment", "deleted", { id: mutationEntity(data.commentDelete, "entityId") });
}

async function setCommentResolution(parsed: ParsedArgs, client: LinearClient, resolved: boolean): Promise<OutputRecord> {
  const reference = commentReference(parsed.positionals[0]!);
  const resolution = stringFlag(parsed, "--resolution");
  const resolutionReference = resolution === undefined ? undefined : commentReference(resolution);
  const source = await resolveComment(client, reference);
  const id = source.parentId ?? source.id;
  if (!resolved) {
    const data = await client.request<{ commentUnresolve: CommentPayload }>(
      `mutation CommentUnresolve($id: String!) { commentUnresolve(id: $id) { success comment { ${THREAD_COMMENT_SELECTION} } } }`,
      { id },
    );
    return commentMutationOutput("unresolved", data.commentUnresolve);
  }
  const reply = resolutionReference && await resolveComment(client, resolutionReference);
  if (reply && reply.parentId !== id) {
    throw new AxiError("The resolution comment must be a reply in this thread", "VALIDATION_ERROR");
  }
  const data = await client.request<{ commentResolve: CommentPayload }>(
    `mutation CommentResolve($id: String!, $resolvingCommentId: String) {
      commentResolve(id: $id, resolvingCommentId: $resolvingCommentId) { success comment { ${THREAD_COMMENT_SELECTION} } }
    }`,
    { id, ...(reply ? { resolvingCommentId: reply.id } : {}) },
  );
  return commentMutationOutput("resolved", data.commentResolve);
}

type CommentPayload = { success: boolean; comment: OutputRecord };

function commentMutationOutput(action: string, payload: CommentPayload): OutputRecord {
  const comment = mutationEntity(payload, "comment") as OutputRecord;
  return { result: `comment ${action}`, comment: selectFields(commentRecord(comment, false), undefined, detailFields, allowedFields) };
}

function commentOutput(parsed: ParsedArgs, defaults: string[]): (comment: OutputRecord) => OutputRecord {
  const fields = stringFlag(parsed, "--fields");
  selectFields({}, fields, defaults, allowedFields);
  const full = booleanFlag(parsed, "--full");
  return (comment) => selectFields(commentRecord(comment, full), fields, defaults, allowedFields);
}

function commentRecord(comment: OutputRecord, full: boolean): OutputRecord {
  const user = comment.user as { name?: string; email?: string } | null;
  const externalUser = comment.externalUser as { displayName?: string } | null;
  const bot = comment.botActor as { name?: string } | null;
  const resolver = comment.resolvingUser as { name?: string; email?: string } | null;
  const preview = (value: unknown) => full || typeof value !== "string" ? value : truncate(value, 800).text;
  return {
    ...comment,
    body: preview(comment.body),
    quotedText: preview(comment.quotedText),
    author: user?.email ?? user?.name ?? externalUser?.displayName ?? bot?.name,
    resolvingUser: resolver?.email ?? resolver?.name,
  };
}
