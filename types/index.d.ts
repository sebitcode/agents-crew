export type Run = {
  id: string
  agentId: string | null
  role: string
  model: string
  task: string
  status: 'running' | 'done' | 'blocked'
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
export type Images = { transcript: string; list: ChatImage[] } // a ref is of this transcript only
export type Learned = { at: number; pressure: number } // the last Learn press
export type Info = {
  version: string
  mode: string
  memories: Item[]
  rules: Item[]
  todos: Item[]
  activeRules: Item[]
  activeMemories: Item[]
  notes: Item[]
  ideas: Item[]
  findings: Finding[] | null // null: this crew version has no findings store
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
