import type { Binding, Plan, Tree } from "../../packages/protocol";
import { Interrupted } from "./projection.ts";

// The large immutable plan is written once. Only the cursor and up to one
// block of new browser IDs change after each mutation. A full block and its
// cursor are committed by the same storage.local.set call.
const blockSize = 64;
const blockKey = (i: number) => "journalIds" + i;
type Cursor = { format: 2; plan: { id: string }; done: number; blocks: number; ids: string[] };
type Legacy = {
  format?: undefined;
  plan: Plan;
  done: number;
  current: Tree;
  bindings: Binding;
  created?: [string, string];
};
type RecordV1OrV2 = Cursor | Legacy;

export async function journalHeader(): Promise<RecordV1OrV2 | undefined> {
  return (await chrome.storage.local.get("journal")).journal as RecordV1OrV2 | undefined;
}

function blockKeys(j: Cursor) {
  if (!Number.isSafeInteger(j.blocks) || j.blocks < 0 || j.blocks * blockSize > j.done)
    throw new Interrupted();
  return Array.from({ length: j.blocks }, (_, i) => blockKey(i));
}

export async function clearJournal(j: RecordV1OrV2 | undefined, extra: string[] = []) {
  await chrome.storage.local.remove([
    ...extra,
    "journal",
    "journalPlan",
    ...(j?.format === 2 ? blockKeys(j) : []),
  ]);
}

export async function savedPlan(j: RecordV1OrV2): Promise<Plan> {
  if (j.format === undefined) return j.plan;
  const { journalPlan } = (await chrome.storage.local.get("journalPlan")) as { journalPlan?: Plan };
  if (j.format !== 2 || !journalPlan || journalPlan.id !== j.plan.id) throw new Interrupted();
  return journalPlan;
}

export function cursor(id: string): Cursor {
  return { format: 2, plan: { id }, done: 0, blocks: 0, ids: [] };
}

export async function createdIds(j: Cursor, plan: Plan) {
  if (
    !Number.isSafeInteger(j.done) ||
    j.done < 0 ||
    j.done > plan.from.length + 3 * plan.target.length ||
    !Array.isArray(j.ids) ||
    j.ids.length >= blockSize
  )
    throw new Interrupted();
  const keys = blockKeys(j);
  const data = keys.length ? await chrome.storage.local.get(keys) : {};
  const ids: string[] = [];
  for (const key of keys) {
    const block = data[key];
    if (!Array.isArray(block) || block.length !== blockSize) throw new Interrupted();
    ids.push(...block);
  }
  ids.push(...j.ids);
  if (ids.some((id) => typeof id !== "string" || !id) || ids.length > j.done) throw new Interrupted();
  return ids;
}

export async function record(j: Cursor, id?: string, migration?: Plan) {
  const data: Record<string, unknown> = { journal: j };
  if (migration) data.journalPlan = migration;
  j.done++;
  if (id) {
    j.ids.push(id);
    if (j.ids.length === blockSize) {
      data[blockKey(j.blocks++)] = j.ids;
      j.ids = [];
    }
  }
  await chrome.storage.local.set(data);
}

export async function failureCheckpoint() {
  const j = await journalHeader();
  if (!j) return;
  if (j.format === undefined) {
    const bindings = { ...j.bindings };
    if (j.created) bindings[j.created[0]] = j.created[1];
    return { step: j.done, checkpoint: { id: j.plan.id, bindings } };
  }
  const plan = await savedPlan(j);
  const ids = await createdIds(j, plan);
  const bindings = { ...plan.bindings };
  const known = new Set(Object.values(bindings));
  let i = 0;
  for (const n of plan.target) {
    if (i === ids.length) break;
    if (!known.has(n.id)) bindings[ids[i++]] = n.id;
  }
  return { step: j.done, checkpoint: { id: j.plan.id, bindings } };
}
