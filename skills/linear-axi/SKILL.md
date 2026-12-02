---
name: linear-axi
description: Manage Linear issues, projects, initiatives, documents, and comments through an agent-ergonomic CLI.
---

# linear-axi

Use linear-axi to manage Linear without opening the web app.

Authentication: set exactly one of LINEAR_API_KEY (a Linear personal API key) or LINEAR_ACCESS_TOKEN (an OAuth access token, such as an actor=app agent token). Setting both is an AUTH_ERROR.

Agent apps: assigning an issue to an agent app sets its delegate, not its assignee. Use --delegate <user|me|none> on issue list/search/update; with an app token, me is the app user.

Command map:
- issue: create, get, list/search, update, comment, assign, state, priority, estimate, labels, sub-issues, relations, archive, unarchive, delete
- project: create, get, list/search, update, archive/delete, issue membership, statuses, milestones
- initiative: create, get, list, update, archive/delete, labels, project links
- document: create, get, list/search, update, delete
- comment: list/get/create/reply/update/delete/resolve/unresolve on issues, project and initiative overviews, and documents
- lookup: teams, users, workflow states, labels, project statuses, milestones, priorities
- api: authenticated escape hatch for arbitrary Linear GraphQL operations

Output is concise TOON by default. Add --json after the command for JSON. Use --fields on list/detail commands and --full on content-bearing detail commands.

List all discussion on a resource with linear-axi comment list <issue|project|initiative|document> <reference>. Use comment list thread <comment> for replies and comment get <comment> --full for the body, quote, URL, and resolution. Comment actions accept a UUID, a short hash, or a Linear comment URL. Create a comment tied to overview or description content with comment create --on-content. Use the Linear editor to attach a thread to a text selection.

Use issue get --full --fields description, project or initiative get --full --fields description,content, and document get --full --fields content to read text. Update with --description-file or --content-file to replace the corresponding text. Use Linear's editor to modify text while retaining inline anchors.

Run linear-axi <noun> --help or linear-axi <noun> <action> --help before an unfamiliar mutation. All commands are non-interactive.


## Top-level reference

```text
usage: linear-axi [command] [args] [flags]
commands[8]:
  issue, project, initiative, document, comment, lookup, api, setup
flags[3]:
  --json (after command), --help, -v/-V/--version
examples:
  linear-axi
  linear-axi issue list --assignee me
  linear-axi issue get ENG-123
  linear-axi project list --json
  linear-axi comment list issue ENG-123
  linear-axi lookup teams
  linear-axi setup hooks
```

If the binary is missing, install this repository using the [README installation instructions](https://github.com/schmidthole/linear-axi#install), then run `linear-axi --version` and `linear-axi --help`. This project is not published to npm; do not use an unqualified npm install or npx command for `linear-axi`, because the npm package is unrelated.

Registry self-update is disabled. Use the README's source update instructions instead of `linear-axi update` or `linear-axi update --check`.
