export type Run = {
  id: string
  agentId: string | null
  role: string
  model: string
  task: string
  status: 'running' | 'done' | 'blocked' | 'stopped' // stopped: no end came
  startedAt: number
  ms: number | null
  tokens: number | null
}
export type Item = { id: number; text: string; rev?: string; effect?: string } // effect: when and for whom an approval applies
export type Finding = Item & { kind: string; severity: string; status: string; details: string }
export type Part = { name: string; state: 'on' | 'off' | 'missing'; note: string; about: string }
export type Block = { name: string; source: string }
// An image of this chat: a file in the repo (path), or one kept inside the transcript (ref).
export type ChatImage = { name: string; path?: string; ref?: string }
export type Images = { transcript: string; list: ChatImage[]; failed?: boolean } // a ref is of this transcript only
export type Learned = { at: number; pressure: number } // the last Learn press
export type List = 'memories' | 'rules' | 'todos' | 'notes' | 'ideas' | 'findings'
export type FindingCounts = { total: number; serious: number; other: number } // serious: security
export type Info = {
  repo: string // the session's folder that the lists belong to
  version: string
  mode: string
  memories: Item[]
  rules: Item[]
  todos: Item[]
  activeRules: Item[]
  activeMemories: Item[]
  notes: Item[]
  ideas: Item[]
  findings: Finding[]
  findingsCut?: FindingCounts // of all, when the list does not hold all
  failed: List[] // could not be loaded: these keep their last values
  system: Part[]
  blocks: Block[]
  needsBlocks: boolean
  error: string | null
}

declare module 'claude-code' {
  interface PluginState {
    'agents-crew': { info: Shaped<Info | null>; runs: Shaped<Run[]>; now: number; opened: string[]; loaded: string[]; pressure: number; learned: Shaped<Learned>; discarded: number; images: Shaped<Images> }
  }
}
