import { useState, useCallback, useEffect, useRef, useEffectEvent } from "react";
import { control, errorText, subscribe } from "./api";
import type { Status } from "../../../packages/protocol";

export function useHub(navigate: (target: string) => void) {
  const [data, setData] = useState<Status>();
  const [failed, setFailed] = useState("");
  const jump = useEffectEvent(navigate);
  const seq = useRef(0);
  const route = useRef<string>(undefined);
  const [destination, setDestination] = useState<string>();
  const refresh = useCallback(async () => {
    const request = ++seq.current;
    try {
      const result = await control<Status>("status");
      if (request === seq.current) {
        setData(result);
        if (route.current) {
          setDestination(route.current);
          route.current = undefined;
        }
        setFailed("");
      }
    } catch (e) {
      if (request === seq.current) {
        setFailed(errorText(e));
        // These destinations can render their own error or preferences UI
        // even if the local database failed to open.
        if (route.current && ["settings", "home", "help", "menu-error"].includes(route.current)) {
          setDestination(route.current);
          route.current = undefined;
        }
      }
    }
  }, []);
  const [streamError, setStreamError] = useState("");
  const [streamAttempt, reconnect] = useState(0);
  useEffect(() => {
    let alive = true;
    let dispose: (() => void) | undefined;
    let change: ReturnType<typeof setTimeout> | undefined;
    // Collapse bursts of receipts without starving a sustained stream.
    const queue = () => {
      if (!alive || change !== undefined) return;
      change = setTimeout(() => {
        change = undefined;
        if (alive) void refresh();
      }, 24);
    };
    const problem = (e: unknown) => {
      if (alive) setStreamError(errorText(e));
    };
    void subscribe(
      queue,
      (target) => {
        if (alive) {
          route.current = target;
          queue();
        }
      },
      problem,
    )
      .then((stop) => {
        if (!alive) stop();
        else {
          dispose = stop;
          setStreamError("");
          queue();
        }
      })
      .catch(problem);
    void refresh();
    window.addEventListener("focus", queue);
    return () => {
      alive = false;
      dispose?.();
      window.removeEventListener("focus", queue);
      clearTimeout(change);
    };
  }, [refresh, streamAttempt]);
  useEffect(() => {
    if (!destination || (!data && !failed)) return;
    if (document.querySelector("dialog[open]")) {
      // Never replace an in-progress confirmation. A menu action requested
      // during a modal gets a fresh status after the last dialog has closed.
      const observer = new MutationObserver(() => {
        if (document.querySelector("dialog[open]")) return;
        observer.disconnect();
        route.current ??= destination;
        setDestination(undefined);
        void refresh();
      });
      observer.observe(document.body, { childList: true, subtree: true, attributeFilter: ["open"] });
      return () => observer.disconnect();
    }
    jump(destination);
    setDestination(undefined);
  }, [destination, data, failed, refresh]);

  return { data, failed, refresh, streamError, reconnect: () => reconnect((n) => n + 1) };
}
