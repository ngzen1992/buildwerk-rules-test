# Working on an item

Buildwerk keeps a record of each piece of work, so any session can stop and another can continue. Run it from the top folder of the project or worktree:

```
node .buildwerk/buildwerk.mjs status        what's overdue, waiting for the owner, and open
node .buildwerk/buildwerk.mjs new "Title"   create an item and print its id
node .buildwerk/buildwerk.mjs show <id>     everything needed to continue an item
node .buildwerk/buildwerk.mjs run [check]   run one check, or all of them
node .buildwerk/buildwerk.mjs done <id>     close an item, or list what's missing
```

## Steps

1. **Start from `show <id>`.** It has the brief, what's proved and what isn't. For a new request, run `new`, then `show`.
2. **Write the brief and the criteria before building.** `show` prints the folder that holds `item.json` and `notes.md`. Edit both directly; the next command saves them.
3. **Work on the item's own branch, in its own git worktree** outside the project folder. Put the branch name in `item.json`.
4. **Keep `notes.md` current:** what's done, what isn't, and what was ruled out and why. Write it for someone who has seen none of this conversation.
5. **Run the checks** with `run`. Any later edit makes the results out of date, so run them again after the last one.
6. **Get a review** of every change to code, as described below.
7. **Ask for the owner's look last,** because any later change to the item makes it out of date too. Set `status` to `waiting` while you wait.
8. **Keep the worktree until `done` succeeds.** It judges the code that is checked out.

## item.json

```json
{
  "title": "Tell family members about shared spending",
  "status": "open",
  "branch": "family-notifications",
  "due": null,
  "criteria": [
    { "text": "A private entry never notifies anyone", "check": "integration" },
    { "text": "The message reads naturally", "seen": null }
  ]
}
```

- `status` is `open`, `waiting` (for the owner), `done` or `dropped`. Only the `done` command sets `done`.
- `due` is a `YYYY-MM-DD` date or `null`. A reminder is an item with a `due` date and `"branch": null`.
- Each criterion has either `check`, a name from `.buildwerk/checks.json`, or `seen`, for something a person or session has to look at. An item needs at least one, reminders included.
- After someone has looked, fill in `seen` with the change id that `show` printed when they looked:

```json
"seen": { "who": "owner", "what": "Read both messages on a phone", "change": "<change id>" }
```

An item without a branch doesn't need `change`.

## Rules

- **Never record a look that didn't happen,** or say the owner approved something they didn't.
- **Never put secrets or customer data in the records.** They may be pushed, and git keeps the history.
- **Never push the records for the first time without the owner's agreement.** `status` shows the command.
- Don't weaken a check to make it pass. If a check is wrong, tell the owner.

## Review

Every item that changes code has this criterion: `{ "text": "Reviewed by a fresh session, with no open findings", "seen": null }`.

1. Commit the change, and open the pull request if the project uses them. Start a session that hasn't seen the work, on a different model if you can. Give it only the item id, the commit or pull request, and `.buildwerk/review.md`. Don't tell it what you think of the change.
2. **Confirm each finding before fixing it,** by making it happen. Then add a test that fails because of it, and fix the code. If a finding is wrong, say why on the pull request.
3. If you changed the item's code, get another look at the new commit.
4. When nothing is open, check that your worktree is clean and on the reviewed commit. Then fill in `seen`: who reviewed, which commit, and the change id from `show`.

Updating the branch from main doesn't need another review, unless you had to resolve a conflict.

## Merging

**Nothing merges automatically,** and every merge is a squash merge. Before merging, confirm that the review has no open findings and that CI passed on the latest commit.

If the project has no CI, run every check in a clean worktree first, and the owner merges.

If the owner has said the settings in Buildwerk's `github.md` are in place and tested, `.github/CODEOWNERS` lists the critical paths:

- **Light:** no listed path changed. It can merge once CI passes.
- **Critical:** a listed path changed. It also needs the owner's approval on GitHub. Update the branch from main before asking, because later changes cancel the approval.

Otherwise the owner merges every change.

If a change is risky but touches no listed path, ask for the owner's approval anyway, and suggest adding the path. **Never use the owner's GitHub login,** and never change the rules, `CODEOWNERS` or a check to get something merged.

## Releasing

**Only the owner starts a release.** Never start or re-run one, even if you can.

- If a change needs watching once it's live, add a criterion before the release, such as `{ "text": "No rise in failed sign-ins for 2 days after the release", "seen": null }`. Name the signal and for how long.
- Once it's released, set `due` to the day the watching ends, so it can't be forgotten. `seen` then says who looked, at what, and for how long.
- **After a defect reaches users,** add the check that would have caught it. If that isn't possible, say why in `notes.md`.

## Starting a new project

1. Make a first commit with the product brief and the Buildwerk files.
2. The first item sets up the project skeleton, one real passing test in `checks.json` and, on GitHub, CI that runs `node .buildwerk/buildwerk.mjs run`.
3. Split the brief into small items that can each be merged and checked alone. Agree the order with the owner before building them.
