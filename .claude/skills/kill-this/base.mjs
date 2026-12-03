// .claude/skills/kill-this/base.mjs: which branch a task builds on — the newest open task or
// feature pull request, or `main` when none is open (issue 153).
//
//   node .claude/skills/kill-this/base.mjs [--contained]
//
// One branch name on stdout, exit 0; or a reason on stderr and exit 1.
//
// Why a script: the cut was prose owned by no skill, and `/kill-this` assumed every pull request's
// base was `main`. Haul's Phase 3 builds on a long-lived `feature/csa-build`, so its task pull
// requests would have targeted `main` and handed `@code-review` every earlier Phase 3 task again.
//
// The plain run looks at no checkout. The operator reviewing an older pull request mid-spec-walk is
// on some other branch, and the answer must not move with it. `--contained` is the ship-time run:
// by then the task branch exists, so only a pull request it was cut from can be its base, and the
// current branch and anything stacked on it never are.
//
// Both refusals below exit 1 rather than falling back to `main`. A wrong `main` is a pull request
// whose diff carries a parent's commits, with nothing on screen to say the guess was made.

import { spawnSync } from 'node:child_process'

const PREFIXES = ['task/', 'feature/', 'claude/']

/**
 * A `jig-sync/*` pull request left open would otherwise become every task's base, so the rule is an
 * allowlist of prefixes, not a list of refusals. A bare `task`, `x/task/1` and `tasks/1` are no
 * match: the prefix includes its slash and must open the name.
 * @param {string} head
 * @returns {boolean}
 */
export function eligible(head) {
  return PREFIXES.some((prefix) => head.startsWith(prefix) && head.length > prefix.length)
}

/**
 * The heads a task shipping from `current` can never build on: `current` itself, and any pull
 * request whose base chain leads to it. On a re-run of a parent after a child was stacked on it,
 * the child's merge-base with the parent passes the contained test, so only the base chain tells
 * them apart.
 * @param {{number: number, headRefName: string, baseRefName: string}[]} prs
 * @param {string} current
 * @returns {Set<string>}
 */
function skippedHeads(prs, current) {
  const skipped = new Set()
  if (!current) return skipped
  skipped.add(current)
  let grew = true
  while (grew) {
    grew = false
    for (const p of prs) {
      if (!skipped.has(p.headRefName) && skipped.has(p.baseRefName)) {
        skipped.add(p.headRefName)
        grew = true
      }
    }
  }
  return skipped
}

/**
 * Newest first, so the first one a caller accepts is the winner. Newest is the highest number,
 * whatever order `gh` lists them in.
 * @param {{number: number, headRefName: string, baseRefName: string}[]} prs
 * @param {string} current
 */
function candidates(prs, current) {
  const skipped = skippedHeads(prs, current)
  return prs
    .filter((p) => eligible(p.headRefName) && !skipped.has(p.headRefName))
    .sort((a, b) => b.number - a.number)
}

/**
 * @param {{number: number, headRefName: string, baseRefName: string}[]} prs
 * @param {string} current
 * @returns {string}
 */
export function pickBase(prs, current) {
  return candidates(prs, current)[0]?.headRefName ?? 'main'
}

/**
 * `isParent` is called newest-first and only on candidates, so a head that is not eligible, is the
 * current branch, or is stacked on it is never fetched, and nothing past the first accepted head is.
 * @param {{number: number, headRefName: string, baseRefName: string}[]} prs
 * @param {string} current
 * @param {(head: string) => boolean} isParent
 * @returns {string}
 */
export function containedBase(prs, current, isParent) {
  return candidates(prs, current).find((p) => isParent(p.headRefName))?.headRefName ?? 'main'
}

class Refusal extends Error {}

const text = (r) => (r.stderr || r.stdout || '').trim()

function listOpenPrs() {
  const gh = process.env.JIG_GH || 'gh'
  const r = spawnSync(gh, ['pr', 'list', '--state', 'open', '--json', 'number,headRefName,baseRefName,isDraft', '--limit', '100'], {
    encoding: 'utf8',
  })
  const why = r.error ? r.error.message : r.status !== 0 ? text(r) : ''
  if (why) throw new Refusal(`base: couldn't list open pull requests: ${why}. Not guessing main. Fix gh and run it again.`)
  return JSON.parse(r.stdout)
}

const git = (...args) => spawnSync('git', args, { encoding: 'utf8' })

/** Fetch `branch` into its remote-tracking ref, or refuse with git's own error. */
function fetchBranch(branch) {
  const fetch = git('fetch', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`)
  if (fetch.status !== 0) {
    throw new Refusal(`base: couldn't fetch ${branch} from origin: ${text(fetch)}. Not guessing. Fix the fetch and run it again.`)
  }
}

let mainFetched = false

/** Only exit 1 is git's "no" for these two commands; anything else is a failure, not an answer. */
function refuseUnless1(r, what) {
  if (r.error || r.status !== 1) {
    throw new Refusal(`base: ${what} failed: ${r.error ? r.error.message : text(r)}. Not guessing. Fix it and run it again.`)
  }
}

/**
 * Fetched first, because a stale or missing local ref would hide a parent, and `origin/main` is
 * fetched too, once, because a stale one makes a parent already merged look open. The merge-base,
 * not "is the parent's tip an ancestor of HEAD": a parent that took a review fix after the cut has a
 * tip HEAD does not contain, but its merge-base with HEAD is still a commit `main` lacks. Only
 * git's exit 1 is a "no"; any other non-zero exit refuses.
 * @param {string} head
 * @returns {boolean}
 */
function wasCutFrom(head) {
  if (!mainFetched) {
    fetchBranch('main')
    mainFetched = true
  }
  fetchBranch(head)
  const mergeBase = git('merge-base', 'HEAD', `origin/${head}`)
  if (mergeBase.status !== 0) {
    refuseUnless1(mergeBase, `git merge-base HEAD origin/${head}`)
    return false
  }
  const onMain = git('merge-base', '--is-ancestor', mergeBase.stdout.trim(), 'origin/main')
  if (onMain.status === 0) return false
  refuseUnless1(onMain, 'git merge-base --is-ancestor against origin/main')
  return true
}

if (process.argv[1]?.endsWith('base.mjs')) {
  try {
    const prs = listOpenPrs()
    const base = process.argv.includes('--contained')
      ? containedBase(prs, git('branch', '--show-current').stdout.trim(), wasCutFrom)
      : pickBase(prs, '')
    process.stdout.write(`${base}\n`)
  } catch (e) {
    if (!(e instanceof Refusal)) throw e
    process.stderr.write(`${e.message}\n`)
    process.exit(1)
  }
}
