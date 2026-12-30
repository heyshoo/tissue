import { HEAP_END_AT, MEMORY_PAGES, MOST_MEMORY_PAGES } from "../gen/memory";
import napkin from "../gen/napkin.wasm";

/** What `engine/wasm/ABI.md` promises. Texts are a pointer and a length. */
export interface Exports {
  memory: WebAssembly.Memory;
  blood_alloc(bytes: number, align: number): number;
  blood_free(at: number, bytes: number): void;
  /** Blood's own: where the last trap left its code, an i32. */
  __blood_last_trap_ptr?(): number;
  __wasm_call_ctors?(): void;
  nw_open(config: number, n: number): number;
  nw_handle(op: number, n1: number, caller: number, n2: number, body: number, n3: number): void;
  nw_get(kind: number, n1: number, project: number, n2: number, name: number, n3: number, query: number, n4: number): void;
  nw_events(project: number, n: number, since: number): void;
  nw_dump(): void;
  nw_maintain(): number;
  nw_files_changed(paths: number, n: number): number;
  nw_uncached_bytes?(): number;
  nw_boxes_made?(): number;
  nw_render(path: number, n: number, width: number, height: number, scale: number): number;
  nw_leave(project: number, n1: number, agent: number, n2: number): number;
}

export type Imports = Record<string, (...args: never[]) => unknown>;

/**
 * Memories that an instance had before, all zero, for the next one: the largest of those above LARGE_BYTES, and of the others. A dropped memory
 * counts for the isolate until V8 collects it, which may be long after two more have grown to their most: then three were there at once, of
 * up to 96 MB each, where 128 MB are for everything. V8 may still collect these while nobody has them.
 */
const spares: { large?: WeakRef<WebAssembly.Memory>; other?: WeakRef<WebAssembly.Memory> } = {};
/** Above the first a memory is a large one; the second is about what a board needs between two drawings. */
export const LARGE_BYTES = 64 * 1024 * 1024, SMALL_BYTES = 16 * 1024 * 1024;

/** A new instance of Napkin, in a spare memory of up to `most` bytes if there is one. Whoever asks for it keeps it: nothing of a board is ever in a variable of a module. */
export function instantiate(env: Imports, most: number): Exports {
  let memory: WebAssembly.Memory | undefined;
  for (const kind of ["large", "other"] as const) {
    const spare = memory ? undefined : spares[kind]?.deref();
    if (!spare || spare.buffer.byteLength > most) continue;
    memory = spare;
    delete spares[kind];
  }
  memory ??= new WebAssembly.Memory({ initial: MEMORY_PAGES, maximum: MOST_MEMORY_PAGES });
  const all: Record<string, unknown> = { ...env, memory };
  // An import nobody planned for is no reason to stop, unless it is called.
  for (const { name } of WebAssembly.Module.imports(napkin)) {
    all[name] ??= () => {
      throw new Error(`the module called ${name}, which this host does not have`);
    };
  }
  const exports = new WebAssembly.Instance(napkin, { env: all as WebAssembly.ModuleImports }).exports as unknown as Exports;
  exports.__wasm_call_ctors?.();
  return exports;
}

/** How much memory this instance needed so far. Its memory may be larger, from an instance before it. */
export const usedBy = ({ memory }: Exports) => new DataView(memory.buffer).getUint32(HEAP_END_AT, true);

/** For an instance that nobody will call again. Its memory is empty before it is kept, as the next board may get it. The larger one stays: it holds whatever comes. */
export function giveBack({ memory }: Exports) {
  const kind = memory.buffer.byteLength > LARGE_BYTES ? "large" : "other";
  if ((spares[kind]?.deref()?.buffer.byteLength ?? 0) >= memory.buffer.byteLength) return;
  new Uint8Array(memory.buffer).fill(0);
  spares[kind] = new WeakRef(memory);
}
