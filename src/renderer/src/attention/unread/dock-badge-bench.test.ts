import { it } from 'vitest'
import type { Worktree } from '../../../../shared/worktree/types'
import type { FolderWorkspace } from '../../../../shared/folder-workspaces/folder-workspace-types'
import type { AppState } from '@/store/types'
import { createTestStore } from '@/store/testing/app-store-test-fixture'
import { makeWorktree } from '@/store/slices/worktrees/worktree.test-fixture'
import { createUnreadBadgeCountSelector } from './unread-badge-count-selector'

const N = 1_900
const RUNS = 400

function folder(index: number, isUnread: boolean, lastActivityAt = 1): FolderWorkspace {
  return {
    id: `folder-${index}`,
    projectGroupId: `group-${index % 20}`,
    name: `folder-${index}`,
    folderPath: `/folders/folder-${index}`,
    linkedTask: null,
    comment: '',
    isArchived: false,
    isUnread,
    isPinned: false,
    sortOrder: 0,
    lastActivityAt,
    createdAt: 1,
    updatedAt: 1
  }
}

function buckets(count: number, repos: number): Record<string, Worktree[]> {
  const result: Record<string, Worktree[]> = {}
  for (let index = 0; index < count; index += 1) {
    const repoId = `repo-${index % repos}`
    ;(result[repoId] ??= []).push(makeWorktree({ id: `${repoId}::/wt-${index}`, repoId, isUnread: index % 3 === 0 }))
  }
  return result
}

function median(samples: number[]): string {
  const sorted = samples.toSorted((a, b) => a - b)
  return `median=${(sorted[sorted.length >> 1]! * 1000).toFixed(1)}us p95=${(sorted[Math.floor(sorted.length * 0.95)]! * 1000).toFixed(1)}us`
}

/** Times select(next) after select(prev), alternating so every call sees a real change. */
function time(base: AppState, a: AppState, b: AppState): number[] {
  const select = createUnreadBadgeCountSelector()
  select(base)
  const samples: number[] = []
  for (let run = 0; run < RUNS + 50; run += 1) {
    const next = run % 2 === 0 ? a : b
    const start = performance.now()
    select(next)
    const elapsed = performance.now() - start
    if (run >= 50) samples.push(elapsed)
  }
  return samples
}

function state(worktreesByRepo: Record<string, Worktree[]>, folders: FolderWorkspace[]): AppState {
  return { ...createTestStore().getState(), worktreesByRepo, folderWorkspaces: folders }
}

it('bench', () => {
  const lines: string[] = []
  for (const repos of [12, 1]) {
    const wt = buckets(N, repos)
    const base = state(wt, [])
    const flip = (value: boolean): AppState => ({
      ...base,
      worktreesByRepo: {
        ...wt,
        'repo-0': wt['repo-0']!.map((row, index) => (index === 1 ? { ...row, isUnread: value } : row))
      }
    })
    lines.push(`unread flip, ${N} worktrees in ${repos} repo(s) (bucket ${wt['repo-0']!.length}): ${median(time(base, flip(true), flip(false)))}`)
  }
  const folders = Array.from({ length: N }, (_, index) => folder(index, index % 3 === 0))
  const base = state({}, folders)
  const flipFolder = (value: boolean): AppState => ({
    ...base,
    folderWorkspaces: folders.map((row, index) => (index === N - 1 ? { ...row, isUnread: value } : row))
  })
  lines.push(`folder unread flip (compare + recount), ${N} folders: ${median(time(base, flipFolder(true), flipFolder(false)))}`)
  const persist = (at: number): AppState => ({
    ...base,
    folderWorkspaces: folders.map((row, index) => (index === N - 1 ? { ...row, lastActivityAt: at } : row))
  })
  const persistSamples = time(base, persist(2), persist(3))
  const persistMedian = persistSamples.toSorted((x, y) => x - y)[persistSamples.length >> 1]!
  lines.push(`folder activity persist write (compare only), ${N} folders: ${median(persistSamples)}; at 1/s = ${(persistMedian * 60).toFixed(2)} ms busy per minute`)
  console.log(`DOCKBENCH\n${lines.join('\n')}`)
})
