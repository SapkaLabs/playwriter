import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const run = (program, args) => execFileSync(program, args, { encoding: 'utf8', windowsHide: true }).trimEnd()
const git = (...args) => run('git', args)
const checkPath = 'scripts/check-extension-change.mjs'
const firstCheck = git('log', '--reverse', '--format=%H', '--diff-filter=A', 'HEAD', '--', checkPath).split('\n')[0]
const release =
  process.argv[2] ??
  run('gh', [
    'release',
    'list',
    '--limit',
    '200',
    '--json',
    'tagName',
    '--jq',
    '[.[] | select(.tagName | startswith("extension@"))][0].tagName // empty',
  ])
// A fork preparing its first extension release starts with the change that introduced this check.
const base = release || (firstCheck ? firstCheck + '^1' : 'HEAD')
if (base.startsWith('-')) throw new Error('Supply the last extension release commit or tag')
const start = git('rev-parse', '--verify', base + '^{commit}')
const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/
function check(parent, revision) {
  const refs = revision ? [parent, revision] : [parent]
  const changes = (area, filter) => {
    const tracked = git('diff', ...(filter ? ['--diff-filter=' + filter] : []), '--name-only', ...refs, '--', area)
    const added = revision ? '' : git('ls-files', '--others', '--exclude-standard', '--', area)
    return [tracked, added].flatMap((paths) => paths.split('\n').filter(Boolean))
  }
  if (!changes('extension').length) return
  const read = (path) => (revision ? git('show', revision + ':' + path) : readFileSync(path, 'utf8'))
  const previous = JSON.parse(git('show', parent + ':extension/manifest.json'))
    .version.split('.')
    .map(Number)
  const current = JSON.parse(read('extension/manifest.json')).version.split('.').map(Number)
  const first = current.findIndex((n, i) => n !== (previous[i] ?? 0))
  if (first < 0 || current[first] <= (previous[first] ?? 0))
    throw new Error('Increase the extension manifest version in ' + (revision || 'the working tree'))
  const eligible = changes('.changeset', 'A').filter((path) => path.endsWith('.md'))
  if (
    !eligible.some((path) =>
      /^["']?playwriter["']?:\s*(patch|minor|major)\s*$/m.test(frontmatter.exec(read(path))?.[1] ?? ''),
    )
  )
    throw new Error('Add a playwriter changeset with the extension change in ' + (revision || 'the working tree'))
}
// Apply this rule from its introduction. Older releases remain valid.
if (firstCheck) {
  const commits = git('rev-list', '--reverse', '--first-parent', start + '..HEAD')
    .split('\n')
    .filter(Boolean)
  for (const commit of commits) {
    if (git('merge-base', firstCheck, commit) === firstCheck) check(commit + '^1', commit)
  }
}
check('HEAD', undefined)
console.log('Extension version and changeset check passed')
