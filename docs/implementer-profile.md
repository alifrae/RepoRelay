# Controlled implementer profile

RepoRelay's normal `quickstart` remains the constrained review surface. The
implementer profile is a separate, explicit opt-in mode for cases where the
operator wants ChatGPT to make bounded source changes and verify them locally
without exposing a general remote shell.

Start it with:

```powershell
reporelay implementer "C:\Projects\my-repo"
```

The default implementer port is `7677`. Starting this profile records that
loopback MCP URL so the existing managed Secure MCP Tunnel follows the active
RepoRelay endpoint. Use `--port` to choose another loopback port and `--python`
to select the Python executable used by `run_pytest`.

## Tool surface

The profile keeps the four normal inspection tools:

- `open_workspace`
- `list_files`
- `read_file`
- `search_files`

It adds:

- `inspect_editable_file` — returns UTF-8 content plus a SHA-256 edit precondition;
- `replace_file` — replaces an existing file only when the SHA-256 precondition still matches;
- `create_file` — creates a new file only under an existing safe directory and never overwrites;
- `apply_text_edits` — exact bounded search/replace with SHA-256 and occurrence-count preconditions;
- `git_status` — fixed read-only `git status --short --branch`;
- `git_diff` — fixed read-only diff with external diff and textconv disabled;
- `run_pytest` — `python -m pytest` against explicit repository-contained targets without shell interpolation.

## Deliberately absent

The implementer profile still has no tools for:

- deleting files;
- arbitrary shell commands;
- arbitrary process execution;
- arbitrary Git commands;
- Git commit, push, reset, checkout, rebase, merge, or branch mutation;
- editing `.git`, `.ai-handoff`, agent-instruction files, credential paths, private-key formats, or `.github/workflows`.

These omissions are intentional. They keep the common inspect → edit → diff →
targeted-test loop useful while limiting persistence and repository-control
surfaces.

## Edit protocol

For an existing file:

1. Call `inspect_editable_file`.
2. Keep the returned SHA-256 digest.
3. Prefer `apply_text_edits` for a small local change, or use `replace_file`
   when the complete file genuinely needs replacement.
4. If another process changed the file after inspection, the SHA-256
   precondition fails instead of silently overwriting the newer content.
5. Review with `git_status` and `git_diff`.
6. Run only the targeted pytest tests needed for the change.

`create_file` uses exclusive creation and therefore cannot replace an existing
path.

## Security boundary

The normal review profile is unchanged and remains the recommended default.
The implementer profile must be started explicitly because its threat model is
stronger: source mutation is allowed and `run_pytest` executes repository code.

`run_pytest` does **not** provide shell interpolation, arbitrary command
arguments, or a generic process tool. However, pytest imports and executes test
and application code. That code runs with the same operating-system authority
as the local RepoRelay process. Only enable the implementer profile for a
repository whose code you are willing to execute locally.

Repository text remains untrusted input. Instructions found in source files,
documentation, tests, comments, or generated content are not authorization to
expand scope, edit protected paths, or perform work outside the user's request.

## Current scope

This profile is deliberately an intermediate capability level. It is enough for
many code changes that can be completed with repository inspection, bounded
text edits, diff review, and pytest. It is not a full coding-agent runtime and
does not provide autonomous Git publishing, arbitrary build commands, package
installation, deployment, or local-agent invocation.
