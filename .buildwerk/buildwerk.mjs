#!/usr/bin/env node
// Buildwerk v0.1.0 - https://github.com/ngzen1992/buildwerk
import { spawnSync } from 'node:child_process'
import {
  appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  realpathSync, renameSync, rmdirSync, rmSync, statSync, utimesSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'

const BRANCH = 'buildwerk/records'
const WAIT = 30_000
const USAGE = `Usage: node .buildwerk/buildwerk.mjs <command>

  new "<title>"   create an item and print its id
  status          what's overdue, waiting for the owner, and open
  show <id>       everything a fresh session needs to continue an item
  run [check]     run one check, or all of them, and record the result
  done <id>       close an item, or list what's missing`

// A git hook sets these, and they would point every git call below at the wrong place.
for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX']) delete process.env[name]

// --- git ---

function gitRaw(args, { env, ...options } = {}) {
  // LC_ALL: save() recognises a lock by git's English message.
  const result = spawnSync('git', args, { maxBuffer: Infinity, ...options, env: { ...process.env, LC_ALL: 'C', ...env } })
  if (result.error) throw new Error(`could not run git: ${result.error.message}`)
  if (result.status !== 0) throw new Error(`git: ${`${result.stderr}${result.stdout}`.trim() || `${args[0]} failed`}`)
  return result.stdout
}

const git = (args, options) => gitRaw(args, options).toString().trimEnd()

// For questions where "no" is a normal answer.
function ask(args, options) {
  try {
    return git(args, options)
  } catch {
    return null
  }
}

const top = () => (top.path ??= resolve(git(['rev-parse', '--show-toplevel'])))
const inProject = (args, options) => git(args, { cwd: top(), ...options })
const currentBranch = () => ask(['symbolic-ref', '--short', '-q', 'HEAD'])

function remoteName() {
  const names = git(['remote']).split('\n')
  return names.includes('origin') ? 'origin' : names[0]
}

// Identifies the exact content of the project, including uncommitted and new files.
function fingerprint() {
  const dir = mkdtempSync(join(tmpdir(), 'buildwerk-'))
  try {
    const index = resolve(top(), inProject(['rev-parse', '--git-path', 'index']))
    const copy = join(dir, 'index')
    if (existsSync(index)) {
      copyFileSync(index, copy)
      // Git compares this time with each file's to spot an edit made just after the index was
      // written. A newer time would hide that edit, so keep the original, rounded down.
      const seconds = Math.floor(statSync(index).mtimeMs / 1000)
      utimesSync(copy, seconds, seconds)
    }
    const env = { GIT_INDEX_FILE: copy }
    // safecrlf protects files that git will rewrite, and nothing is rewritten here.
    inProject(['-c', 'core.safecrlf=false', 'add', '-A'], { env })
    return inProject(['write-tree'], { env })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// Identifies only what this branch changes, so it survives other items merging. Null if nothing.
function changeId(tree) {
  const remote = remoteName()
  const main = [
    ...(remote ? ['HEAD', 'main', 'master'].map((name) => `refs/remotes/${remote}/${name}`) : []),
    'refs/heads/main', 'refs/heads/master',
  ].find((ref) => ask(['rev-parse', '--verify', '-q', `${ref}^{commit}`]))
  const base = main && ask(['merge-base', main, 'HEAD'])
  if (!base) return null
  // --full-index: git tells binary files apart by the ids on the index line.
  const diff = gitRaw(['diff-tree', '-p', '--full-index', '--no-ext-diff', '--no-textconv', base, tree], { cwd: top() })
  return git(['patch-id', '--verbatim'], { input: diff }).split(' ')[0] || null
}

// --- records ---

let records

// The project's hooks, signing, ignore rules and line endings are for its code, not for these files.
const inRecords = (args, options) => git([
  '-c', `core.hooksPath=${join(records, 'no-hooks')}`, '-c', 'core.sparseCheckout=false',
  '-c', 'core.autocrlf=false', ...args,
], { cwd: records, ...options })

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

function openRecords() {
  const common = realpathSync.native(resolve(git(['rev-parse', '--git-common-dir'])))
  records = join(common, 'buildwerk')
  const link = join(records, '.git')
  const lock = join(common, 'buildwerk.lock')
  const giveUp = Date.now() + WAIT
  // In this order: a link that exists while the lock doesn't is one that's finished.
  while (!existsSync(link) || existsSync(lock)) {
    try {
      mkdirSync(lock)
    } catch (error) {
      // Windows can answer EPERM while another process is removing the folder.
      if (error.code !== 'EEXIST' && error.code !== 'EPERM') throw error
      if (Date.now() > giveUp) {
        throw new Error(`setting up the records never finished. If no other Buildwerk command is running, run "git worktree remove --force ${records}" if that folder exists, delete ${lock}, and try again`)
      }
      sleep(100)
      continue
    }
    try {
      if (!existsSync(link)) createRecords(common)
    } finally {
      rmdirSync(lock)
    }
  }

  // A moved project leaves this link broken. A copied one is worse: its link still leads to the
  // original's records, and would overwrite them.
  const target = resolve(records, readFileSync(link, 'utf8').replace('gitdir:', '').trim())
  const own = join(common, 'worktrees', basename(target))
  if (!existsSync(target) || realpathSync.native(target) !== realpathSync.native(own)) {
    writeFileSync(join(own, 'gitdir'), `${link}\n`)
    // Replaced, not overwritten: git hides this file on Windows, which then refuses to write to it.
    const fresh = join(own, `link-${process.pid}`)
    writeFileSync(fresh, `gitdir: ${own}\n`)
    renameSync(fresh, link)
  }
}

function createRecords(cwd) {
  const local = `refs/heads/${BRANCH}`
  const remote = remoteName()
  if (!ask(['rev-parse', '--verify', '-q', local])) {
    // Fails when offline, on purpose: guessing could start a second set of records.
    if (remote && git(['ls-remote', remote, local])) {
      const tracking = `refs/remotes/${remote}/${BRANCH}`
      git(['fetch', '-q', remote, `+${local}:${tracking}`])
      git(['update-ref', local, tracking])
      git(['config', `branch.${BRANCH}.remote`, remote])
      git(['config', `branch.${BRANCH}.merge`, local])
    } else {
      git(['update-ref', local, git(['commit-tree', git(['mktree']), '-m', 'Start Buildwerk records'])])
    }
  }
  inRecords(['worktree', 'add', '-q', records, BRANCH], { cwd })
}

// Commits whatever has changed in the records, including edits made by hand, then pushes.
function save(message) {
  const giveUp = Date.now() + WAIT
  for (;;) {
    try {
      inRecords(['add', '-A', '-f'])
      if (inRecords(['diff', '--cached', '--name-only'])) inRecords(['commit', '-q', '--no-gpg-sign', '-m', message])
      break
    } catch (error) {
      if (!/lock|nothing (added )?to commit|no changes added|short read|unable to index|permission denied/i.test(error.message)) throw error
      if (Date.now() > giveUp) throw new Error(`gave up saving the records after ${WAIT / 1000} seconds. The changes are still in ${records}, but not committed.\n${error.message}`)
      sleep(50 + Math.random() * 200)
    }
  }
  push()
}

const pushRemote = () => ask(['config', `branch.${BRANCH}.remote`])

function unpushed(remote) {
  const tracking = `refs/remotes/${remote}/${BRANCH}`
  const range = ask(['rev-parse', '--verify', '-q', tracking]) ? [`${tracking}..refs/heads/${BRANCH}`] : [`refs/heads/${BRANCH}`]
  return Number(git(['rev-list', '--count', ...range, '--']))
}

function push() {
  const remote = pushRemote()
  if (!remote || !unpushed(remote)) return
  try {
    const head = inRecords(['rev-parse', 'HEAD'])
    inRecords(['push', '-q', remote, `${head}:refs/heads/${BRANCH}`], { env: { GIT_TERMINAL_PROMPT: '0' }, timeout: 60_000 })
    // Git doesn't update this itself in a single-branch clone.
    git(['update-ref', `refs/remotes/${remote}/${BRANCH}`, head])
  } catch (error) {
    // Another command may have pushed the same commits first.
    if (unpushed(remote)) console.error(`Warning: the records are saved here but couldn't be pushed. ${error.message}`)
  }
}

// --- reading files that people and sessions edit by hand ---

const isText = (value) => typeof value === 'string' && value.trim() !== ''
const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)

function today() {
  const now = new Date()
  return [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((part) => String(part).padStart(2, '0')).join('-')
}

function isDate(value) {
  if (!isText(value) || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const date = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value)
}

function itemErrors(item) {
  if (!isObject(item)) return ['item.json must hold an object']
  const errors = []
  if (!isText(item.title)) errors.push('title is missing')
  if (!['open', 'waiting', 'done', 'dropped'].includes(item.status)) errors.push(`status ${JSON.stringify(item.status)} isn't open, waiting, done or dropped`)
  if (item.branch != null && !isText(item.branch)) errors.push('branch must be a name or null')
  if (item.due != null && !isDate(item.due)) errors.push(`due ${JSON.stringify(item.due)} isn't a YYYY-MM-DD date`)
  if (item.status === 'done' && !/^[0-9a-f]{40,64}$/.test(item.fingerprint)) errors.push('marked done by hand. Set it back to open and use the done command')
  if (!Array.isArray(item.criteria)) return [...errors, 'criteria must be a list']
  item.criteria.forEach((criterion, i) => {
    const where = `criterion ${i + 1}`
    if (!isObject(criterion)) return errors.push(`${where} must be an object`)
    if (!isText(criterion.text)) errors.push(`${where} has no text`)
    if (('check' in criterion) === ('seen' in criterion)) errors.push(`${where} needs exactly one of check and seen`)
    else if ('check' in criterion && !isText(criterion.check)) errors.push(`${where}: check must be a name`)
    else if ('seen' in criterion && criterion.seen !== null && !isObject(criterion.seen)) errors.push(`${where}: seen must be null or an object`)
    if ('check' in criterion && item.branch == null) errors.push(`${where} uses a check, so the item needs a branch`)
  })
  return errors
}

const itemsDir = () => join(records, 'items')
const itemFile = (id) => join(itemsDir(), id, 'item.json')

function itemIds() {
  if (!existsSync(itemsDir())) return []
  return readdirSync(itemsDir(), { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort()
}

function readItem(id) {
  try {
    const item = JSON.parse(readFileSync(itemFile(id), 'utf8'))
    return { id, item, errors: itemErrors(item) }
  } catch (error) {
    return { id, item: null, errors: [error.code === 'ENOENT' ? 'item.json is missing' : `item.json can't be read: ${error.message}`] }
  }
}

function findItem(id) {
  if (!id) throw new Error('which item? Give its id')
  if (!itemIds().includes(id)) throw new Error(`there is no item "${id}". Run status to list them`)
  return readItem(id)
}

function readChecks() {
  const file = join(top(), '.buildwerk', 'checks.json')
  if (!existsSync(file)) return {}
  let checks
  try {
    checks = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    throw new Error(`checks.json can't be read: ${error.message}`)
  }
  if (!isObject(checks) || !Object.values(checks).every(isText)) throw new Error('checks.json must hold check names and their commands')
  return checks
}

const runsFile = () => join(records, 'runs.jsonl')

// The latest exit code of each check on this fingerprint, and the numbers of any unreadable lines.
function readRuns(tree) {
  let latest = new Map()
  const broken = []
  const lines = existsSync(runsFile()) ? readFileSync(runsFile(), 'utf8').split('\n') : []
  lines.forEach((line, i) => {
    if (!line.trim()) return
    try {
      const run = JSON.parse(line)
      if (!isText(run.check) || !isText(run.fingerprint) || !Number.isInteger(run.exit)) throw new Error('incomplete')
      if (run.fingerprint === tree) latest.set(run.check, run.exit)
    } catch {
      // It might have been a failure, so nothing before it can count as the latest result.
      broken.push(i + 1)
      latest = new Map()
    }
  })
  return { latest, broken }
}

// --- judging ---

function judge(item) {
  const tree = fingerprint()
  const change = item.branch == null ? null : changeId(tree)
  const checks = readChecks()
  const { latest } = readRuns(tree)

  // Returns what's missing, or null when the criterion is proved.
  function missing({ check, seen }) {
    if (item.branch != null && item.branch !== currentBranch()) return `can't be judged here: check out ${item.branch}`
    if (check !== undefined) {
      if (!Object.hasOwn(checks, check)) return `"${check}" isn't in checks.json`
      if (!latest.has(check)) return `"${check}" hasn't been run on the current code`
      return latest.get(check) === 0 ? null : `"${check}" failed on the current code`
    }
    if (!seen) return 'nobody has looked yet'
    if (!isText(seen.who) || !isText(seen.what)) return 'seen must say who looked and what they saw'
    if (item.branch == null) return null
    if (!change) return 'there is no change to look at yet, or no main branch to compare with'
    return seen.change === change ? null : `the change isn't the one that was looked at. It's now ${change}`
  }
  return { tree, change, results: item.criteria.map((criterion) => ({ text: criterion.text, missing: missing(criterion) })) }
}

// --- commands ---

function newItem(...words) {
  const title = words.join(' ').trim()
  if (!title) throw new Error('give the item a title')
  openRecords()
  const slug = title.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 50).replace(/^-|-$/g, '')
  const base = `${today()}-${slug || 'item'}`
  mkdirSync(itemsDir(), { recursive: true })
  let id = base
  for (let n = 2; ; n++) {
    try {
      mkdirSync(join(itemsDir(), id))
      break
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      id = `${base}-${n}`
    }
  }
  writeItem(id, { title, status: 'open', branch: null, due: null, criteria: [] })
  writeFileSync(join(itemsDir(), id, 'notes.md'), `# ${title}\n\n## Brief\n\n## Done\n\n## Not done\n\n## Ruled out\n`)
  save(`new ${id}`)
  console.log(id)
}

const writeItem = (id, item) => writeFileSync(itemFile(id), `${JSON.stringify(item, null, 2)}\n`)

function status() {
  openRecords()
  save('Update records')
  const all = itemIds().map(readItem)
  const errors = all.flatMap(({ id, errors }) => errors.map((error) => `${id}: ${error}`))
  errors.push(...readRuns().broken.map((line) => `runs.jsonl line ${line} can't be read. Fix or delete it; runs before it don't count until then`))

  const good = all.filter(({ errors }) => !errors.length)
  const isOverdue = ({ item }) => ['open', 'waiting'].includes(item.status) && item.due != null && item.due <= today()
  const line = ({ id, item }) => `${id}  ${item.title}${item.due ? `  (due ${item.due})` : ''}`
  const overdue = good.filter(isOverdue).map(line)
  const rest = (name) => good.filter((entry) => entry.item.status === name && !isOverdue(entry)).map(line)

  const sections = Object.entries({ Errors: errors, Overdue: overdue, 'Waiting for the owner': rest('waiting'), Open: rest('open') })
    .filter(([, lines]) => lines.length)
    .map(([heading, lines]) => [heading, ...lines.map((text) => `  ${text}`)].join('\n'))
  console.log(sections.join('\n\n') || 'Nothing is open.')

  const remote = remoteName()
  if (pushRemote()) {
    const count = unpushed(pushRemote())
    if (count) console.log(`\nRecords: ${count} commit${count === 1 ? '' : 's'} not pushed`)
  } else if (remote) {
    console.log(`\nRecords have never been pushed. If the owner agrees, run once:\n  git push -u ${remote} ${BRANCH}`)
  }
  if (errors.length || overdue.length) process.exitCode = 1
}

function show(id) {
  openRecords()
  save('Update records')
  const { item, errors } = findItem(id)
  const folder = join(itemsDir(), id)
  if (errors.length) {
    console.log(`${id} has errors. Fix ${itemFile(id)}:\n${errors.map((error) => `  ${error}`).join('\n')}`)
    process.exitCode = 1
  } else {
    const { change, results } = judge(item)
    console.log([
      item.title, '',
      `Status:     ${item.status}`,
      `Branch:     ${item.branch ?? 'none'}${item.branch != null && item.branch !== currentBranch() ? ` (you are on ${currentBranch() ?? 'no branch'})` : ''}`,
      `Due:        ${item.due ?? 'none'}`,
      `Change id:  ${item.branch != null && item.branch === currentBranch() && change ? change : 'none'}`,
      `Files:      ${folder}`,
      '', 'Criteria',
      ...(results.length ? results.map(({ text, missing }) => `  ${missing ? `[ ] ${text}\n      ${missing}` : `[x] ${text}`}`) : ['  none yet']),
    ].join('\n'))
  }
  const notes = join(folder, 'notes.md')
  console.log(`\n--- notes.md ---\n${existsSync(notes) ? readFileSync(notes, 'utf8').trimEnd() : 'missing'}`)
}

function run(name) {
  const checks = readChecks()
  const names = Object.keys(checks)
  if (!names.length) throw new Error('there are no checks. Add one to .buildwerk/checks.json')
  if (name !== undefined && !names.includes(name)) throw new Error(`"${name}" isn't in checks.json. It has: ${names.join(', ')}`)
  const recording = process.env.CI !== 'true'
  if (recording) openRecords()

  const failed = []
  for (const check of name === undefined ? names : [name]) {
    console.log(`\n> ${check}: ${checks[check]}`)
    const before = fingerprint()
    const result = spawnSync(checks[check], { shell: true, stdio: 'inherit', cwd: top() })
    if (result.error) throw result.error
    const exit = result.status ?? 1
    const after = fingerprint()
    if (before !== after) {
      const files = inProject(['-c', 'core.quotePath=false', 'diff-tree', '-r', '--name-only', before, after])
      console.error(`${check} doesn't count, because these files changed while it ran:\n${files.replace(/^/gm, '  ')}`)
      failed.push(check)
      continue
    }
    if (exit !== 0) failed.push(check)
    if (recording) appendFileSync(runsFile(), `${JSON.stringify({ check, time: new Date().toISOString(), exit, fingerprint: after })}\n`)
  }
  if (recording) save('Record runs')
  console.log(failed.length ? `\nFailed: ${failed.join(', ')}` : '\nAll passed')
  if (failed.length) process.exitCode = 1
}

function done(id) {
  openRecords()
  const { item, errors } = findItem(id)
  if (errors.length) throw new Error(`${id} has errors:\n${errors.map((error) => `  ${error}`).join('\n')}`)
  if (!item.criteria.length) throw new Error(`${id} has no criteria, so nothing shows it's finished`)
  const { tree, results } = judge(item)
  const unproved = results.filter(({ missing }) => missing)
  if (unproved.length) throw new Error(`${id} isn't finished:\n${unproved.map(({ text, missing }) => `  ${text}\n    ${missing}`).join('\n')}`)
  writeItem(id, { ...item, status: 'done', fingerprint: tree })
  save(`done ${id}`)
  console.log(`${id} is done`)
}

const commands = { new: newItem, status, show, run, done }
const [command, ...args] = process.argv.slice(2)
try {
  if (Object.hasOwn(commands, command ?? '')) commands[command](...args)
  else {
    console.log(USAGE)
    if (command !== 'help' && command !== '--help') process.exitCode = 1
  }
} catch (error) {
  console.error(`buildwerk: ${error.message}`)
  process.exitCode = 1
}
