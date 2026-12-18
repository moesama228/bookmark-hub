import { useEffect, useState } from "react";
import type { Client, Operation, Preview, Tree } from "../../../packages/protocol";
import { control, errorText } from "./api";
import { needsCenterDiff } from "./reviewModel";

type Inspection = { original: Tree; readOnly: string };
type Plan =
  | { phase: "loading" }
  | { phase: "failed"; message: string }
  | { phase: "view"; inspection: Inspection }
  | { phase: "ready" | "applying"; preview: Preview };

async function request(op: Operation): Promise<Plan> {
  try {
    if (op.kind === "restoreBrowser" && !op.id) throw Error("此浏览器尚未配对");
    const preview = await control<Preview>("preview", { operation: op });
    return { phase: "ready", preview };
  } catch (e) {
    if (op.kind !== "restoreBrowser" && !(op.kind === "restore" && op.node === undefined)) throw e;
    const original = await control<Tree>("inspect", { snapshot: op.snapshot });
    const readOnly = errorText(e).replace(/[。.]$/, "") + "。当前仅查看备份，不会写入任何浏览器。";
    return { phase: "view", inspection: { original, readOnly } };
  }
}

// A confirmation always refers to one successfully loaded operation and stamp.
// Neither a prior request nor a rejected apply can repopulate that plan.
export function usePreview(
  initial: Operation,
  paused: boolean,
  close: () => void,
  done: () => void,
  clients: Client[],
) {
  const [intent, setIntent] = useState({ op: initial });
  const [plan, setPlan] = useState<Plan>({ phase: "loading" });
  const [accepted, setAccepted] = useState<string>();
  const [clientIndex, setClient] = useState(0);
  const { op } = intent;
  const versions =
    op.kind === "replace" || op.kind === "join"
      ? JSON.stringify(clients.map((c) => [c.id, c.online, c.connectorVersion]))
      : "";
  const confirm = accepted === versions;
  function setConfirm(value: boolean) {
    setAccepted(value ? versions : undefined);
  }
  useEffect(() => {
    setAccepted(undefined);
  }, [versions]);
  const preview = "preview" in plan ? plan.preview : undefined;
  const busy = plan.phase === "applying";
  const loading = plan.phase === "loading";
  function change(next: Operation) {
    if (busy) return;
    setConfirm(false);
    setPlan({ phase: "loading" });
    setIntent({ op: next });
  }
  useEffect(() => {
    if (paused) setConfirm(false);
  }, [paused]);
  useEffect(() => {
    let live = true;
    request(intent.op)
      .then((result) => {
        if (!live) return;
        if (result.phase === "ready") {
          const first = result.preview.changes.findIndex((c) =>
            Object.values(c.delta).some((rows) => rows.length),
          );
          setClient(needsCenterDiff(result.preview) ? -1 : Math.max(0, first));
        }
        setPlan(result);
      })
      .catch((e) => {
        if (live) setPlan({ phase: "failed", message: errorText(e) });
      });
    return () => {
      live = false;
    };
  }, [intent]);
  async function apply() {
    if (plan.phase !== "ready" || paused) return;
    setPlan({ phase: "applying", preview: plan.preview });
    try {
      await control("apply", { operation: op, stamp: plan.preview.stamp });
      done();
    } catch (e) {
      setConfirm(false);
      setPlan({ phase: "failed", message: errorText(e) });
    }
  }
  function cancel() {
    if (busy) return;
    if (plan.phase === "ready")
      void control("cancelReview", { operation: op, stamp: plan.preview.stamp }).catch(() => {});
    close();
  }
  return {
    op,
    change,
    confirm,
    setConfirm,
    preview,
    busy,
    loading,
    cancel,
    apply,
    clientIndex,
    setClient,
    inspection: plan.phase === "view" ? plan.inspection : undefined,
    error: plan.phase === "failed" ? plan.message : "",
  };
}
